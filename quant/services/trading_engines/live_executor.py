"""Recover original legacy receipts or reduce an existing owned position only."""
import time
import math
from datetime import datetime,timezone

from sqlalchemy import text
from requests.exceptions import RequestException
from redis.exceptions import RedisError

from services.evidence_hash import canonical_json,digest
from services.account_scope import require_owned_account
from services.trading_engines.live_execution_gate import gate
from services.trading_engines.live_exchange_adapters import exchange_adapter,load_equity_contract
from services.trading_engines.live_journal import same_quantity
from services.trading_engines.live_risk_observation import frozen_context,_balance
from services.trading_engines.live_journal import prepare,prepare_equity,existing,persist_before_dispatch,persist_unknown_outcome
from services.trading_plans.position_kernel import decimal,authorize_action,validate_management_intent
from services.trading_risk_policy import configured_limits,runtime_policy
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_positions


def _owned(journals,position,symbol,version_id):
    roots=[j for j in journals if not j['payload'].get('parent_id')
           and j['state']=='PROTECTED' and j['payload']['intent']['symbol']==symbol]
    if not position:
        if roots:
            raise ValueError('LIVE_OWNED_POSITION_UNRESOLVED')
        return None
    if len(roots)!=1 or roots[0]['strategy_version_id']!=version_id:
        raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
    root=roots[0]
    saved=root['payload']
    known=(saved.get('reconciliation') or saved.get('exchange_result') or {}).get('filled_quantity')
    if known is None or not same_quantity(abs(decimal(position['quantity'])),known) or (
            decimal(position['quantity'])>0)!=(saved['intent']['operation']=='buy'):
        raise ValueError('LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR')
    return root


def owned_protections(rows,root_id):
    identifiers=set()
    for row in rows:
        payload=row['payload']
        if row['id']!=root_id and payload.get('parent_id')!=root_id:
            continue
        for proof in (payload.get('protection_result'),
                      (payload.get('native_pending_protection') or {}).get('proof'),
                      (payload.get('exchange_result') or {}).get('protection'),
                      (payload.get('reconciliation') or {}).get('protection')):
            if proof:
                identifiers.update(str(proof[k]) for k in ('sl_order_id','tp_order_id') if proof.get(k) is not None)
    return identifiers


def _exit_terms(intent,version,root,position):
    action=intent['position_action']
    if not root or not position:
        raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
    p=root['payload']
    if intent.get('expected_position_revision')!=p.get('position_revision',0):
        raise ValueError('LIVE_POSITION_REVISION_CHANGED')
    holding=p.get('holding_policy')
    if not holding:
        raise ValueError('TRADER_HOLDING_POLICY_REQUIRED')
    q=decimal(position['quantity'])
    authorize_action({'quantity':q,'origin_strategy_version_id':root['strategy_version_id'],
        'opened_at':p['submitted_at'],'last_action_at':p.get('last_action_at',p['submitted_at']),
        'additions':p.get('additions',0)},action,version['id'],holding,int(time.time()),entry_ready=False)
    portion=decimal(intent['portion']) if action=='REDUCE' else decimal(1)
    if not 0<portion<=1:
        raise ValueError('LIVE_REDUCTION_FRACTION_INVALID')
    validate_management_intent(version['definition'],action,portion,entry_ready=False)
    return abs(q)*portion,'sell' if q>0 else 'buy',holding


def execute_intent(owner,account,version_id,intent_id,intent,*,lease,pool=None,selection=None,deadline):
    """Durable same-transaction reservation, then a single venue submission.

    Only the native cycle/recovery lanes may call this internal function.
    """
    native=intent.get('market_type')=='US_EQUITY'
    market='US_EQUITY' if native else 'CRYPTO'
    symbol=intent['symbol']
    engine=trading_write_engine()
    row=None
    if not math.isfinite(deadline):
        raise ValueError("LIVE_CYCLE_DEADLINE_INVALID")
    with engine.begin() as connection:
        require_owned_account(account,owner,connection=connection,market_type=market)
        item=None
        if native:
            from services.canonical_market.source import require_market_instrument
            item=require_market_instrument(market,intent['instrument_id'],connection=connection)
        saved=existing(connection,account,intent_id)
        if saved:
            return saved
        # This legacy adapter used separate mandate risk ratios. It is recovery-only.
        # New exposure goes through investment.execution with the current account's policy.
        if intent.get('operation')!='close' or intent.get('position_action') not in ('REDUCE','CLOSE'):
            raise ValueError('LEGACY_MANDATE_ENTRY_RETIRED')
        binding,wallet,settings_row,version,limits,_=gate(connection,owner,account,version_id,symbol,
            closing=True,lease=lease,instrument=item)
        context=frozen_context(connection,owner,account,market_type=market)
        trader=configured_limits(connection,account,binding['exchange'],settings_row['max_leverage'])
        rules=runtime_policy(trader,settings_row['max_leverage'])
        slippage=limits.exit_slippage(trader.entry_deviation)
    # No account DB lock spans exchange network reads.
    # A reduce-only exit does not require opening capital or USD conversion.
    # The existing binding and native owned-position check still apply.
    if native:
        balance={'equity':None}
        native_scope={'native':True,'dexes':(item['dex'],)} if item['venue']=='hyperliquid' else {'native':True}
    else:
        balance=_balance(binding['exchange'],wallet)
        native_scope={}
    observed=observe_positions(binding['exchange'],wallet,**native_scope)
    if observed['status']!='available' or (not native and not balance['venue_capable']):
        raise ValueError('LIVE_ACCOUNT_STATE_UNAVAILABLE')
    positions=observed['items']
    if binding['exchange']=='hyperliquid' and any(p['symbol']==symbol and not p['id'].startswith((item['dex'] if native else '')+':') for p in positions):
        raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
    if len({p['symbol'] for p in positions})!=len(positions):
        raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
    position=next((p for p in positions if p['symbol']==symbol),None)
    if any(j['state'] in ('INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED') and j['payload'].get('intent',{}).get('symbol')==symbol for j in context['journals']):
        raise ValueError('LIVE_SYMBOL_ORDER_UNRESOLVED')
    root=_owned(context['journals'],position,symbol,version_id)
    if not root or (native and root['payload'].get('instrument_id')!=item['instrument_id']):
        raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
    if (root['payload'].get('identity_binding_id',binding['identity_binding_id'])!=binding['identity_binding_id']
                 or root['payload'].get('capital_identity_digest',binding['canonical_identity_digest'])!=binding['canonical_identity_digest']):
        raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
    owned=owned_protections(context['journals'],root['id'])
    def guard(*,closing):
        if not lease.owned():
            raise ValueError('LIVE_LEASE_LOST')
        if not closing:
            raise ValueError('LIVE_RECOVERY_REDUCE_ONLY')
        with engine.begin() as connection:
            _,latest_wallet,latest,_,latest_limits,_=gate(connection,owner,account,version_id,symbol,
                closing=True,lease=lease,exclude_id=row['id'],expected_binding=binding,instrument=item)
            if latest_wallet!=wallet or latest['revision']!=settings_row['revision']:
                raise ValueError('LIVE_EXECUTION_CONTEXT_CHANGED')
            if latest_limits.exit_slippage(configured_limits(connection,account).entry_deviation)<slippage:
                raise ValueError('LIVE_EXECUTION_CONTEXT_CHANGED')
    contract=load_equity_contract(item) if native else None
    adapter=exchange_adapter(binding,wallet,guard,owned_protection_ids=owned,
                              timeout=rules.exchange_request_timeout_seconds,contract=contract)
    price=decimal(adapter.price(symbol))
    if price<=0 or time.time()>=deadline:
        raise ValueError('LIVE_CYCLE_EXPIRED_OR_PRICE_UNAVAILABLE')
    intent={**intent,'execution_exchange':binding['exchange']}
    quantity,side,holding=_exit_terms(intent,version,root,position)
    normalized={**intent,'prior_position_quantity':str(abs(decimal(position['quantity'])))}
    if native:
        # A partial close keeps the originating strategy's current protection.
        normalized.update(stop_loss=root['payload']['intent']['stop_loss'],take_profit=root['payload']['intent']['take_profit'])
    prepare_order=prepare_equity if native else prepare
    native_args={'contract':contract,'slippage':slippage} if native else {}
    record=prepare_order(account,version_id,intent_id,normalized,binding,quantity=quantity,reference_price=price,
        equity=balance['equity'],risk_policy_version=digest(trader.model_dump()),holding_policy=holding,
        account_risk=None,parent={**root,'account_id':account},**native_args)
    with engine.begin() as connection:
        _,latest_wallet,_,_,latest_limits,_=gate(connection,owner,account,version_id,symbol,
            closing=True,lease=lease,expected_binding=binding,instrument=item)
        if latest_wallet!=wallet:
            raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
        if time.time()>=deadline:
            raise ValueError('LIVE_CYCLE_EXPIRED')
        if latest_limits.exit_slippage(configured_limits(connection,account).entry_deviation)<slippage:
            raise ValueError('LIVE_EXECUTION_CONTEXT_CHANGED')
        row=persist_before_dispatch(connection,owner,record)
        if not row['new_record']:
            return row
    try:
        # Reduce orders require the unchanged owned position.
        adapter.require_position(symbol,abs(decimal(position['quantity'])),decimal(position['quantity'])>0)
        request={'native_request':row['payload']['native_request']} if native else {}
        result=adapter.submit(symbol,side,quantity,price,normalized,row['client_order_id'],slippage,True,**request)
    except (ValueError,RuntimeError,RequestException,RedisError,KeyError,TypeError) as error:
        with engine.begin() as connection:
            return persist_unknown_outcome(connection,owner,account,intent_id,record['request_hash'],type(error).__name__)
    # Persist actual transport acknowledgement before later receipt/protection
    # reconciliation. Do not claim a filled trade protected based on ACK alone.
    with engine.begin() as connection:
        durable=existing(connection,account,intent_id,lock=True)
        if durable['state']!='SUBMITTED':
            return durable
        state='CANCELLED' if result['terminal'] and decimal(result['filled_quantity'])==0 else (
            'RECONCILIATION_REQUIRED' if result['terminal'] else 'UNKNOWN')
        payload={**durable['payload'],'exchange_result':result,'native_submission_phase':'VENUE_RESPONSE_RECORDED'}
        connection.execute(text("""
            UPDATE adaptive_execution_journal SET state=:state,payload=CAST(:payload AS json),updated_at=:now
            WHERE id=:id AND account_id=:account
        """),{'state':state,'payload':canonical_json(payload),'now':datetime.now(timezone.utc).isoformat(),
              'id':durable['id'],'account':account})
        return {**durable,'state':state,'payload':payload}
