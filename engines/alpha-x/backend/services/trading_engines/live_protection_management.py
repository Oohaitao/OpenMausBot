"""Durable owned-position protection changes consumed by the existing recovery lane."""
import time
from datetime import datetime,timezone
from uuid import uuid4

from sqlalchemy import text

from services.evidence_hash import canonical_json,digest
from services.trading_engines.live_execution_gate import gate
from services.trading_engines.live_executor import _owned,owned_protections
from services.trading_engines.live_exchange_adapters import exchange_adapter
from services.trading_engines.live_risk_observation import frozen_context
from services.trading_engines.live_submission_record import existing
from services.trading_plans.position_kernel import decimal
from services.trading_risk_engine import require_take_profit_distance
from services.trading_risk_policy import configured_limits
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_positions


def request_protection_change(owner,account,version_id,intent_id,intent,*,lease,deadline):
    action=intent['position_action']
    symbol=intent['symbol']
    if action not in ('MOVE_STOP','ADJUST_TAKE_PROFIT'):
        raise ValueError('LIVE_PROTECTION_ACTION_INVALID')
    engine=trading_write_engine()
    with engine.begin() as connection:
        binding,wallet,settings,version,_,_=gate(connection,owner,account,version_id,symbol,closing=True,lease=lease)
        saved=existing(connection,account,intent_id)
        if saved:
            return saved
        context=frozen_context(connection,owner,account)
        trader=configured_limits(connection,account,binding['exchange'],settings['max_leverage'])
    observed=observe_positions(binding['exchange'],wallet)
    if observed['status']!='available':
        raise ValueError('LIVE_POSITION_OBSERVATION_UNAVAILABLE')
    matches=[item for item in observed['items'] if item['symbol']==symbol]
    if len(matches)!=1:
        raise ValueError('LIVE_OWNED_POSITION_REQUIRED')
    position=matches[0]
    if binding['exchange']=='hyperliquid' and not position['id'].startswith(':'):
        raise ValueError('LIVE_BUILDER_DEX_EXECUTION_NOT_MIGRATED')
    root=_owned(context['journals'],position,symbol,version_id)
    if root['payload'].get('native_submission_request_hash') is None or root['payload'].get('identity_binding_id')!=binding['identity_binding_id']:
        raise ValueError('LIVE_HISTORICAL_EXECUTION_FAMILY_READ_ONLY')
    if intent['expected_position_revision']!=root['payload'].get('position_revision',0):
        raise ValueError('LIVE_POSITION_REVISION_CHANGED')
    if any(row['state'] in ('SUBMITTED','UNKNOWN','INTENT_READY','RECONCILIATION_REQUIRED')
           and row['payload'].get('intent',{}).get('symbol')==symbol for row in context['journals']):
        raise ValueError('LIVE_SYMBOL_ORDER_UNRESOLVED')
    # Price is read only. No writer may be invoked from this request function.
    def no_write(**kwargs):
        raise ValueError('LIVE_PROTECTION_REQUEST_NOT_DISPATCH')
    adapter=exchange_adapter(binding,wallet,no_write,owned_protection_ids=owned_protections(context['journals'],root['id']),
                             timeout=context['rules'].exchange_request_timeout_seconds)
    price=decimal(adapter.price(symbol))
    sign=1 if decimal(position['quantity'])>0 else -1
    merged=dict(root['payload']['intent'])
    field='stop_loss' if action=='MOVE_STOP' else 'take_profit'
    proposed=decimal(intent[field])
    if proposed<=0 or price<=0:
        raise ValueError('LIVE_PROTECTION_INVALID')
    if field=='stop_loss':
        if (proposed-decimal(merged[field]))*sign<0 or (price-proposed)*sign<=0:
            raise ValueError('LIVE_STOP_MUST_REDUCE_RISK')
    else:
        if (proposed-price)*sign<=0:
            raise ValueError('LIVE_TARGET_INVALID')
        require_take_profit_distance(position['entry_price'],proposed,sign>0,trader.take_profit_min)
    merged[field]=str(proposed)
    payload={'intent':merged,'management_action':action,'closing':True,'parent_id':root['id'],
             'expected_parent_revision':root['payload'].get('position_revision',0),
             'quantity':str(abs(decimal(position['quantity']))),'exchange':binding['exchange'],
             'identity_binding_id':binding['identity_binding_id'],'capital_identity_digest':binding['canonical_identity_digest'],
             'mandate_revision':binding['revision'],'mandate_policy_hash':binding['policy_hash'],
             'submitted_at':int(time.time()),'decision_id':intent['decision_id']}
    payload['native_submission_request_hash']=digest(payload)
    with engine.begin() as connection:
        current,current_wallet,_,_,_,_=gate(connection,owner,account,version_id,symbol,closing=True,lease=lease,expected_binding=binding)
        if current_wallet!=wallet or frozen_context(connection,owner,account)['identity']!=context['identity'] or time.time()>=deadline:
            raise ValueError('LIVE_PROTECTION_CONTEXT_CHANGED')
        saved=existing(connection,account,intent_id,lock=True)
        if saved:
            return saved
        identifier=str(uuid4())
        client_id='ax'+digest([account,intent_id])[:28]
        connection.execute(text("""
            INSERT INTO adaptive_execution_journal
              (id,account_id,strategy_version_id,intent_id,client_order_id,state,payload,updated_at)
            VALUES (:id,:account,:version,:intent_id,:client,'SUBMITTED',CAST(:payload AS json),:stamp)
        """),{'id':identifier,'account':account,'version':version_id,'intent_id':intent_id,'client':client_id,
              'payload':canonical_json(payload),'stamp':datetime.now(timezone.utc).isoformat()})
    return {'id':identifier,'state':'SUBMITTED','payload':payload,'client_order_id':client_id}
