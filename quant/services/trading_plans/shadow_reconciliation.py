"""Continuous closed-minute reconciliation of existing simulated positions.

This module has no exchange client. The caller holds the account lease and
transaction. New risk must use the account's existing current risk proof.
"""
import time

from sqlalchemy import text
from uuid import uuid4

from services.canonical_market.repository import MarketDataRepository
from services.evidence_hash import canonical_json
from services.entry_candidate_service import build_entry_pool,reserve_signal
from services.strategy_backtester import verify_minutes
from services.trading_risk_policy import configured_limits,runtime_policy
from .plan_state import transition
from .shadow_fills import entry_fill,protection_exit,close_fill,check_fill_limits
from .shadow_funding import funding_evidence
from .position_kernel import apply_fill,decimal,authorize_action,validate_management_intent,exceeds_portion_limit,policy_identity
from .shadow_portfolio import plans_for_account,portfolio,check_new_risk
from .simulation_costs import fee_amount,fill_price

OPEN_STATES=('ENTRY_PENDING','PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING')


from .shadow_risk_evidence import ready as current_risk_proof


def _update_payload(connection,plan,changes):
    payload={**plan['payload'],**changes}
    changed=connection.execute(text("""
        UPDATE adaptive_trading_plans SET payload=CAST(:payload AS json)
        WHERE id=:id AND account_id=:account AND revision=:revision AND execution_mode='SHADOW'
    """),{'id':plan['id'],'account':plan['account_id'],'revision':plan['revision'],
          'payload':canonical_json(payload)}).rowcount
    if changed!=1:
        raise ValueError('plan_revision_conflict')
    return {**plan,'payload':payload}


def apply_pending_action(connection,owner,account,plan,bar,rules,initial_capital,*,configuration_revision):
    action=plan['payload'].get('pending_position_action')
    at=int(bar['timestamp'])
    if not action or at<=action['at']:
        return plan
    kind=action['action']
    if kind not in ('ADD','REDUCE'):
        raise ValueError('SHADOW_POSITION_ACTION_UNSUPPORTED')
    payload=plan['payload']
    position=payload['position']
    ledger=payload.get('fill_ledger')
    if not ledger:
        raise ValueError('POSITION_LEDGER_MIGRATION_REQUIRED')
    source=plan['origin_strategy_version_id']
    definition=connection.execute(text("""
        SELECT definition FROM adaptive_strategy_versions WHERE id=:id AND owner_id=:owner
    """),{'id':source,'owner':owner}).scalar_one()
    if policy_identity(definition,action['policy'])!=policy_identity(definition):
        raise ValueError('HOLDING_POLICY_CHANGED')
    authorize_action(ledger,kind,source,action['policy'],at,entry_ready=kind=='ADD')
    intent=action['intent']
    portion=float(intent['requested_risk']['target_portion'])
    if not 0<portion<=1:
        raise ValueError('SHADOW_POSITION_PORTION_INVALID')
    validate_management_intent(definition,kind,portion,entry_ready=kind=='ADD')
    sign=1 if position['quantity']>0 else -1
    leverage=position['leverage']
    price=float(fill_price(bar['open'],sign,payload.get('slippage') or 0,leverage,opening=kind=='ADD'))
    stop,take=position['stop_loss'],position['take_profit']
    if kind=='ADD':
        if not current_risk_proof(account,rules,configuration_revision=configuration_revision):
            raise ValueError('RISK_RUNTIME_NOT_READY')
        if (price-stop)*sign<=0 or (take is not None and (take-price)*sign<=0):
            raise ValueError('SHADOW_EXISTING_PROTECTION_TRIGGERED')
        pool=build_entry_pool(connection,owner,account,plan['symbol'],payload['market_source'],observed_at=at)
        if source not in pool['ready_ids']:
            raise ValueError('SHADOW_ADD_SIGNAL_NO_LONGER_READY')
        plans=plans_for_account(connection,account)
        assets=portfolio(plans,initial_capital)
        if assets['total_assets']<=0:
            raise ValueError('ACCOUNT_EQUITY_UNAVAILABLE')
        quantity=assets['total_assets']*portion*leverage/price
        total_margin=(abs(position['quantity'])+quantity)*price/leverage
        if (quantity*price/leverage>assets['cash']
                or exceeds_portion_limit(total_margin/assets['total_assets'],action['policy']['max_position_portion'])):
            raise ValueError('SHADOW_ADD_TOTAL_RISK_EXCEEDED')
        new_stop=intent['stop_loss']['price']
        new_take=intent['take_profit']['price']
        if new_take is None:
            new_take=take
        if (new_stop is None or min(price,new_stop)<=0 or (price-new_stop)*sign<=0
                or new_take is not None and (new_take<=0 or (new_take-price)*sign<=0)):
            raise ValueError('SHADOW_ADD_PROTECTION_INVALID')
        if (new_stop-stop)*sign<0:
            raise ValueError('SHADOW_ADD_WIDENS_STOP')
        stop,take=new_stop,new_take
        equity=decimal(assets['total_assets'])
        check_fill_limits(connection,account,payload,margin=equity*decimal(portion),equity=equity,
                          price=price,stop=stop,take=take,sign=sign,leverage=leverage)
        check_new_risk(plans,initial_capital,rules,symbol=plan['symbol'],quantity=quantity,
                       price=price,stop=stop,leverage=leverage)
        reserve_signal(connection,owner,account,plan['symbol'],payload['market_source'],source,pool=pool)
    else:
        quantity=abs(position['quantity'])*portion
    funding=funding_evidence(connection,plan,at)
    ledger=apply_fill({**ledger,'funding_paid':str(funding['funding_paid'])},action=kind,
        quantity=quantity,price=price,fee=fee_amount(quantity,price,payload.get('fee_rate') or 0,leverage),
        at=at,fill_id=action['id'],source_id=source,reference_price=bar['open'])
    size=float(ledger['quantity'])
    updated={**position,'quantity':size,'entry_price':float(ledger['avg_cost']),
             'avg_cost':float(ledger['avg_cost']),'stop_loss':stop,'take_profit':take}
    changes={**funding,'fill_ledger':ledger,'position':updated if size else None,
        'pending_position_action':None,'realized_pnl':float(ledger['realized_net_pnl']),
        'additions':ledger.get('additions',0),'last_action_at':at,'last_reconciled_at':at}
    if not size:
        plan=transition(connection,owner,account,plan,'EXIT_PENDING','SHADOW_REDUCTION_CLOSED',{},
                        expected_revision=plan['revision'])
        changes.update(closed_at=at,fees=float(ledger['fees']),margin_budget=0,
            performance_eligible=bool(payload.get('fee_rate') is not None and payload.get('slippage') is not None
                                      and funding['funding_status']=='COMPLETE'))
    return transition(connection,owner,account,plan,'POSITION_MANAGING' if size else 'CLOSED',
        'SHADOW_POSITION_ACTION_FILLED',changes,expected_revision=plan['revision'])


def reject_pending_action(connection,owner,account,plan,at,reason):
    action=plan['payload']['pending_position_action']
    event={'action_id':action['id'],'action':action['action'],'reason':reason,'at':at}
    result=_update_payload(connection,plan,{'pending_position_action':None,'last_action_rejection':event})
    connection.execute(text("""
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
            event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,'SHADOW_POSITION_ACTION_REJECTED','plan',:plan,:key,:at,:now,CAST(:payload AS json))
        ON CONFLICT(event_key) DO NOTHING
    """),{'id':str(uuid4()),'owner':owner,'account':account,'symbol':plan['symbol'],'plan':plan['id'],
           'key':f"shadow-action-rejected:{plan['id']}:{action['id']}",'at':at,'now':int(time.time()),
           'payload':canonical_json(event)})
    return result

def reconcile_plan(connection,owner,account,plan,bars,rules,initial_capital,*,observed_at,configuration_revision,allow_new_risk=False):
    if not bars:
        return plan
    verify_minutes(bars)
    current=int(observed_at)//60*60
    for bar in bars:
        at=int(bar['timestamp'])
        if at+60>current:
            raise ValueError('SHADOW_BAR_NOT_CLOSED')
        payload=plan['payload']
        cursor=payload.get('last_reconciled_at')
        if cursor is None:
            cursor=payload['created_at_epoch']//60*60
        if at<=cursor:
            continue
        if at!=cursor+60:
            raise ValueError('SHADOW_RECONCILIATION_HISTORY_GAP')
        if plan['state']=='ENTRY_PENDING':
            if at>=payload['expires_at']:
                return transition(connection,owner,account,plan,'BLOCKED','SHADOW_ENTRY_BLOCKED',
                    {'reason':'SHADOW_ENTRY_EXPIRED','margin_budget':0,'last_reconciled_at':at},
                    expected_revision=plan['revision'])
            if not allow_new_risk or not current_risk_proof(account,rules,configuration_revision=configuration_revision):
                return transition(connection,owner,account,plan,'BLOCKED','SHADOW_ENTRY_BLOCKED',
                    {'reason':'SHADOW_ENTRY_RISK_NOT_READY','margin_budget':0,'last_reconciled_at':at},
                    expected_revision=plan['revision'])
            plan=entry_fill(connection,owner,account,plan,bar,rules,initial_capital)
            if plan['state']=='BLOCKED':
                return plan
        pending=plan['payload'].get('pending_protection')
        if pending and at>=pending['effective_from']:
            position=plan['payload']['position']
            # The preceding closed bars have already used the old protection.
            # A gap through the old stop/target at the activation open is not erased.
            sign=1 if position['quantity']>0 else -1
            if (bar['open']-position['stop_loss'])*sign<=0:
                return close_fill(connection,owner,account,plan,bar['open'],at,'STOP')
            if position['take_profit'] is not None and (position['take_profit']-bar['open'])*sign<=0:
                return close_fill(connection,owner,account,plan,position['take_profit'],at,'TAKE_PROFIT')
            plan=transition(connection,owner,account,plan,'POSITION_MANAGING','PLAN_PROTECTION_UPDATED',
                {'position':{**position,'stop_loss':pending['stop_loss'],'take_profit':pending['take_profit']},
                 'pending_protection':None,'protection_effective_at':at},expected_revision=plan['revision'])
        action=plan['payload'].get('pending_position_action')
        if action and at>action['at'] and plan['state'] in ('PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING'):
            position=plan['payload']['position']
            sign=1 if position['quantity']>0 else -1
            if (bar['open']-position['stop_loss'])*sign<=0:
                return close_fill(connection,owner,account,plan,bar['open'],at,'STOP')
            if position['take_profit'] is not None and (position['take_profit']-bar['open'])*sign<=0:
                return close_fill(connection,owner,account,plan,position['take_profit'],at,'TAKE_PROFIT')
            try:
                with connection.begin_nested():
                    if action['action']=='ADD' and not allow_new_risk:
                        raise ValueError('SHADOW_NEW_RISK_DISABLED')
                    plan=apply_pending_action(connection,owner,account,plan,bar,rules,initial_capital,configuration_revision=configuration_revision)
            except ValueError as error:
                if str(error)=='plan_revision_conflict':
                    raise
                plan=reject_pending_action(connection,owner,account,plan,at,str(error))
        if plan['state']=='CLOSED':
            return plan
        if not plan['payload'].get('position'):
            raise ValueError('SHADOW_OWNED_POSITION_UNAVAILABLE')
        exit=protection_exit(plan,bar)
        if exit:
            return close_fill(connection,owner,account,plan,*exit)
        plan=_update_payload(connection,plan,{'last_reconciled_at':at})
    return plan


def reconcile_account(connection,owner,account,*,observed_at=None,allow_new_risk=False):
    now=int(time.time()) if observed_at is None else int(observed_at)
    current=now//60*60
    scope={'owner':owner,'account':account}
    row=connection.execute(text("""
        SELECT a.initial_capital,a.max_leverage,s.values,s.revision
        FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner AND a.market_type='CRYPTO' AND a.engine_type='FACTOR_DRIVEN'
          AND a.execution_mode='SHADOW' AND a.is_deleted IS FALSE
          AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=a.id AND m.enabled IS TRUE)
        FOR UPDATE OF a
    """),scope).mappings().one_or_none()
    if not row:
        raise ValueError('SHADOW_ACCOUNT_REQUIRED')
    limits=configured_limits(connection,account,row['values']['market_source'],row['max_leverage'])
    rules=runtime_policy(limits,row['max_leverage'])
    plans=connection.execute(text("""
        SELECT * FROM adaptive_trading_plans WHERE account_id=:account AND execution_mode='SHADOW'
          AND state=ANY(:states) ORDER BY created_at,id FOR UPDATE
    """),{**scope,'states':list(OPEN_STATES)}).mappings().all()
    processed=0
    caught_up=True
    for saved in plans:
        plan=dict(saved)
        payload=plan['payload']
        begin=payload.get('last_reconciled_at')
        if begin is None:
            begin=payload['created_at_epoch']//60*60
        if begin+60>=current:
            continue
        repository=MarketDataRepository(source=payload['market_source'])
        bars=repository.read_1m(plan['symbol'],begin+60,min(current,begin+86400+60))
        if not bars or int(bars[0]['timestamp'])!=begin+60:
            caught_up=False
            continue
        try:
            with connection.begin_nested():
                result=reconcile_plan(connection,owner,account,plan,bars,rules,row['initial_capital'],
                    observed_at=now,configuration_revision=row['revision'],allow_new_risk=allow_new_risk and caught_up)
        except ValueError as error:
            if str(error) not in ('SHADOW_RECONCILIATION_HISTORY_GAP','INCOMPLETE_MINUTE_HISTORY','INVALID_OHLC','SHADOW_BAR_NOT_CLOSED'):
                raise
            caught_up=False
            continue
        if result['state'] in ('ENTRY_PENDING','PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING') and result['payload'].get('last_reconciled_at',0)<current-60:
            caught_up=False
        processed+=int(result['payload']!=payload or result['state']!=plan['state'])
    return {'account_id':account,'plans':len(plans),'processed':processed,'observed_at':now,
            'scope':'EXISTING_SHADOW_PLANS','caught_up':caught_up,'orders_submitted':0}
