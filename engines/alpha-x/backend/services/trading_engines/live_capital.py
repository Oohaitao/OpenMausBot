"""Original authenticated capital baseline and loss state, owned by the risk lane."""
import os
import json
import time
from datetime import datetime,timezone
from uuid import uuid4

from sqlalchemy import text

from services.evidence_hash import canonical_json,digest
from services.trading_engines.live_execution_gate import dispatch_enabled
from services.trading_engines.live_identity_evidence import scope,verify
from services.trading_engines.live_mandate import LiveLimits
from services.trading_engines.live_risk_observation import frozen_context,_balance,capital_blockers
from services.trading_plans.position_kernel import decimal
from services.trading_settings import trading_write_engine

HARD_BLOCKERS={'LIVE_DRAWDOWN_LIMIT','LIVE_DAILY_LOSS_LIMIT','LIVE_CONSECUTIVE_LOSS_LIMIT'}


def owns_capital():
    return dispatch_enabled() and os.getenv('QUANT_LIVE_CAPITAL_OWNER')=='openmausbot'


def disable_mandate(connection,owner,account,reason,*,symbol=None):
    now=datetime.now(timezone.utc)
    changed=connection.execute(text("""
        UPDATE adaptive_live_mandates SET enabled=FALSE,updated_at=:at
        WHERE account_id=:account AND owner_id=:owner AND enabled IS TRUE
        RETURNING revision
    """),{'account':account,'owner':owner,'at':now.isoformat()}).scalar_one_or_none()
    if changed is not None:
        identifier=str(uuid4())
        connection.execute(text("""
            INSERT INTO adaptive_engine_events
              (id,owner_id,account_id,symbol,event_type,target_type,target_id,event_key,occurred_at,available_at,payload)
            VALUES (:id,:owner,:account,:symbol,'LIVE_RISK_MANDATE_DISABLED','account',:target,:key,:now,:now,CAST(:payload AS json))
        """),{'id':identifier,'owner':owner,'account':account,'symbol':symbol,'target':str(account),
              'key':f'live-risk-revocation:{identifier}','now':int(now.timestamp()),
              'payload':canonical_json({'reason':reason,'mandate_revision':changed,'new_risk_authorized':False})})


def refresh_capital(owner,account,*,lease):
    if not owns_capital() or not lease.owned():
        raise ValueError('LIVE_CAPITAL_OWNER_OR_LEASE_REQUIRED')
    engine=trading_write_engine()
    with engine.connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        context=frozen_context(connection,owner,account)
    binding,wallet=context['binding'],context['wallet']
    if context['settings']['execution_mode']!='LIVE':
        raise ValueError('LIVE_ACCOUNT_MODE_REQUIRED')
    verify(binding,wallet)
    balance=_balance(binding['exchange'],wallet)
    equity=decimal(balance['equity'])
    if not balance['venue_capable'] or equity<=0:
        raise ValueError('LIVE_CAPITAL_EQUITY_UNAVAILABLE')
    raw=context['settings']['limits']
    if digest(raw)!=binding['policy_hash'] or set(LiveLimits.model_fields)-set(raw):
        raise ValueError('LIVE_MANDATE_POLICY_HASH_INVALID')
    limits=LiveLimits.model_validate(raw)
    now=int(time.time())
    with engine.begin() as connection:
        current,current_wallet=scope(connection,owner,account,lock=True)
        if (not owns_capital() or not lease.owned() or current!=binding or current_wallet!=wallet
                or frozen_context(connection,owner,account)['identity']!=context['identity']):
            raise ValueError('LIVE_CAPITAL_CONTEXT_CHANGED')
        capital=context['capital']
        if capital is None:
            # Never reset the historical peak or loss streak on an established
            # account with missing capital state.
            if context['journals']:
                raise ValueError('LIVE_HISTORICAL_CAPITAL_BASELINE_REQUIRED')
            capital={'peak_equity':float(equity),'day_bucket':now//86400,
                     'day_start_equity':float(equity),'last_equity':float(equity),
                     'consecutive_losses':0,'cooldown_until':0}
            anchor={'started_at':now,'capital_identity_digest':binding['canonical_identity_digest'],
                    'identity_binding_id':binding['identity_binding_id'],'initial_loss_streak':0,
                    'source':'AUTHENTICATED_EMPTY_JOURNAL_BASELINE'}
            connection.execute(text("""
                INSERT INTO system_configs(key,value) VALUES (:key,:value)
            """),{'key':f'adaptive.live.capital.origin.{account}','value':canonical_json(anchor)})
        else:
            capital=dict(capital)
            if capital['day_bucket']>now//86400 or decimal(capital['peak_equity'])<=0 or decimal(capital['day_start_equity'])<=0:
                raise ValueError('LIVE_CAPITAL_BASELINE_INVALID')
            if capital['day_bucket']!=now//86400:
                # Preserve original first authenticated observation of UTC day.
                capital.update(day_bucket=now//86400,day_start_equity=float(equity))
            capital.update(peak_equity=float(max(equity,decimal(capital['peak_equity']))),
                           last_equity=float(equity))
        connection.execute(text("""
            INSERT INTO adaptive_live_capital_states
              (account_id,peak_equity,day_bucket,day_start_equity,last_equity,consecutive_losses,cooldown_until,updated_at)
            VALUES (:account,:peak_equity,:day_bucket,:day_start_equity,:last_equity,:consecutive_losses,:cooldown_until,:at)
            ON CONFLICT(account_id) DO UPDATE SET peak_equity=EXCLUDED.peak_equity,
              day_bucket=EXCLUDED.day_bucket,day_start_equity=EXCLUDED.day_start_equity,
              last_equity=EXCLUDED.last_equity,updated_at=EXCLUDED.updated_at
        """),{**capital,'account':account,'at':datetime.now(timezone.utc).isoformat()})
        blockers=capital_blockers(capital,equity,limits,now)
        if HARD_BLOCKERS.intersection(blockers):
            disable_mandate(connection,owner,account,",".join(sorted(HARD_BLOCKERS.intersection(blockers))))
        if not lease.owned():
            raise ValueError('LIVE_CAPITAL_LEASE_LOST')
    return {'capital':capital,'blockers':blockers}


def apply_closed_result(connection,owner,account,payload,limits,proof):
    """Called with the root journal and capital row locked in the same transaction."""
    if not owns_capital() or proof.get('status')!='COMPLETE':
        return payload
    if payload.get('capital_outcome_hash'):
        if payload['capital_outcome_hash']!=proof['outcome_hash']:
            raise ValueError('LIVE_CAPITAL_OUTCOME_CHANGED')
        return payload
    # Loss streak is chronological. A late historical result cannot simply be
    # appended after a later close or silently change a recorded streak.
    closed_at=proof['closed_at']
    newer=connection.execute(text("""
        SELECT EXISTS(SELECT 1 FROM adaptive_execution_journal
          WHERE account_id=:account AND payload->>'capital_outcome_hash' IS NOT NULL
            AND CAST(payload->'native_closed_result'->>'closed_at' AS double precision)>:closed)
    """),{'account':account,'closed':closed_at}).scalar_one()
    replay_losses=None
    if newer:
        replay_losses=_replay_native_loss_sequence(connection,account,payload,proof)
        if replay_losses is None:
            return {**payload,'capital_outcome_status':'HISTORICAL_LOSS_SEQUENCE_RECONCILIATION_REQUIRED'}
    saved=connection.execute(text("""
        SELECT consecutive_losses,cooldown_until FROM adaptive_live_capital_states
        WHERE account_id=:account FOR UPDATE
    """),{'account':account}).mappings().one_or_none()
    if not saved:
        return {**payload,'capital_outcome_status':'LIVE_CAPITAL_BASELINE_REQUIRED'}
    pnl=decimal(proof['realized_net_pnl'])
    losses=replay_losses if replay_losses is not None else saved['consecutive_losses']+1 if pnl<0 else 0
    cooldown=saved['cooldown_until']
    if losses>=limits.max_consecutive_losses:
        cooldown=max(cooldown,int(time.time())+limits.cooldown_seconds)
        disable_mandate(connection,owner,account,"LIVE_CONSECUTIVE_LOSS_LIMIT")
    connection.execute(text("""
        UPDATE adaptive_live_capital_states SET consecutive_losses=:losses,cooldown_until=:cooldown,updated_at=:at
        WHERE account_id=:account
    """),{'account':account,'losses':losses,'cooldown':cooldown,
          'at':datetime.now(timezone.utc).isoformat()})
    return {**payload,'capital_outcome_hash':proof['outcome_hash'],'capital_outcome_status':'RECORDED'}


def _replay_native_loss_sequence(connection,account,payload,proof):
    raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
        {'key':f'adaptive.live.capital.origin.{account}'}).scalar_one_or_none()
    if not raw:
        return None
    anchor=json.loads(raw)
    identity=payload.get('capital_identity_digest')
    binding=payload.get('identity_binding_id')
    if (anchor.get('source')!='AUTHENTICATED_EMPTY_JOURNAL_BASELINE'
            or identity!=anchor.get('capital_identity_digest') or binding!=anchor.get('identity_binding_id')):
        return None
    history=connection.execute(text("""
        SELECT payload FROM adaptive_execution_journal
        WHERE account_id=:account AND payload->>'parent_id' IS NULL
          AND payload->>'management_action' IS NULL
        ORDER BY id
    """),{'account':account}).scalars().all()
    outcomes=[proof]
    for row in history:
        if (not row.get('native_submission_request_hash') or row.get('capital_identity_digest')!=identity
                or row.get('identity_binding_id')!=binding or row['submitted_at']<anchor['started_at']):
            return None
        if row.get('capital_outcome_hash'):
            result=row.get('native_closed_result')
            if not result or row['capital_outcome_hash']!=result.get('outcome_hash'):
                return None
            outcomes.append(result)
    hashes=set()
    for result in outcomes:
        key=result.get('outcome_hash')
        if (result.get('status')!='COMPLETE' or result['closed_at']<anchor['started_at']
                or key!=digest({k:v for k,v in result.items() if k!='outcome_hash'}) or key in hashes):
            return None
        hashes.add(key)
    ordered=sorted(outcomes,key=lambda result:result['closed_at'])
    if any(a['closed_at']==b['closed_at'] and (decimal(a['realized_net_pnl'])<0)!=(decimal(b['realized_net_pnl'])<0)
           for a,b in zip(ordered,ordered[1:])):
        return None
    losses=anchor['initial_loss_streak']
    for result in ordered:
        losses=losses+1 if decimal(result['realized_net_pnl'])<0 else 0
    return losses
