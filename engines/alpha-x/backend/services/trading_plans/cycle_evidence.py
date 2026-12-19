"""Classify the saved cycle at the time of the decision, including older Alpha-X receipts."""
import hashlib
import json
import math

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


def _legacy_context(row):
    requests = row.prompt_metadata.get('provider_requests') or []
    if len(requests) != 1 or not requests[0].get('sent'):
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    request = requests[0]
    payload = request['payload']
    if row.agent_key == 'decision':
        # The old client hashed the exact, unsorted POST body before dispatch.
        body = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
        receipt = request.get('receipt') or {}
        if (hashlib.sha256(body).hexdigest() != request.get('payload_sha256')
                or payload['role'] != 'decision' or receipt.get('state') != 'completed'
                or receipt.get('task_id') != payload['task_id'] or not payload['task_id']):
            raise ValueError('REPLAY_LEGACY_RECEIPT_INVALID')
    messages = [m['content'] for m in payload['messages'] if m['role'] == 'user']
    if len(messages) != 1:
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    return json.loads(messages[0])['context']


def _run_context(row):
    metadata = row.prompt_metadata
    if 'request_facts' not in metadata:
        return _legacy_context(row)
    facts = metadata['request_facts']
    if digest(facts) != metadata.get('snapshot_hash'):
        raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    return facts


def _paired(ids):
    return (isinstance(ids, list) and len(ids) == 2 and ids[0] != ids[1]
            and all(isinstance(i, str) and i for i in ids))


def paired_requests(db, account, ids, at, mode):
    if not _paired(ids):
        raise ValueError('REPLAY_UNFROZEN_HISTORY')
    runs = db.execute(text("""
        SELECT run_id,agent_key,prompt_metadata,snapshot_id,started_at,finished_at FROM agent_runs
        WHERE account_id=:account AND run_id=ANY(:ids) AND status='completed'
          AND prompt_metadata->>'execution_mode'=:mode
          AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
          AND started_at<=finished_at AND finished_at<to_timestamp(:at + 1) AT TIME ZONE 'UTC'
        ORDER BY agent_key
    """), {'account': account, 'ids': ids, 'at': at, 'mode': mode}).all()
    if ([r.run_id for r in runs] != ids or [r.agent_key for r in runs] != ['analysis', 'decision']
            or runs[0].finished_at > runs[1].started_at):
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    analysis, decision = map(_run_context, runs)
    if (analysis['cycle_envelope'] != decision['cycle_envelope'] or analysis.get('portfolio') != decision.get('portfolio')
            or not (runs[0].snapshot_id == runs[1].snapshot_id == analysis['snapshot_id']
                    == decision['snapshot_id'] == decision['cycle_envelope']['snapshot_id'])):
        raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    return runs, analysis, decision


def decision_capital(assets, symbol, action):
    """Keep only the evidence category in cycle summaries, never the balance."""
    if action not in ('WAIT', 'KEEP_POSITION'):
        return 'UNKNOWN'
    if (not isinstance(assets, dict) or assets.get('budget_complete', True) is not True
            or not isinstance(assets.get('positions'), dict)
            or any(type(v) not in (int, float) or not math.isfinite(v) or v < 0
                   for v in (assets.get('total_assets'), assets.get('cash'), assets.get('frozen_cash')))):
        return 'CAPITAL_GAP'
    if action == 'KEEP_POSITION':
        return 'POSITION_HELD' if assets['positions'].get(symbol) else 'UNKNOWN'
    return 'AVAILABLE' if assets['cash'] > 0 and assets['total_assets'] > 0 else 'NO_FREE_CAPITAL'


def with_decision_capital(db, owner, account, symbol, at, cycle, mode):
    """Older cycles omitted the portfolio. Inspect the original requests without updating the event."""
    ids = cycle.get('agent_run_ids')
    if (cycle.get('status') != 'WAIT' or cycle.get('capital_status') is not None or not _paired(ids)
            or classify_cycle(cycle)['kind'] != 'UNKNOWN'):
        return cycle
    try:
        runs, _, decision = paired_requests(db, account, ids, at, mode)
        env = decision['cycle_envelope']
        result = runs[1].prompt_metadata['result']
        if (env['account_id'] != account or env.get('owner_id', owner) != owner
                or not (symbol == decision['symbol'] == env['symbol']) or env['execution_mode'] != mode
                or env['execution_exchange'] != cycle['market_source'] or not 0 < env['market_asof'] <= at <= env['deadline']
                or result['reason'] != cycle['reason']):
            return cycle
        if mode == 'SHADOW' and (env['capital_identity'] != f'SHADOW:{account}'
                or env['cycle_id'] != digest({k: v for k, v in env.items() if k != 'cycle_id'})):
            return cycle
        status = decision_capital(decision.get('portfolio'), symbol, result['plan_action'])
    except (KeyError, IndexError, AttributeError, TypeError, ValueError, OverflowError):
        return cycle
    return {**cycle, 'capital_status': status}


def classify_cycle(cycle, report=None):
    reason, status = cycle.get('reason'), cycle.get('status')
    failure = str(cycle.get('agent_error') or reason or '').upper()
    counts = cycle.get('candidate_counts') or cycle.get('counts') or {}
    if 'PROFESSIONAL_USAGE_LIMIT' in failure:
        kind = 'USAGE_LIMIT'
    elif 'TIMEOUT' in failure or 'DEADLINE_EXCEEDED' in failure or 'RUNTIME_BUDGET_EXCEEDED' in failure:
        kind = 'MODEL_TIMEOUT'
    elif any(code in failure for code in ('UNCERTAIN', 'RECEIPT_UNRESOLVED', 'EXECUTION_UNCONFIRMED')):
        kind = 'RECEIPT_UNKNOWN'
    elif reason == 'LIVE_UNRESOLVED_ORDER':
        kind = 'RECEIPT_UNKNOWN'
    elif reason in ('AGENT_FAILED_WAIT', 'CYCLE_AGENT_FAILED') or cycle.get('agent_error'):
        kind = 'AGENT_FAILURE'
    elif reason in ('UNSUPPORTED_LIMIT_ENTRY', 'UNSUPPORTED_ENTRY'):
        kind = 'UNSUPPORTED'
    elif reason in ('CAPITAL_GAP','NO_FREE_CAPITAL'):
        kind = reason
    elif reason in ('MARKET_DATA_QUALITY','STRATEGY_MATCH_UNAVAILABLE'):
        kind = 'DATA_GAP'
    elif (cycle.get('risk') or {}).get('approved') is False or reason in ('stop_loss_boundary', 'RISK_REJECTED', 'RISK_LIMIT_EXCEEDED'):
        kind = 'RISK_REJECTED'
    elif failure.endswith('_INTERRUPTED') or status == 'ERROR':
        kind = 'INTERRUPTED'
    elif reason == 'NO_READY_OPPORTUNITY' or (
            reason == 'NO_SELECTION' and cycle.get('pool_event_id')
            and cycle.get('ready_ids') == [] and not cycle.get('agent_run_ids')):
        kind = 'DATA_GAP' if counts.get('DATA_GAP') else 'NO_CANDIDATE'
    elif reason == 'NO_ELIGIBLE_STRATEGY':
        kind = 'NO_CANDIDATE'
    elif reason == 'NO_SELECTION':
        kind = 'NO_SELECTION'
    elif status == 'WAIT' and _paired(cycle.get('agent_run_ids')):
        capital = cycle.get('capital_status', (report or {}).get('capital_status'))
        if capital == 'AVAILABLE':
            kind = 'DECISION_WAIT'
        else:
            kind = capital if capital in ('CAPITAL_GAP', 'NO_FREE_CAPITAL', 'POSITION_HELD') else 'UNKNOWN'
    elif cycle.get('journal_id'):
        kind = 'EXECUTION_RECORDED'
    elif cycle.get('plan_id') and status not in ('BLOCKED', 'WAIT'):
        kind = 'PLAN'
    else:
        kind = 'BLOCKED' if status == 'BLOCKED' else 'UNKNOWN'
    return {'kind': kind, 'judgment': kind in ('DECISION_WAIT', 'POSITION_HELD', 'PLAN')}


def reviewable_cycle(cycle, report=None):
    assessment = classify_cycle(cycle, report)
    return assessment['judgment'] or assessment['kind'] in ('NO_SELECTION', 'NO_CANDIDATE', 'DATA_GAP')
