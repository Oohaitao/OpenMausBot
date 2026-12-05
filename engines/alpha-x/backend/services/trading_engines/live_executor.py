"""Native durable execution transaction, not exposed through a public API.

Only the internal professional decision cycle may call this after exclusive
writer handoff. The runtime owner and enable flags are intentionally unset.
"""
import time
import math
from datetime import datetime,timezone

from sqlalchemy import text
from requests.exceptions import RequestException
from redis.exceptions import RedisError

from services.evidence_hash import canonical_json,digest
from services.account_scope import require_owned_account
from services.entry_candidate_service import reserve_signal
from services.trading_engines.live_execution_gate import gate,current_risk,require_selection
from services.trading_engines.live_exchange_adapters import exchange_adapter,load_equity_contract
from services.trading_engines.live_journal import same_quantity,position_fingerprint,capital_execution_fingerprint
from services.trading_engines.live_risk_observation import frozen_context,assess,_balance
from services.trading_engines.live_journal import prepare,prepare_equity,existing,persist_before_dispatch,persist_unknown_outcome
from services.trading_plans.portfolio_risk import check_limits,available_entry_margin
from services.trading_plans.position_kernel import (decimal,authorize_action,validate_management_intent,
    evaluated_policy,exceeds_portion_limit)
from services.trading_risk_engine import require_take_profit_distance
from services.trading_risk_policy import configured_limits,runtime_policy
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_positions,observe_open_orders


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


def _normalise(intent,version,root,position,price,balance,positions,journals,trader,limits,rules):
    action=intent['position_action']
    closing=action in ('REDUCE','CLOSE')
    q=decimal(position['quantity']) if position else decimal(0)
    definition=version['definition']
    holding=root['payload'].get('holding_policy') if root else evaluated_policy(definition)
    if not holding:
        raise ValueError('TRADER_HOLDING_POLICY_REQUIRED')
    if action not in ('OPEN','ADD','REDUCE','CLOSE') or (intent['operation']=='close')!=closing:
        raise ValueError('LIVE_ACTION_OPERATION_MISMATCH')
    if action!='OPEN':
        if not root or intent.get('expected_position_revision')!=root['payload'].get('position_revision',0):
            raise ValueError('LIVE_POSITION_REVISION_CHANGED')
        p=root['payload']
        authorize_action({'quantity':q,'origin_strategy_version_id':version['id'],
            'opened_at':p['submitted_at'],'last_action_at':p.get('last_action_at',p['submitted_at']),
            'additions':p.get('additions',0)},action,version['id'],holding,int(time.time()),entry_ready=not closing)
    elif q or len(positions)>=limits.max_positions:
        raise ValueError('LIVE_POSITION_LIMIT')
    if closing:
        portion=decimal(intent['portion']) if action=='REDUCE' else decimal(1)
        if not 0<portion<=1:
            raise ValueError('LIVE_REDUCTION_FRACTION_INVALID')
        validate_management_intent(definition,action,portion,entry_ready=False)
        return abs(q)*portion,'sell' if q>0 else 'buy',holding,None
    if balance.get('budget_complete') is False:
        raise ValueError('LIVE_CAPITAL_BUDGET_UNAVAILABLE')
    equity,cash=decimal(balance['equity']),decimal(balance['available_balance'])
    side=intent['operation']
    if side not in ('buy','sell') or definition['direction']!=('long' if side=='buy' else 'short'):
        raise ValueError('LIVE_STRATEGY_DIRECTION_MISMATCH')
    portion=decimal(intent['portion'])
    leverage=int(intent['leverage'])
    if (equity<=0 or cash<=0 or portion<=0 or not 1<=leverage<=min(
            trader.max_leverage,rules.leverage_cap,holding['leverage_cap'])
            or exceeds_portion_limit(portion,trader.margin_per_entry,trader.position_portion_tolerance)):
        raise ValueError('LIVE_RISK_BUDGET_EXCEEDED')
    validate_management_intent(definition,action,portion,entry_ready=True,
                               relative_tolerance=trader.position_portion_tolerance)
    sign=1 if side=='buy' else -1
    stop,take=decimal(intent['stop_loss']),decimal(intent['take_profit'])
    if (price-stop)*sign<=0 or (take-price)*sign<=0 or abs(price-stop)/price<decimal(trader.stop_min):
        raise ValueError('LIVE_PROTECTION_INVALID')
    if abs(price-stop)/price*leverage>decimal(trader.stop_risk):
        raise ValueError('LIVE_STOP_RISK_EXCEEDED')
    basis=equity if intent['execution_exchange']=='binance' else cash
    margin=available_entry_margin(equity=equity,cash=cash,margin_used=balance['used_margin'],
        entry_limit=basis*portion,total_ratio=trader.margin_total)
    if margin<=0:
        raise ValueError('LIVE_MARGIN_LIMIT')
    quantity=margin*leverage/price
    if action=='OPEN' and exceeds_portion_limit(margin/equity,holding['max_position_portion'],trader.position_portion_tolerance):
        raise ValueError('LIVE_INITIAL_POSITION_LIMIT')
    if action=='ADD':
        if ((q>0)!=(side=='buy') or (stop-decimal(root['payload']['intent']['stop_loss']))*sign<0
                or position['leverage'] is None or decimal(position['leverage'])!=decimal(leverage)):
            raise ValueError('LIVE_ADD_DIRECTION_OR_PROTECTION_INVALID')
        if exceeds_portion_limit((abs(q)+quantity)*price/leverage/equity,holding['max_position_portion'],
                                 trader.position_portion_tolerance):
            raise ValueError('LIVE_ADD_TOTAL_POSITION_LIMIT')
    require_take_profit_distance(price,take,side=='buy',trader.take_profit_min,
        quantity=quantity,position={'quantity':q,'entry_price':position['entry_price']} if position else None)
    worst_price=price*(1+decimal(limits.max_slippage)*sign)
    if (worst_price-stop)*sign<=0 or (take-worst_price)*sign<=0:
        raise ValueError('LIVE_PROTECTION_SLIPPAGE_BOUNDARY')
    if quantity*abs(worst_price-stop)>equity*decimal(limits.max_trade_risk):
        raise ValueError('LIVE_STOP_RISK_EXCEEDED')
    actual=[]
    for item in positions:
        origin=next((j for j in journals if j['state']=='PROTECTED' and not j['payload'].get('parent_id')
                     and j['payload']['intent']['symbol']==item['symbol']),None)
        if not origin:
            raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
        actual.append({'symbol':item['symbol'],'quantity':item['quantity'],
            'reference_price':item['mark_price'],'stop_loss':origin['payload']['intent']['stop_loss']})
    risk=check_limits(rules,equity=equity,margin_used=decimal(balance['used_margin']),positions=actual,
        reservations=[],proposed={'symbol':intent['symbol'],'quantity':quantity,
        'reference_price':price,'stop_loss':stop,'margin':margin})
    return quantity,side,holding,risk


def execute_intent(owner,account,version_id,intent_id,intent,*,lease,pool=None,selection=None,deadline):
    """Durable same-transaction reservation, then a single venue submission.

    Only the native cycle/recovery lanes may call this internal function.
    """
    native=intent.get('market_type')=='US_EQUITY'
    market='US_EQUITY' if native else 'CRYPTO'
    symbol=intent['symbol']
    closing=intent['operation']=='close'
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
        binding,wallet,settings_row,version,limits,settings=gate(connection,owner,account,version_id,symbol,
            closing=closing,lease=lease,instrument=item)
        context=frozen_context(connection,owner,account,market_type=market)
        if not closing:
            current_risk(connection,owner,account)
            candidate=require_selection(pool,selection,version_id,account,symbol,settings,settings_row['revision'])
            deadline=min(deadline,candidate['signal_valid_until'])
        trader=configured_limits(connection,account,binding['exchange'],settings_row['max_leverage'])
        rules=runtime_policy(trader,settings_row['max_leverage'])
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
    orders=None if closing else observe_open_orders(binding['exchange'],wallet,**native_scope)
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
    if native and (not root or root['payload'].get('instrument_id')!=item['instrument_id']):
        raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
    if root and (root['payload'].get('identity_binding_id',binding['identity_binding_id'])!=binding['identity_binding_id']
                 or root['payload'].get('capital_identity_digest',binding['canonical_identity_digest'])!=binding['canonical_identity_digest']):
        raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
    expected_positions=position_fingerprint(positions)
    owned=owned_protections(context['journals'],root['id']) if root else set()
    def guard(*,closing):
        if not lease.owned():
            raise ValueError('LIVE_LEASE_LOST')
        if not closing and time.time()>=deadline:
            raise ValueError('LIVE_CYCLE_EXPIRED')
        with engine.begin() as connection:
            latest_binding,latest_wallet,latest,_,_,_=gate(connection,owner,account,version_id,symbol,
                closing=closing,lease=lease,exclude_id=row['id'],expected_binding=binding,instrument=item)
            if latest_wallet!=wallet or latest['revision']!=settings_row['revision']:
                raise ValueError('LIVE_EXECUTION_CONTEXT_CHANGED')
        if not closing:
            fresh=observe_positions(binding['exchange'],wallet,**native_scope)
            if fresh['status']!='available' or position_fingerprint(fresh['items'])!=expected_positions:
                raise ValueError('LIVE_POSITION_CHANGED_DURING_RISK_CHECK')
    contract=load_equity_contract(item) if native else None
    adapter=exchange_adapter(binding,wallet,guard,owned_protection_ids=owned,
                              timeout=rules.exchange_request_timeout_seconds,contract=contract)
    price=decimal(adapter.price(symbol))
    if price<=0 or time.time()>=deadline:
        raise ValueError('LIVE_CYCLE_EXPIRED_OR_PRICE_UNAVAILABLE')
    if not closing:
        reference=decimal(intent['model_reference_price'])
        if reference<=0 or abs(price/reference-1)>decimal(trader.entry_deviation):
            raise ValueError('LIVE_ENTRY_PRICE_DEVIATION')
        assessed=assess(context,balance,observed,orders,int(time.time()))
        if not assessed['checks_passed']:
            raise ValueError('LIVE_FRESH_CAPITAL_RISK_BLOCKED')
    intent={**intent,'execution_exchange':binding['exchange']}
    quantity,side,holding,risk=_normalise(intent,version,root,position,price,balance,positions,
                                         context['journals'],trader,limits,rules)
    normalized={**intent,'prior_position_quantity':str(abs(decimal(position['quantity']))) if position else '0'}
    if native:
        # A partial close keeps the originating strategy's current protection.
        normalized.update(stop_loss=root['payload']['intent']['stop_loss'],take_profit=root['payload']['intent']['take_profit'])
    prepare_order=prepare_equity if native else prepare
    native_args={'contract':contract,'slippage':limits.max_slippage} if native else {}
    record=prepare_order(account,version_id,intent_id,normalized,binding,quantity=quantity,reference_price=price,
        equity=balance['equity'],risk_policy_version=digest(trader.model_dump()),holding_policy=holding,
        account_risk=risk,parent={**root,'account_id':account} if root else None,**native_args)
    with engine.begin() as connection:
        latest,latest_wallet,_,_,_,_=gate(connection,owner,account,version_id,symbol,
            closing=closing,lease=lease,expected_binding=binding,instrument=item)
        if latest_wallet!=wallet:
            raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
        if time.time()>=deadline:
            raise ValueError('LIVE_CYCLE_EXPIRED')
        if not closing:
            latest_context,_=current_risk(connection,owner,account)
            if capital_execution_fingerprint(latest_context['journals'])!=capital_execution_fingerprint(context['journals']):
                raise ValueError('LIVE_CAPITAL_ACTIVITY_CHANGED')
            signal_id=reserve_signal(connection,owner,account,symbol,settings.market_source,version_id,pool=pool)
            record['payload']['entry_signal_id']=signal_id
            record['request_hash']=digest(record['payload'])
        row=persist_before_dispatch(connection,owner,record)
        if not row['new_record']:
            return row
    try:
        # Reduce orders require the unchanged owned position.
        if closing:
            adapter.require_position(symbol,abs(decimal(position['quantity'])),decimal(position['quantity'])>0)
        request={'native_request':row['payload']['native_request']} if native else {}
        result=adapter.submit(symbol,side,quantity,price,normalized,row['client_order_id'],limits.max_slippage,closing,**request)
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
