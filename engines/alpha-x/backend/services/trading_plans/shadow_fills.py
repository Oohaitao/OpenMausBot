"""Original simulated entry and protection fills for a locked SHADOW plan.

The caller must own the account transaction and pass a current deterministic
risk-policy check. No worker is activated by this module.
"""
from .plan_state import transition
from .position_kernel import apply_fill
from .shadow_funding import funding_evidence
from .shadow_portfolio import check_new_risk, plans_for_account
from .simulation_costs import COST_BASIS,fill_price,fee_amount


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
    stop,take=float(intent['stop_loss']['price']),float(intent['take_profit']['price'])
    def blocked(reason):
        return transition(connection,owner,account,plan,'BLOCKED','SHADOW_ENTRY_BLOCKED',
                          {'reason':reason,'last_reconciled_at':at,'margin_budget':0},expected_revision=plan['revision'])
    if at>=payload['expires_at']:
        return blocked('SHADOW_ENTRY_EXPIRED')
    if (price-stop)*sign<=0 or (take-price)*sign<=0:
        return blocked('PROTECTION_INVALID_AFTER_GAP')
    quantity=sign*budget*leverage/price
    try:
        risk=check_new_risk(plans_for_account(connection,account),initial_capital,rules,symbol=plan['symbol'],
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
    hit_take=bar['high']>=take if sign>0 else bar['low']<=take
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
