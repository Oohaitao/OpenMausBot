"""Original SHADOW plan transition contract, on the native Core transaction."""
from uuid import uuid4
import time

from sqlalchemy import text

from services.evidence_hash import canonical_json


TRANSITIONS = {
    'DRAFT': {'WAITING_ENTRY','BLOCKED','CANCELLED'},
    'WAITING_ENTRY': {'ENTRY_PENDING','CANCELLED','EXPIRED','BLOCKED'},
    'ENTRY_PENDING': {'PARTIALLY_FILLED','POSITION_OPEN','RECONCILIATION_REQUIRED','BLOCKED','CANCELLED'},
    'PARTIALLY_FILLED': {'POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING','RECONCILIATION_REQUIRED'},
    'POSITION_OPEN': {'POSITION_MANAGING','EXIT_PENDING','RECONCILIATION_REQUIRED'},
    'POSITION_MANAGING': {'POSITION_MANAGING','EXIT_PENDING','RECONCILIATION_REQUIRED'},
    'EXIT_PENDING': {'CLOSED','RECONCILIATION_REQUIRED'},
}


def transition(connection, owner, account, plan, state, event, changes, *, expected_revision):
    if plan['account_id']!=account or plan['execution_mode']!='SHADOW':
        raise ValueError('plan_scope_or_execution_mode_mismatch')
    if expected_revision!=plan['revision']:
        raise ValueError('plan_revision_conflict')
    if state not in TRANSITIONS.get(plan['state'],set()):
        raise ValueError('invalid_plan_transition')
    revision=expected_revision+1
    payload={**plan['payload'],**changes}
    args={'id':plan['id'],'account':account,'owner':owner,'revision':revision,
          'previous':expected_revision,'state':state,'payload':canonical_json(payload)}
    changed=connection.execute(text("""
        UPDATE adaptive_trading_plans SET state=:state,revision=:revision,payload=CAST(:payload AS json)
        WHERE id=:id AND account_id=:account AND execution_mode='SHADOW' AND revision=:previous
    """),args).rowcount
    if changed!=1:
        raise ValueError('plan_revision_conflict')
    now=int(time.time())
    connection.execute(text("""
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
            event_key,occurred_at,available_at,payload)
        VALUES (:event_id,:owner,:account,:symbol,:event,'plan',:id,:key,:now,:now,CAST(:proof AS json))
    """),{**args,'event_id':str(uuid4()),'symbol':plan['symbol'],'event':event,
         'key':f"plan:{plan['id']}:{revision}",'now':now,
         'proof':canonical_json({'old_state':plan['state'],'new_state':state,
           'prior_revision':expected_revision,'revision':revision,
           **({'market_type':'US_EQUITY','instrument_id':payload['instrument_id']} if payload.get('market_type')=='US_EQUITY' else {}),**changes})})
    return {**plan,'revision':revision,'state':state,'payload':payload}
