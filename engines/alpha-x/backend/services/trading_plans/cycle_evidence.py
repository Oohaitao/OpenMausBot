"""Classify the saved cycle at the time of the decision, including older Alpha-X receipts."""
from sqlalchemy import text
from services.strategy_schema import TIMEFRAMES
from services.evidence_hash import digest


def window_already_recorded(connection, key, bucket, width):
    # Older workers store the sequence number on completion. The native worker
    # claims the UTC start on insertion, and stores completion separately.
    old = key.rsplit(':', 1)[0] + ':' + str(bucket // width)
    return connection.execute(text("""
        SELECT 1 FROM adaptive_engine_events WHERE event_key IN (:old, :complete) LIMIT 1
    """), {'old': old, 'complete': key + ':complete'}).first() is not None


def missing_shadow_receipts(connection, owner, account, now):
    """A legacy entry proposal is not evidence of an order or even a completed cycle."""
    rows = connection.execute(text("""
        SELECT e.symbol,s.revision,s.values->>'execution_timeframe' AS timeframe,
               CASE WHEN q.message IS JSON OBJECT
                    THEN CAST(q.message AS json) #> '{context,cycle_envelope}' END AS envelope
        FROM adaptive_engine_events e
        JOIN agent_runs r ON r.account_id=e.account_id AND r.run_id=e.target_id
        JOIN adaptive_account_settings s ON s.account_id=e.account_id
        CROSS JOIN LATERAL (SELECT r.prompt_metadata #>> '{provider_requests,0,payload,messages,1,content}' AS message) q
        WHERE e.account_id=:account AND e.owner_id=:owner AND e.event_type='DECISION_COMPLETED'
          AND e.target_type='agent_run' AND e.payload->'result'->>'plan_action'='PROPOSE_ENTRY'
          AND r.agent_key='decision' AND r.status='completed' AND r.prompt_metadata->>'execution_mode'='SHADOW'
          AND e.available_at BETWEEN :since AND :now
    """),dict(owner=owner, account=account, since=now-86400, now=now)).mappings()
    pending = {}
    for row in rows:
        try:
            env = row.envelope
            width = TIMEFRAMES[row.timeframe]
            bucket = env['market_asof'] // width * width
            if (env['account_id'] != account or env['symbol'] != row.symbol or env['execution_mode'] != 'SHADOW'
                    or str(env['configuration_revision']) != str(row.revision)
                    or env['deadline'] != bucket + width or env['deadline'] > now
                    or env['cycle_id'] != digest({k:v for k,v in env.items() if k != 'cycle_id'})):
                continue
            base = f"shadow-cycle:{account}:{env['execution_exchange']}:{row.symbol}:"
            pending[base+str(bucket//width)] = (base+str(bucket)+':complete', bucket)
        except (ValueError, KeyError, TypeError):
            continue
    if not pending:
        return []
    keys = [*pending, *(key for key,_ in pending.values())]
    known = set(connection.execute(text("""
        SELECT event_key FROM adaptive_engine_events WHERE owner_id=:owner AND account_id=:account
          AND event_type='SHADOW_CYCLE_COMPLETED' AND event_key=ANY(:keys)
    """),dict(owner=owner, account=account, keys=keys)).scalars())
    return sorted((at for old,(new,at) in pending.items() if old not in known and new not in known),reverse=True)


def classify_cycle(cycle):
    reason, status = cycle.get('reason'), cycle.get('status')
    failure = str(cycle.get('agent_error') or reason or '').upper()
    counts = cycle.get('candidate_counts') or cycle.get('counts') or {}
    if 'PROFESSIONAL_USAGE_LIMIT' in failure:
        kind = 'USAGE_LIMIT'
    elif 'TIMEOUT' in failure or 'DEADLINE_EXCEEDED' in failure or 'RUNTIME_BUDGET_EXCEEDED' in failure:
        kind = 'MODEL_TIMEOUT'
    elif 'UNCERTAIN' in failure or 'RECEIPT_UNRESOLVED' in failure:
        kind = 'RECEIPT_UNKNOWN'
    elif reason in ('AGENT_FAILED_WAIT', 'CYCLE_AGENT_FAILED') or cycle.get('agent_error'):
        kind = 'AGENT_FAILURE'
    elif reason in ('UNSUPPORTED_LIMIT_ENTRY', 'UNSUPPORTED_ENTRY'):
        kind = 'UNSUPPORTED'
    elif reason in ('stop_loss_boundary', 'RISK_REJECTED', 'RISK_LIMIT_EXCEEDED'):
        kind = 'RISK_REJECTED'
    elif failure.endswith('_INTERRUPTED') or status == 'ERROR':
        kind = 'INTERRUPTED'
    elif reason == 'NO_READY_OPPORTUNITY':
        kind = 'DATA_GAP' if counts.get('DATA_GAP') else 'NO_CANDIDATE'
    elif reason == 'NO_SELECTION':
        kind = 'NO_SELECTION'
    elif status == 'WAIT' and len(set(cycle.get('agent_run_ids') or ())) >= 2:
        kind = 'DECISION_WAIT'
    elif cycle.get('plan_id') and status not in ('BLOCKED', 'WAIT'):
        kind = 'PLAN'
    else:
        kind = 'BLOCKED' if status == 'BLOCKED' else 'UNKNOWN'
    return {'kind': kind, 'judgment': kind in ('DECISION_WAIT', 'PLAN')}


def reviewable_cycle(cycle):
    return classify_cycle(cycle)['kind'] in ('NO_SELECTION', 'NO_CANDIDATE', 'DATA_GAP', 'DECISION_WAIT', 'PLAN')
