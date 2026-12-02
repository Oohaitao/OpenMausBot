"""Account-scoped simulated capital and reservations; no exchange writer."""
from sqlalchemy import text

from .portfolio_risk import check_limits


def plans_for_account(connection,account_id):
    return [dict(row) for row in connection.execute(text("""
        SELECT id,account_id,symbol,state,execution_mode,revision,payload,origin_strategy_version_id
        FROM adaptive_trading_plans WHERE account_id=:account AND execution_mode='SHADOW'
    """),{'account':account_id}).mappings()]


def portfolio(plans,initial_capital):
    realized=sum(float(plan['payload'].get('realized_pnl',0)) for plan in plans)
    positions={}
    margin=0.
    for plan in plans:
        payload=plan['payload']
        position=payload.get('position')
        if position:
            if plan['symbol'] in positions:
                raise ValueError('SHADOW_DUPLICATE_POSITION')
            positions[plan['symbol']]=position
            margin+=abs(position['quantity'])*position['entry_price']/position['leverage']
        elif plan['state']=='ENTRY_PENDING':
            margin+=float(payload['margin_budget'])
    equity=max(0.,float(initial_capital)+realized)
    return {'total_assets':equity,'cash':max(0.,equity-margin),'frozen_cash':margin,'positions':positions}


def check_new_risk(plans,initial_capital,rules,*,symbol,quantity,price,stop,leverage,exclude_plan_id=None):
    assets=portfolio(plans,initial_capital)
    if not 1<=leverage<=rules.leverage_cap:
        raise ValueError('ACCOUNT_LEVERAGE_LIMIT')
    positions,reservations,margin=[],[],0.
    for plan in plans:
        payload=plan['payload']
        position=payload.get('position')
        if position:
            used=abs(position['quantity'])*position['entry_price']/position['leverage']
            positions.append({'symbol':plan['symbol'],'quantity':position['quantity'],
              'reference_price':price if plan['symbol']==symbol else position['entry_price'],
              'stop_loss':position['stop_loss'],'margin':used})
            margin+=used
        elif plan['state']=='ENTRY_PENDING' and plan['id']!=exclude_plan_id:
            intent=payload['intent']
            reserved=payload['margin_budget']
            reference=float(payload.get('reservation_price') or 0)
            if reference<=0:
                raise ValueError('SHADOW_RESERVATION_PRICE_UNCONFIRMED')
            reservations.append({'symbol':plan['symbol'],'quantity':reserved*intent['requested_risk']['leverage']/reference,
                'reference_price':reference,'stop_loss':intent['stop_loss']['price'],'margin':reserved})
    return check_limits(rules,equity=assets['total_assets'],margin_used=margin,
        positions=positions,reservations=reservations,
        proposed={'symbol':symbol,'quantity':quantity,'reference_price':price,'stop_loss':stop,'margin':abs(quantity)*price/leverage})
