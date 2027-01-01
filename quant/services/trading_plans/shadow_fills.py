"""Original simulated entry and protection fills for a locked SHADOW plan.

The caller must own the account transaction and pass a current deterministic
risk-policy check. No worker is activated by this module.
"""
from .plan_state import transition
from services.evidence_hash import digest
from services.trading_risk_policy import configured_limits
from .position_kernel import apply_fill, decimal
from .shadow_funding import funding_evidence
from .shadow_portfolio import check_new_risk, plans_for_account, portfolio
from .simulation_costs import COST_BASIS,fill_price,fee_amount


def check_fill_limits(connection, account, payload, *, margin, equity, price, stop, take, sign, leverage):
    """Reprice a pending open or add using this fill, including both margin-based fees."""
    limits = configured_limits(connection, account)
    if digest(limits.model_dump()) != payload.get('risk_policy_version'):
        raise ValueError('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
    if not limits.min_leverage <= leverage <= limits.max_leverage:
        raise ValueError('ACCOUNT_LEVERAGE_LIMIT')
    if not 0 < decimal(margin) <= decimal(equity)*limits.entry_margin_cap:
        raise ValueError('ACCOUNT_ENTRY_MARGIN_LIMIT')
    if payload.get('fee_rate') is None or decimal(payload['fee_rate']) < 0:
        raise ValueError('REPLAY_ENTRY_FEE_UNAVAILABLE')
    price, stop = decimal(price), decimal(stop)
    from investment.risk import verify_exit_prices
    verify_exit_prices(sign, stop, decimal(take) if take is not None else None, price, leverage=leverage, entry_limits=limits)
    loss = abs(price - stop)*decimal(leverage) + (price + stop)*decimal(payload['fee_rate'])
    if loss > price*limits.stop_risk_cap:
        raise ValueError('ACCOUNT_ENTRY_STOP_LIMIT')


def entry_fill(connection,owner,account,plan,bar,rules,initial_capital):
    if plan['state']!='ENTRY_PENDING' or plan['execution_mode']!='SHADOW':
        raise ValueError('UNFILLED_PENDING_ENTRY_REQUIRED')
    payload=plan['payload']
    intent=payload['intent']
    at=int(bar['timestamp'])
    cursor=payload.get('last_reconciled_at',payload['created_at_epoch']//60*60)
    if at!=cursor+60:
        raise ValueError('SHADOW_RECONCILIATION_HISTORY_GAP')
    sign=1 if intent['operation']=='buy' else -1
    if intent['operation'] not in ('buy','sell'):
        raise ValueError('SHADOW_ENTRY_INTENT_INVALID')
    leverage=int(intent['requested_risk']['leverage'])
    budget=float(payload['margin_budget'])
    price=float(fill_price(bar['open'],sign,payload.get('slippage') or 0,leverage,opening=True))
    stop,take=float(intent['stop_loss']['price']),intent['take_profit']['price']
    if take is not None:
        take=float(take)
    def blocked(reason):
        return transition(connection,owner,account,plan,'BLOCKED','SHADOW_ENTRY_BLOCKED',
                          {'reason':reason,'last_reconciled_at':at,'margin_budget':0},expected_revision=plan['revision'])
    if at>=payload['expires_at']:
        return blocked('SHADOW_ENTRY_EXPIRED')
    if min(price,stop)<=0 or (price-stop)*sign<=0 or (take is not None and (take<=0 or (take-price)*sign<=0)):
        return blocked('PROTECTION_INVALID_AFTER_GAP')
    quantity=sign*budget*leverage/price
    try:
        plans=plans_for_account(connection,account)
        check_fill_limits(connection,account,payload,margin=budget,equity=portfolio(plans,initial_capital)['total_assets'],
                          price=price,stop=stop,take=take,sign=sign,leverage=leverage)
        risk=check_new_risk(plans,initial_capital,rules,symbol=plan['symbol'],
            quantity=quantity,price=price,stop=stop,leverage=leverage,exclude_plan_id=plan['id'])
    except ValueError as error:
        return blocked(str(error))
    fee_rate=payload.get('fee_rate')
    ledger=apply_fill({'direction':sign,'leverage':str(leverage)},action='OPEN',quantity=abs(quantity),
        price=price,fee=fee_amount(quantity,price,fee_rate or 0,leverage),at=at,
        fill_id=f"{plan['id']}:open",source_id=plan['origin_strategy_version_id'],reference_price=bar['open'])
    changes={'position':{'quantity':quantity,'entry_price':price,'avg_cost':price,'leverage':leverage,
                         'stop_loss':stop,'take_profit':take},
        'filled_at':at,'fill_model':'NEXT_CLOSED_MINUTE_OPEN','last_reconciled_at':at,
        'funding_status':'UNAVAILABLE','fill_account_risk':risk,'fill_ledger':ledger,
        'realized_pnl':float(ledger['realized_net_pnl'])}
    if payload.get('holding_policy'):
        changes['expires_at']=at+payload['holding_policy']['max_holding_seconds']
    return transition(connection,owner,account,plan,'POSITION_OPEN','SHADOW_ORDER_SIMULATED',changes,
                      expected_revision=plan['revision'])


def protection_exit(plan,bar):
    """Return the original adverse-first exit trigger; no synthetic market bars."""
    payload=plan['payload']
    position=payload['position']
    at=int(bar['timestamp'])
    sign=1 if position['quantity']>0 else -1
    stop,take=position['stop_loss'],position['take_profit']
    hit_stop=bar['low']<=stop if sign>0 else bar['high']>=stop
    hit_take=take is not None and (bar['high']>=take if sign>0 else bar['low']<=take)
    if plan['state']=='EXIT_PENDING' and at>payload.get('exit_requested_at',0):
        return bar['open'],at,'DECISION_EXIT'
    if hit_stop:
        return (min(bar['open'],stop) if sign>0 else max(bar['open'],stop)),at,'AMBIGUOUS_STOP_FIRST' if hit_take else 'STOP'
    if hit_take:
        return take,at,'TAKE_PROFIT'
    if payload.get('expires_at') and at+60>=payload['expires_at']:
        return bar['close'],at+60,'MAX_HOLDING_HORIZON'
    return None


def close_fill(connection,owner,account,plan,price,at,reason):
    payload=plan['payload']
    position=payload['position']
    quantity=position['quantity']
    sign=1 if quantity>0 else -1
    leverage=position['leverage']
    fee_rate=payload.get('fee_rate')
    exit_price=float(fill_price(price,sign,payload.get('slippage') or 0,leverage,opening=False))
    funding=funding_evidence(connection,plan,at)
    ledger=payload.get('fill_ledger')
    fees=float(fee_amount(quantity,position['entry_price']+exit_price,fee_rate or 0,leverage))
    pnl=(exit_price-position['entry_price'])*quantity-fees-funding['funding_paid']
    if ledger:
        ledger=apply_fill({**ledger,'funding_paid':str(funding['funding_paid'])},action='CLOSE',quantity=abs(quantity),
            price=exit_price,fee=fee_amount(quantity,exit_price,fee_rate or 0,leverage),at=at,
            fill_id=f"{plan['id']}:close:{at}",source_id=plan['origin_strategy_version_id'],reference_price=price)
        pnl,fees=float(ledger['realized_net_pnl']),float(ledger['fees'])
    if plan['state']!='EXIT_PENDING':
        plan=transition(connection,owner,account,plan,'EXIT_PENDING','PLAN_EXIT_REQUESTED',
                        {'exit_reason':reason},expected_revision=plan['revision'])
    changes={**funding,'position':None,'pending_protection':None,'pending_position_action':None,'simulated_exit_price':exit_price,'closed_at':at,'fees':fees,
        'realized_pnl':pnl,'exit_reason':reason,'fill_model':'CAUSAL_MINUTE_MARKET_V1',
        'evidence_origin':'SHADOW','cost_basis':COST_BASIS,
        'performance_eligible':bool(ledger and fee_rate is not None and payload.get('slippage') is not None
                                    and funding['funding_status']=='COMPLETE')}
    if ledger:
        changes['fill_ledger']=ledger
    return transition(connection,owner,account,plan,'CLOSED','SHADOW_ORDER_SIMULATED',changes,
                      expected_revision=plan['revision'])


def equity_accounting_fill(ledger, *, instrument, action, quantity, reference_price,
                           half_spread, slippage, fee_rate, quote_to_usd, direction,
                           leverage, at, fill_id, strategy_version_id):
    """Apply a verified simulated fill using native quote notional, not Crypto margin fees.

    Caller owns the plan transaction and supplies causal observed market/cost
    evidence. Persist the returned ledger through the existing plan transition.
    No order submission, approval, or implicit FX/funding default here.
    """
    from .position_kernel import decimal
    from .simulation_costs import EquityReplayCosts
    if instrument['market_type']!='US_EQUITY' or instrument['instrument_type'] not in ('TOKENIZED_EQUITY','PERPETUAL'):
        raise ValueError('EQUITY_INSTRUMENT_NOT_TRADABLE')
    if instrument['instrument_type']=='PERPETUAL' and instrument.get('contract_multiplier')!=1:
        raise ValueError('EQUITY_CONTRACT_UNIT_UNCONFIRMED')
    if direction not in (-1,1) or leverage<1 or (instrument['instrument_type']=='TOKENIZED_EQUITY' and (direction!=1 or leverage!=1)):
        raise ValueError('EQUITY_DIRECTION_OR_LEVERAGE_INVALID')
    q,reference,spread,slip,rate,fx=(decimal(v) for v in
        (quantity,reference_price,half_spread,slippage,fee_rate,quote_to_usd))
    if min(q,reference,fx)<=0 or min(spread,slip,rate)<0:
        raise ValueError('EQUITY_FILL_COST_UNAVAILABLE')
    # Same spread and slippage formula as the research replay, with no invented
    # order-book observation. Normalize each actual fill to the account USD unit.
    costs=EquityReplayCosts(instrument['instrument_id'],instrument['quote_currency'],1.,
        {at:spread},{},'NOT_APPLICABLE' if instrument['instrument_type']=='TOKENIZED_EQUITY' else 'OBSERVED_RATES_COVERAGE_UNVERIFIED')
    native_price=costs.fill(at,reference,direction,slip,opening=action in ('OPEN','ADD'))
    if native_price<=0:
        raise ValueError('EQUITY_FILL_PRICE_INVALID')
    if ledger and (ledger.get('currency')!='USD' or ledger.get('instrument_id')!=instrument['instrument_id']
                   or ledger.get('direction')!=direction or decimal(ledger['leverage'])!=decimal(leverage)):
        raise ValueError('EQUITY_FILL_LEDGER_SCOPE_MISMATCH')
    state=ledger or {'direction':direction,'leverage':str(leverage),'currency':'USD',
                     'instrument_id':instrument['instrument_id']}
    return apply_fill(state,action=action,quantity=q,price=native_price*fx,
        fee=q*native_price*fx*rate,at=at,fill_id=fill_id,
        source_id=strategy_version_id,reference_price=reference*fx)
