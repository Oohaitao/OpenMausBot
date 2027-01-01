"""Durable owned-position protection changes consumed by the existing recovery lane."""
import os
import time
from datetime import datetime,timezone
from uuid import uuid4,UUID
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel,ConfigDict,Field
from database.connection import read_engine
from services.account_scope import require_owned_account
from services.canonical_market.realtime_cache import market_redis

from sqlalchemy import text

from services.evidence_hash import canonical_json,digest
from services.trading_engines.live_execution_gate import gate
from services.trading_engines.live_executor import _owned,owned_protections
from services.trading_engines.live_exchange_adapters import exchange_adapter
from services.trading_engines.live_risk_observation import frozen_context
from services.trading_engines.live_journal import existing
from services.trading_plans.position_kernel import decimal
from services.trading_risk_engine import take_profit_check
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
        binding,wallet,_,_,_,_=gate(connection,owner,account,version_id,symbol,closing=True,lease=lease)
        saved=existing(connection,account,intent_id)
        if saved:
            return saved
        context=frozen_context(connection,owner,account)
        if action=="ADJUST_TAKE_PROFIT":
            trader=configured_limits(connection,account)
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
    if root['payload'].get('identity_binding_id',binding['identity_binding_id'])!=binding['identity_binding_id']:
        raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
    if intent.get('expected_root_id',root['id'])!=root['id'] or intent['expected_position_revision']!=root['payload'].get('position_revision',0):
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
        from services.trading_engines.live_risk_observation import _protection_record
        effective=_protection_record(root,context['journals'],binding['exchange'])['stop_loss']
        if (proposed-decimal(effective))*sign<0 or (price-proposed)*sign<=0:
            raise ValueError('LIVE_STOP_MUST_REDUCE_RISK')
    else:
        if (proposed-price)*sign<=0 or not take_profit_check(position['entry_price'],proposed,sign>0,minimum=trader.take_profit_min,leverage=position.get('leverage'))['approved']:
            raise ValueError('LIVE_TARGET_INVALID')
    merged[field]=str(proposed)
    payload={'intent':merged,'management_action':action,'closing':True,'parent_id':root['id'],
             'expected_parent_revision':root['payload'].get('position_revision',0),
             'quantity':str(abs(decimal(position['quantity']))),'exchange':binding['exchange'],
             'identity_binding_id':binding['identity_binding_id'],'capital_identity_digest':binding['canonical_identity_digest'],
             'mandate_revision':binding['revision'],'mandate_policy_hash':binding['policy_hash'],
             'submitted_at':int(time.time()),'decision_id':intent.get('decision_id'),
             'request_origin':intent.get('request_origin','professional'),
             'user_request_id':intent.get('user_request_id')}
    payload['native_submission_request_hash']=digest(payload)
    with engine.begin() as connection:
        if action=="ADJUST_TAKE_PROFIT" and configured_limits(connection,account)!=trader:
            raise ValueError("ACCOUNT_RISK_CHANGED")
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

class UserProtectionChange(BaseModel):
    model_config=ConfigDict(extra="forbid",allow_inf_nan=False)
    account_id:int=Field(gt=0)
    root_id:UUID
    request_id:UUID
    expected_revision:int=Field(ge=0)
    action:Literal['MOVE_STOP','ADJUST_TAKE_PROFIT']
    price:float=Field(gt=0)


def user_protection_change(owner,draft):
    """Explicit owner action; persist a management request, not an order send."""
    from services.trading_engines.live_execution_gate import dispatch_enabled
    account=draft.account_id
    if not dispatch_enabled():
        raise HTTPException(409,'LIVE_EXECUTION_DISABLED')
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
        root=connection.execute(text("""
            SELECT id,strategy_version_id,state,payload FROM adaptive_execution_journal
            WHERE account_id=:account AND id=:id AND payload->>'parent_id' IS NULL
        """),{'account':account,'id':str(draft.root_id)}).mappings().one_or_none()
        if not root:
            raise HTTPException(404,'LIVE_POSITION_NOT_FOUND')
    client=market_redis()
    if client is None:
        raise HTTPException(409,'LIVE_CAPITAL_LEASE_UNAVAILABLE')
    namespace=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')
    lease=client.lock(f'{namespace}:cycle:risk:{account}',timeout=120,blocking_timeout=0)
    if not lease.acquire(blocking=False):
        raise HTTPException(409,'LIVE_CAPITAL_LEASE_UNAVAILABLE')
    try:
        intent_id='user-protection:'+str(draft.request_id)
        # Idempotent retries return the exact stored request, never apply the
        # same request ID to a different root, price or action.
        with read_engine().connect() as connection:
            old=existing(connection,account,intent_id)
        if old:
            stored=old['payload']
            key='stop_loss' if draft.action=='MOVE_STOP' else 'take_profit'
            if (stored.get('parent_id')!=str(draft.root_id) or stored.get('management_action')!=draft.action
                    or stored.get('expected_parent_revision')!=draft.expected_revision
                    or decimal(stored['intent'][key])!=decimal(draft.price)):
                raise ValueError('LIVE_USER_REQUEST_ID_CONFLICT')
            return {'id':old['id'],'state':old['state'],'orders_submitted':0}
        if root['state']!='PROTECTED':
            raise ValueError('LIVE_OWNED_POSITION_REQUIRED')
        intent={'symbol':root['payload']['intent']['symbol'],'position_action':draft.action,
                'expected_position_revision':draft.expected_revision,'expected_root_id':str(draft.root_id),
                'request_origin':'owner','user_request_id':str(draft.request_id),
                'stop_loss':draft.price if draft.action=='MOVE_STOP' else None,
                'take_profit':draft.price if draft.action=='ADJUST_TAKE_PROFIT' else None}
        row=request_protection_change(owner,account,root['strategy_version_id'],intent_id,intent,
                                      lease=lease,deadline=time.time()+30)
        return {'id':row['id'],'state':row['state'],'orders_submitted':0}
    except ValueError as error:
        raise HTTPException(409,str(error)) from None
    finally:
        if lease.owned():
            lease.release()
