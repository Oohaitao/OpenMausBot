"""Approved, owner-requested equity simulations on the existing plan ledger.

No venue order client. Entry and reconciliation share the account row lock
with risk settings, and every simulated fill has a deterministic identity.
"""
import time
import json
import os
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, UUID, uuid5
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.canonical_market.equity_market import EquityRepository, OPEN_SESSIONS, conversion_at, equity_market_read, provider, COLLECTION_ERRORS
from services.canonical_market.source import require_market_instrument, market_session
from services.evidence_hash import canonical_json, digest
from services.trading_risk_policy import equity_entry_limits, configured_limits
from services.trading_settings import trading_write_engine
from .plan_state import transition
from .position_kernel import decimal, apply_funding, authorize_action
from .shadow_fills import equity_accounting_fill, protection_exit
from .shadow_portfolio import plans_for_account, equity_shadow_assets, equity_marks
from .shadow_reconciliation import _update_payload

MARKET='US_EQUITY'
ACTIVE=('ENTRY_PENDING','POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING')


class EquityShadowIntent(BaseModel):
    model_config=ConfigDict(extra='forbid',allow_inf_nan=False)
    account_id:int=Field(gt=0,le=2147483647)
    request_id:UUID
    strategy_version_id:UUID
    instrument_id:str=Field(min_length=1,max_length=512)
    quantity:float
    leverage:int=Field(ge=1,le=100)
    stop_loss:float=Field(gt=0)
    take_profit:float=Field(gt=0)


def account_lock(connection,owner,account):
    require_owned_account(account,owner,connection=connection,market_type=MARKET)
    row=connection.execute(text("""
        SELECT id,initial_capital,max_leverage,ledger_currency,execution_mode,is_active
        FROM accounts WHERE id=:account AND user_id=:owner AND market_type='US_EQUITY' AND NOT is_deleted
          AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=accounts.id AND m.enabled IS TRUE) FOR UPDATE
    """),dict(account=account,owner=owner)).mappings().one_or_none()
    if row is None or row['execution_mode']!='SHADOW' or row['ledger_currency']!='USD':
        raise ValueError('EQUITY_SHADOW_ACCOUNT_REQUIRED')
    return dict(row)


def approved(connection,owner,account,version,instrument):
    row=connection.execute(text("""
        SELECT v.definition,v.definition_hash,v.evaluation_id,e.report,
               a.evidence->>'review_id' AS review_id,j.request
        FROM adaptive_strategy_versions v
        JOIN adaptive_strategy_validation_runs e ON e.id=v.evaluation_id AND e.owner_id=v.owner_id
          AND e.strategy_version_id=v.id AND e.state='SUPPORTED'
        JOIN adaptive_execution_admissions a ON a.account_id=:account AND a.strategy_version_id=v.id
          AND a.state='SHADOW_PROBATION'
        LEFT JOIN strategy_review_sessions r ON a.evidence->>'evaluation_id' IS NULL
          AND r.id=a.evidence->>'review_id' AND r.owner_id=:owner AND r.account_id=:account
          AND r.strategy_version_id=v.id AND r.state='APPROVED' AND r.decision->>'decision'='PASS_SHADOW'
        JOIN adaptive_strategy_pool_seats s ON s.account_id=a.account_id AND s.strategy_version_id=v.id
          AND s.owner_id=:owner AND s.topic_key=e.report->>'topic_key'
        JOIN adaptive_strategy_research_jobs j ON j.id=e.report->>'research_job_id'
          AND j.owner_id=:owner AND j.account_id=:account AND j.state='COMPLETED'
        WHERE v.id=:version AND v.owner_id=:owner AND v.state='APPROVED' AND v.deleted_at IS NULL
          AND v.definition->>'market_type'='US_EQUITY' AND v.definition->>'account_id'=CAST(:account AS text)
          AND v.definition->>'instrument_id'=:instrument AND j.request->>'instrument_id'=:instrument
          AND COALESCE(a.evidence->>'evaluation_id',r.evaluation_id)=v.evaluation_id
        FOR SHARE OF v
    """),dict(account=account,owner=owner,version=version,instrument=instrument)).mappings().one_or_none()
    if row is None:
        raise ValueError('EQUITY_SHADOW_ADMISSION_REQUIRED')
    benchmark=row['report'].get('benchmark_baseline')
    if benchmark:
        from services.canonical_market.source import equity_baseline

        reference=require_market_instrument(MARKET,benchmark['instrument_id'],connection=connection)
        if equity_baseline(reference,connection=connection)!=benchmark:
            raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
    return dict(row),row['review_id'],row['request']


def market_cost(item,repo,at):
    _,_,fx,fx_at=conversion_at(item,at,at)
    book=repo.latest('market_orderbook_1m',item['instrument_id'],at)
    if (not book or not 0<=at-book['observed_at']<=120 or
            fx is None or fx_at is None or not 0<=at-fx_at<=120):
        raise ValueError('EQUITY_EXECUTION_COST_UNAVAILABLE')
    bid,ask=decimal(book['best_bid_avg']),decimal(book['best_ask_avg'])
    if not 0<bid<=ask:
        raise ValueError('EQUITY_BOOK_UNAVAILABLE')
    return decimal(fx),(ask-bid)/2,book


def strategy_basis_status(definition,baseline,repo,at,reference=None):
    """A price-spread prerequisite belongs to the approved required factors."""
    if not any(r['name']=='BASIS_PCT' and r.get('required',True)
               for r in definition.get('factor_requirements',[])):
        return 'not_required'
    if not baseline:
        raise ValueError('EQUITY_BASELINE_NOT_CONFIGURED')
    basis=repo.latest('market_basis_1m',baseline['instrument_id'],at,reference=reference or baseline['instrument_id'])
    if (not basis or not 0<=at-basis['ts']<=120 or basis['status']!='available'
            or basis.get('reference_kind') not in ('NATIVE_MARK_ORACLE','CROSS_VENUE_MARK')
            or (reference and reference!=basis['reference_instrument_id'])
            or market_session(MARKET,basis['reference_instrument_id'],at,at)['session_status'] not in OPEN_SESSIONS):
        raise ValueError('EQUITY_BASIS_UNAVAILABLE')
    return 'available'


def execution_minute(item,baseline,repo,at,now):
    """Use native closed execution evidence; do not persist a second K-line series."""
    if not baseline or baseline['instrument_id']==item['instrument_id']:
        bars=repo.bars(item['instrument_id'],at,at+60,limit=1,known_at=now)
        return bars[0] if bars else None
    # Only the active plan's one execution minute, not a second collector/backfill.
    from dataclasses import asdict
    try:
        rows=provider(item).equity_candles(item,at,at+60)
        for raw in rows:
            row=raw if isinstance(raw,dict) else asdict(raw)
            if int(row['timestamp'])!=at:
                continue
            values={k:float(row.get(k,row.get(k+'_price'))) for k in ('open','high','low','close')}
            from math import isfinite
            if not all(isfinite(v) and v>0 for v in values.values()):
                return None
            if values['high']<max(values['open'],values['close']) or values['low']>min(values['open'],values['close']):
                return None
            return {'timestamp':at,**values}
    except COLLECTION_ERRORS:
        return None
    return None


def risk_check(connection,account,item,plans,q,price,stop,leverage,fx,fee,now,session,basis):
    mark_fx={}
    marks=equity_marks(connection,plans,now,fx_evidence=mark_fx)
    assets=equity_shadow_assets(plans,account['initial_capital'],marks,as_of=now)
    if assets['equity'] is None or assets['cash'] is None:
        raise ValueError('EQUITY_LEDGER_INCOMPLETE')
    facts=[]
    for position in assets['positions']:
        position_fx=mark_fx[position['instrument_id']]['quote_to_usd']
        facts.append({**position,'reference_price':position['mark_price_usd'],
                      'stop_loss':str(decimal(position['stop_loss'])*decimal(position_fx))})
    margin=abs(q)*price*fx/decimal(leverage)
    if margin+fee>decimal(assets['cash']):
        raise ValueError('EQUITY_FEE_AND_MARGIN_UNAVAILABLE')
    risk=equity_entry_limits(connection,account['id'],item,equity=assets['equity'],
        cash=assets['cash'],margin_used=assets['position_margin_usd'],positions=facts,
        reservations=assets['reservations'],quantity=q,price=price,stop=stop,leverage=leverage,
        quote_to_usd=fx,session_status=session,stale=False,basis_status=basis)
    return {**risk,'budget_equity_usd':assets['equity'],'budget_cash_usd':assets['cash'],
            'budget_as_of':now,'funding_accounting_as_of':assets['funding_accounting_as_of'],
            'pending_reserved_usd':assets['pending_reserved_usd']}


def quantity_valid(item,quantity):
    # Use native size increments, not the stock's share count.
    meta=item['venue_metadata']
    q=abs(decimal(quantity))
    if q<=0:
        raise ValueError('EQUITY_QUANTITY_REQUIRED')
    if item['venue']=='hyperliquid' and meta.get('szDecimals') is not None:
        step=decimal(10)**(-int(meta['szDecimals']))
        if q%step:
            raise ValueError('EQUITY_QUANTITY_PRECISION')
    elif item['venue']=='binance':
        filters=meta.get('filters',[])
        lot=next((f for f in filters if f['filterType']=='MARKET_LOT_SIZE' and decimal(f['stepSize'])>0),None)
        lot=lot or next((f for f in filters if f['filterType']=='LOT_SIZE'),None)
        if not lot or q%decimal(lot['stepSize']) or not decimal(lot['minQty'])<=q<=decimal(lot['maxQty']):
            raise ValueError('EQUITY_QUANTITY_PRECISION')
    else:
        raise ValueError('EQUITY_QUANTITY_RULES_UNAVAILABLE')


def reduction_quantity(item,ledger,fraction):
    from decimal import ROUND_DOWN
    held=abs(decimal(ledger['quantity']))
    part=decimal(fraction)
    if not 0<part<=1 or not held:
        raise ValueError('EQUITY_REDUCTION_FRACTION_INVALID')
    if part==1:
        return held
    meta=item['venue_metadata']
    if item['venue']=='hyperliquid' and meta.get('szDecimals') is not None:
        step=decimal(10)**(-int(meta['szDecimals']))
    elif item['venue']=='binance':
        filters=meta.get('filters',[])
        lot=next((f for f in filters if f['filterType']=='MARKET_LOT_SIZE' and decimal(f['stepSize'])>0),None)
        lot=lot or next((f for f in filters if f['filterType']=='LOT_SIZE'),None)
        if not lot:
            raise ValueError('EQUITY_QUANTITY_RULES_UNAVAILABLE')
        step=decimal(lot['stepSize'])
    else:
        raise ValueError('EQUITY_QUANTITY_RULES_UNAVAILABLE')
    q=(held*part/step).to_integral_value(rounding=ROUND_DOWN)*step
    quantity_valid(item,q)
    if q>=held:
        raise ValueError('EQUITY_PARTIAL_REDUCTION_REQUIRED')
    quantity_valid(item,held-q)
    return q


def queue_reduction(connection,owner,account,plan,item,fraction,now,*,decision=None):
    payload=plan['payload']
    ledger=payload['fill_ledger']
    if plan['state'] not in ('POSITION_OPEN','POSITION_MANAGING') or payload.get('pending_position_action') or payload.get('pending_protection'):
        raise ValueError('EQUITY_POSITION_ACTION_PENDING')
    authorize_action(ledger,'REDUCE',plan['origin_strategy_version_id'],payload['holding_policy'],now)
    if now-ledger['last_action_at']<payload['holding_policy']['min_action_interval_seconds']:
        raise ValueError('EQUITY_POSITION_ACTION_COOLDOWN')
    q=reduction_quantity(item,ledger,fraction)
    if q==abs(decimal(ledger['quantity'])):
        return transition(connection,owner,account,plan,'EXIT_PENDING','PLAN_EXIT_REQUESTED',
            {'exit_requested_at':now,'exit_reason':'SIGNAL_LOSS' if decision else 'OWNER_EXIT',
             'management_decision':decision},expected_revision=plan['revision'])
    pending={'action':'REDUCE','quantity':str(q),'at':now,'id':f"{plan['id']}:reduce:{plan['revision']+1}",
             'decision':decision}
    return transition(connection,owner,account,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_QUEUED',
        {'pending_position_action':pending},expected_revision=plan['revision'])


def protection_values(position,ledger,action,price,reference,fx,minimum):
    """Same tighter-stop and directional target rules as the original Shadow lane."""
    from services.trading_risk_engine import take_profit_check
    sign=1 if decimal(ledger['quantity'])>0 else -1
    price,reference,fx=map(decimal,(price,reference,fx))
    stop,take=map(decimal,(position['stop_loss'],position['take_profit']))
    if min(price,reference,fx)<=0:
        raise ValueError('EQUITY_PROTECTION_PRICE_INVALID')
    if action=='MOVE_STOP':
        if (price-stop)*sign<=0 or (reference-price)*sign<=0:
            raise ValueError('STOP_MUST_REDUCE_RISK')
        stop=price
    elif action=='ADJUST_TAKE_PROFIT':
        if (price-reference)*sign<=0 or not take_profit_check(
                ledger['avg_cost'],price*fx,sign>0,minimum)['approved']:
            raise ValueError('EQUITY_TAKE_PROFIT_INVALID')
        take=price
    else:
        raise ValueError('EQUITY_PROTECTION_ACTION_INVALID')
    if (take-stop)*sign<=0:
        raise ValueError('EQUITY_PROTECTION_DIRECTION')
    return {'stop_loss':float(stop),'take_profit':float(take)}


def queue_protection(connection,owner,account,plan,item,action,price,now):
    p=plan['payload']
    if plan['state'] not in ('POSITION_OPEN','POSITION_MANAGING') or p.get('pending_protection') or p.get('pending_position_action'):
        raise ValueError('EQUITY_POSITION_ACTION_PENDING')
    market=equity_market_read(item['instrument_id'],minutes=1)
    if market['stale'] or market['price'] is None or market['session']['session_status'] not in OPEN_SESSIONS:
        raise ValueError('EQUITY_PROTECTION_MARKET_UNAVAILABLE')
    at=market['as_of']
    _,_,fx,fx_at=conversion_at(item,at,at)
    if fx is None or fx_at is None or not 0<=at-fx_at<=120:
        raise ValueError('EQUITY_PROTECTION_FX_UNAVAILABLE')
    limits=configured_limits(connection,account['id'],item['venue'],account['max_leverage'])
    ledger=p['fill_ledger']
    authorize_action(ledger,action,plan['origin_strategy_version_id'],p['holding_policy'],now)
    values=protection_values(p['position'],ledger,action,price,market['price'],fx,limits.take_profit_min)
    return transition(connection,owner,account['id'],plan,'POSITION_MANAGING','PLAN_PROTECTION_PENDING',
        {'pending_protection':{**values,'action':action,'effective_from':(max(now,at)//60+1)*60}},
        expected_revision=plan['revision'])


def queue_auto_reduction(owner,account,plan_id,revision,version,instrument,fraction,decision):
    with trading_write_engine().begin() as connection:
        row=account_lock(connection,owner,account)
        if row['is_active']!='true' or not auto_enabled(connection,account) or time.time()>=decision['deadline']:
            raise ValueError('EQUITY_AUTO_CYCLE_EXPIRED_OR_DISABLED')
        evidence,review,_=approved(connection,owner,account,version,instrument)
        if (evidence['definition_hash']!=decision['definition_hash'] or review!=decision['review_id']
                or evidence['evaluation_id']!=decision['evaluation_id']):
            raise ValueError('EQUITY_AUTO_APPROVAL_CHANGED')
        rules=evidence['definition']['management_rules']
        if not rules['reduce_on_signal_loss'] or decimal(fraction)!=decimal(rules['reduction_fraction']):
            raise ValueError('EQUITY_REDUCTION_POLICY_CHANGED')
        plan=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE id=:id AND account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW' FOR UPDATE
        """),dict(id=plan_id,account=account)).mappings().one_or_none()
        if (plan is None or plan['revision']!=revision or plan['origin_strategy_version_id']!=version
                or plan['payload']['instrument_id']!=instrument):
            raise ValueError('EQUITY_PLAN_REVISION_CONFLICT')
        item=require_market_instrument(MARKET,instrument,connection=connection)
        baseline=evidence['report']['baseline']
        if decision['signal'].get('baseline')!=baseline or plan['payload'].get('baseline')!=baseline:
            raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
        return response(queue_reduction(connection,owner,account,dict(plan),item,fraction,int(time.time()),decision=decision))


def addition_budget(connection,account,item,plan,plans,q,price,fx,fee,now,session,basis,definition,protection):
    """Check the current position plus a new tranche; never release the existing margin."""
    p=plan['payload'];ledger=p['fill_ledger'];position=p['position']
    held=decimal(ledger['quantity'])
    if q*held<=0:
        raise ValueError('EQUITY_ADD_DIRECTION_MISMATCH')
    leverage=position['leverage']
    if leverage>definition['holding_policy']['leverage_cap']:
        raise ValueError('EQUITY_STRATEGY_LEVERAGE_LIMIT')
    stop,take=map(decimal,(protection['stop_loss'],protection['take_profit']))
    sign=1 if held>0 else -1
    if min(stop,take)<=0 or (stop-decimal(position['stop_loss']))*sign<0:
        raise ValueError('STOP_MUST_REDUCE_RISK')
    if (price-stop)*sign<=0 or (take-price)*sign<=0:
        raise ValueError('EQUITY_ADD_PROTECTION_INVALID')
    if not definition['management_rules']['add_on_new_signal']:
        raise ValueError('EQUITY_ADD_POLICY_DISABLED')
    risk=risk_check(connection,account,item,plans,q,price,stop,leverage,fx,fee,now,session,basis)
    margin=abs(q)*price*fx/leverage
    used=abs(held)*decimal(ledger['avg_cost'])/leverage
    equity=decimal(risk['budget_equity_usd'])
    if margin>equity*decimal(definition['management_rules']['addition_portion']) or used+margin>equity*decimal(p['holding_policy']['max_position_portion']):
        raise ValueError('EQUITY_ADD_POSITION_LIMIT')
    from services.trading_risk_engine import take_profit_check
    limits=configured_limits(connection,account['id'],item['venue'],account['max_leverage'])
    if not take_profit_check(price*fx,take*fx,sign>0,limits.take_profit_min,quantity=abs(q),
           position={'quantity':held,'avg_cost':ledger['avg_cost']})['approved']:
        raise ValueError('EQUITY_ADD_TARGET_DISTANCE')
    return {'quantity':str(q),'reference_price':str(price*fx),'stop_loss':str(stop*fx),
            'margin':str(margin),'fee_reserve_usd':str(fee)},risk


def queue_auto_addition(owner,plan_id,revision,intent,decision):
    aid=intent.account_id;version=str(intent.strategy_version_id);instrument=intent.instrument_id
    with trading_write_engine().begin() as connection:
        account=account_lock(connection,owner,aid)
        if account['is_active']!='true' or not auto_enabled(connection,aid) or time.time()>=decision['deadline']:
            raise ValueError('EQUITY_AUTO_CYCLE_EXPIRED_OR_DISABLED')
        evidence,review,cost=approved(connection,owner,aid,version,instrument)
        if (evidence['definition_hash']!=decision['definition_hash'] or review!=decision['review_id']
                or evidence['evaluation_id']!=decision['evaluation_id']):
            raise ValueError('EQUITY_AUTO_APPROVAL_CHANGED')
        plan=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE id=:id AND account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW' FOR UPDATE
        """),dict(id=plan_id,account=aid)).mappings().one_or_none()
        if (plan is None or plan['revision']!=revision or plan['origin_strategy_version_id']!=version
                or plan['payload']['instrument_id']!=instrument or plan['state'] not in ('POSITION_OPEN','POSITION_MANAGING')):
            raise ValueError('EQUITY_PLAN_REVISION_CONFLICT')
        p=plan['payload'];ledger=p['fill_ledger']
        if p.get('pending_protection') or p.get('pending_position_action') or p.get('origin')!='AUTONOMOUS_SHADOW':
            raise ValueError('EQUITY_POSITION_ACTION_PENDING')
        now=int(time.time());signal=decision['signal'];bar_at=signal['bar_at']
        if not signal['ready'] or bar_at<=max(ledger['last_action_at'],p.get('last_add_signal_bar',0)):
            raise ValueError('EQUITY_ADD_REQUIRES_NEW_SIGNAL_BAR')
        authorize_action(ledger,'ADD',version,p['holding_policy'],now,entry_ready=True)
        item=require_market_instrument(MARKET,instrument,connection=connection)
        market=equity_market_read(instrument,minutes=1)
        if market['stale'] or market['price'] is None:
            raise ValueError('EQUITY_CURRENT_PRICE_UNAVAILABLE')
        baseline=evidence['report']['baseline']
        if market.get('baseline')!=baseline or decision['signal'].get('baseline')!=baseline or p.get('baseline')!=baseline:
            raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
        at=market['as_of']
        if time.time()>=decision['deadline']:
            raise ValueError('EQUITY_AUTO_CYCLE_EXPIRED_OR_DISABLED')
        fx,spread,book=market_cost(item,EquityRepository(),at)
        q=decimal(intent.quantity)
        quantity_valid(item,q)
        if abs(q)>decimal(book['ask_depth_avg'] if q>0 else book['bid_depth_avg']):
            raise ValueError('EQUITY_BOOK_SIZE_UNAVAILABLE')
        sign=1 if q>0 else -1
        ref=decimal(market['price'])
        limits=configured_limits(connection,aid,item['venue'],account['max_leverage'])
        if abs(ref/decimal(decision['reference_price'])-1)>decimal(limits.entry_deviation):
            raise ValueError('EQUITY_AUTO_PRICE_CHANGED')
        px=ref+sign*(spread+ref*decimal(p['slippage']))
        fee=abs(q)*px*fx*decimal(p['fee_rate'])
        protection={'stop_loss':intent.stop_loss,'take_profit':intent.take_profit}
        reservation,risk=addition_budget(connection,account,item,plan,plans_for_account(connection,aid),
            q,px,fx,fee,at,market['session']['session_status'],strategy_basis_status(evidence['definition'],baseline,EquityRepository(),at,cost.get('reference_instrument_id')),evidence['definition'],protection)
        pending={'action':'ADD','quantity':str(abs(q)),'at':now,'expires_at':now+600,
                 'id':f"{plan_id}:add:{revision+1}",'decision':decision,'reservation':reservation,'protection':protection}
        return response(transition(connection,owner,aid,dict(plan),'POSITION_MANAGING','SHADOW_POSITION_ACTION_QUEUED',
            {'pending_position_action':pending,'last_add_signal_bar':bar_at,'addition_risk':risk},expected_revision=revision))


def response(plan):
    return {'id':plan['id'],'state':plan['state'],'revision':plan['revision'],
            'market_type':MARKET,'execution_mode':'SHADOW','orders_authorized':False,
            'instrument_id':plan['payload']['instrument_id'],'orders_submitted':0,
            'next_bar_at':plan['payload'].get('next_bar_at'),
            'reconciliation_blocker':plan['payload'].get('reconciliation_blocker')}


def submit(owner,request,*,cycle=None):
    account_id=request.account_id
    data=request.model_dump(mode='json')
    identity=digest({**data,**({'cycle':cycle} if cycle else {})})
    plan_id=str(uuid5(NAMESPACE_URL,f'omb:equity-shadow:{owner}:{account_id}:{request.request_id}'))
    with trading_write_engine().begin() as connection:
        account=account_lock(connection,owner,account_id)
        existing=connection.execute(text('SELECT * FROM adaptive_trading_plans WHERE id=:id AND account_id=:account'),
                                    dict(id=plan_id,account=account_id)).mappings().one_or_none()
        if existing:
            if existing['payload'].get('request_hash')!=identity:
                raise ValueError('EQUITY_SHADOW_REQUEST_CONFLICT')
            return response(existing)
        if account['is_active']!='true':
            raise ValueError('EQUITY_SHADOW_ACCOUNT_INACTIVE')
        version=str(request.strategy_version_id)
        evidence,review,cost=approved(connection,owner,account_id,version,request.instrument_id)
        if cycle:
            if not auto_enabled(connection,account_id) or time.time()>=cycle['deadline']:
                raise ValueError('EQUITY_AUTO_CYCLE_EXPIRED_OR_DISABLED')
            if (cycle['evaluation_id']!=evidence['evaluation_id'] or cycle['review_id']!=review
                    or cycle['definition_hash']!=evidence['definition_hash']):
                raise ValueError('EQUITY_AUTO_APPROVAL_CHANGED')
        item=require_market_instrument(MARKET,request.instrument_id,connection=connection)
        plans=plans_for_account(connection,account_id)
        if any(p['payload'].get('instrument_id')==request.instrument_id and p['state'] in ACTIVE+('RECONCILIATION_REQUIRED',) for p in plans):
            raise ValueError('EQUITY_POSITION_ALREADY_OWNED')
        now=int(time.time())
        market=equity_market_read(request.instrument_id,minutes=1)
        now=market['as_of']
        baseline=evidence['report']['baseline']
        if not baseline or market.get('baseline')!=baseline or (cycle and cycle['signal'].get('baseline')!=baseline):
            raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
        ticker=market.get('ticker')
        if market['stale'] or not ticker or ticker.get('price') is None:
            raise ValueError('EQUITY_CURRENT_PRICE_UNAVAILABLE')
        q=decimal(request.quantity)
        quantity_valid(item,q)
        sign=1 if q>0 else -1
        definition=evidence['definition']
        if not q or definition['direction']!=('long' if q>0 else 'short'):
            raise ValueError('EQUITY_STRATEGY_DIRECTION_MISMATCH')
        holding=definition['holding_policy']
        if request.leverage>holding['leverage_cap']:
            raise ValueError('EQUITY_STRATEGY_LEVERAGE_LIMIT')
        fx,spread,book=market_cost(item,EquityRepository(),now)
        ref=decimal(ticker['price'])
        if cycle and abs(ref/decimal(cycle['reference_price'])-1)>decimal(configured_limits(
                connection,account_id,item['venue'],account['max_leverage']).entry_deviation):
            raise ValueError('EQUITY_AUTO_PRICE_CHANGED')
        fee_rate,slip=decimal(cost['fee_rate']),decimal(cost['slippage'])
        if not (0<=fee_rate<=decimal('.01') and 0<=slip<=decimal('.01')):
            raise ValueError('EQUITY_COST_POLICY_INVALID')
        if abs(q)>decimal(book['ask_depth_avg'] if q>0 else book['bid_depth_avg']):
            raise ValueError('EQUITY_BOOK_SIZE_UNAVAILABLE')
        price=ref+sign*(spread+ref*slip)
        stop,take=decimal(request.stop_loss),decimal(request.take_profit)
        limits=configured_limits(connection,account_id,item['venue'],account['max_leverage'])
        if price<=0 or (price-stop)*sign/price<decimal(limits.stop_min) or (take-price)*sign/price<decimal(limits.take_profit_min):
            raise ValueError('EQUITY_PROTECTION_DIRECTION')
        # Buy/sell market order notional and a separate entry fee reservation.
        margin=abs(q)*price*fx/decimal(request.leverage)
        fee=abs(q)*price*fx*fee_rate
        risk=risk_check(connection,account,item,plans,q,price,stop,request.leverage,fx,fee,now,
            market['session']['session_status'],strategy_basis_status(definition,baseline,EquityRepository(),now,cost.get('reference_instrument_id')))
        portion=margin/decimal(risk['budget_equity_usd'])
        if portion>decimal(holding['max_position_portion']) or portion>decimal(definition['management_rules']['initial_position_portion']):
            raise ValueError('EQUITY_STRATEGY_POSITION_LIMIT')
        payload={'market_type':MARKET,'instrument_id':item['instrument_id'],'instrument_type':item['instrument_type'],
            'underlying_id':item['underlying_id'],'market_source':item['venue'],'request_hash':identity,'baseline':baseline,
            'origin':'AUTONOMOUS_SHADOW' if cycle else 'OWNER_REQUESTED_SHADOW','review_id':review,'evaluation_id':evidence['evaluation_id'],
            'definition_hash':evidence['definition_hash'],'approval_policy_hash':evidence['bundle_hash'],
            'created_at_epoch':now,'next_bar_at':(now//60+1)*60,'expires_at':now+600,
            'reserved_quantity':str(q),'reservation_price_usd':str(price*fx),'stop_loss_usd':str(stop*fx),
            'margin_budget':str(margin),'fee_reserve_usd':str(fee),'fee_rate':str(fee_rate),'slippage':str(slip),
            'leverage':request.leverage,'stop_loss':float(stop),'take_profit':float(take),
            'holding_policy':holding,'account_risk':risk,'performance_eligible':False,
            **({'decision_evidence':cycle} if cycle else {})}
        plan={'id':plan_id,'account_id':account_id,'symbol':item['venue_symbol'],'origin_strategy_version_id':version,
              'state':'DRAFT','revision':1,'execution_mode':'SHADOW','payload':payload}
        connection.execute(text("""
            INSERT INTO adaptive_trading_plans(id,account_id,symbol,origin_strategy_version_id,
                market_type,instrument_id,approval_review_id,state,revision,execution_mode,payload,created_at)
            VALUES (:id,:account_id,:symbol,:origin_strategy_version_id,'US_EQUITY',:instrument,:review,
                :state,:revision,:execution_mode,CAST(:payload AS json),:created)
        """),{**plan,'instrument':item['instrument_id'],'review':review,'payload':canonical_json(payload),
               'created':datetime.now(timezone.utc).isoformat()})
        plan=transition(connection,owner,account_id,plan,'WAITING_ENTRY','PLAN_CREATED',{},expected_revision=1)
        return response(transition(connection,owner,account_id,plan,'ENTRY_PENDING','PLAN_ACTION_APPROVED',{},expected_revision=plan['revision']))


def settle_observed_funding(item,ledger,repo,through,known_at):
    """Apply official settlement marks only. Individual receipts do not prove coverage."""
    if item['instrument_type']!='PERPETUAL':
        return ledger, 'NOT_APPLICABLE', []
    start=ledger['opened_at']
    rows=list(repo.client.query("""
        SELECT toUnixTimestamp(ts) AS settlement_at,
            toUnixTimestamp64Milli(ts) AS settlement_at_ms,
            settlement_mark_price,funding_rate,rate_type
        FROM equity_market.market_funding_history
        WHERE instrument_id={instrument:String}
          AND ts>fromUnixTimestamp({start:Int64}) AND ts<=fromUnixTimestamp({end:Int64})
          AND received_at<=fromUnixTimestamp({known:Int64})
        ORDER BY ts,rate_type,received_at DESC,version DESC LIMIT 1 BY ts,rate_type
    """,parameters={'instrument':item['instrument_id'],'start':start,'end':through,'known':known_at}).named_results())
    missing=[]
    for row in rows:
        at=row['settlement_at'];mark=row['settlement_mark_price']
        quantity=sum((decimal(f['quantity'])*(1 if f['action'] in ('OPEN','ADD') else -1)
                      for f in ledger['fills'] if f['at']<at),decimal(0))*decimal(ledger['direction'])
        if not quantity:
            continue
        _,_,fx,fx_at=conversion_at(item,at,known_at)
        if (row['settlement_at_ms']!=at*1000 or row.get('rate_type') not in ('Regular','Special') or mark is None or decimal(mark)<=0
                or fx is None or fx_at is None or not 0<=at-fx_at<=120 or decimal(fx)<=0):
            missing.append(at)
            continue
        legacy_id=f"{item['instrument_id']}:{at}"
        if any(r['receipt_id']==legacy_id for r in ledger.get('funding_receipts',[])):
            missing.append(at)
            continue
        amount=quantity*decimal(mark)*decimal(fx)*decimal(row['funding_rate'])
        try:
            ledger=apply_funding(ledger,amount=amount,at=at,
                receipt_id=f"{item['instrument_id']}:{at}:{row.get('rate_type','UNKNOWN')}",
                evidence_source=f"{item['venue']}:official_funding_mark")
        except ValueError:
            missing.append(at)
    # Keep open-position equity unavailable until a separate freshness
    # contract exists. Closed plans can prove the entire held interval.
    return ledger,'UNAVAILABLE',missing


def funding_window_keys(windows,start,through):
    """Union complete half-open windows; reject holes and conflicting overlaps.

    Times are milliseconds. A window is authoritative only for its own
    interval; an event at the closing timestamp must also be covered.
    """
    lo,hi=start*1000,through*1000+1
    intervals=[]
    for row in windows:
        if not row['response_hash']:
            continue
        left,right=row['start_ms'],row['end_ms']
        if left>=right or right<=lo or left>=hi:
            continue
        events=set()
        for key in row['event_keys']:
            stamp,kind=key.split(':',1)
            ms=int(stamp)
            if not left<=ms<right:
                return None
            if lo<ms<hi:
                if ms%1000 or kind not in ('Regular','Special'):
                    return None
                events.add((ms,kind))
        intervals.append((max(lo,left),min(hi,right),events))
    cursor=lo
    for left,right,_ in sorted(intervals,key=lambda r:(r[0],r[1])):
        if left>cursor:
            return None
        cursor=max(cursor,right)
    if cursor<hi:
        return None
    expected=set().union(*(events for _,_,events in intervals))
    # An event missing from another authoritative window covering that
    # instant is a correction/conflict, not evidence of complete accounting.
    for left,right,events in intervals:
        if any(left<=ms<right and (ms,kind) not in events for ms,kind in expected):
            return None
    return expected


def funding_coverage_status(item,ledger,repo,through,known_at,missing):
    """Prove a Binance exposure interval, independent of its remaining quantity."""
    if item['instrument_type']!='PERPETUAL':
        return 'NOT_APPLICABLE'
    if item['venue']!='binance' or missing:
        return 'UNAVAILABLE'
    start=ledger['opened_at']
    if not start<through<=known_at:
        return 'UNAVAILABLE'
    windows=list(repo.client.query("""
        SELECT toUnixTimestamp64Milli(starts_at) AS start_ms,
            toUnixTimestamp64Milli(ends_at) AS end_ms,event_keys,response_hash
        FROM equity_market.market_funding_windows
        WHERE instrument_id={instrument:String}
          AND starts_at<=fromUnixTimestamp({end:Int64})
          AND ends_at>fromUnixTimestamp({start:Int64})
          AND received_at>=ends_at
          AND received_at<=fromUnixTimestamp({known:Int64})
        ORDER BY starts_at,ends_at,received_at DESC,response_hash DESC
        LIMIT 1 BY starts_at,ends_at
    """,parameters={'instrument':item['instrument_id'],'start':start,
        'end':through,'known':known_at}).named_results())
    events=funding_window_keys(windows,start,through)
    if events is None:
        return 'UNAVAILABLE'
    fills=ledger.get('fills')
    if fills is not None:
        events={(ms,kind) for ms,kind in events if sum(
            (decimal(f['quantity'])*(1 if f['action'] in ('OPEN','ADD') else -1)
             for f in fills if f['at']<ms//1000),decimal(0))}
    expected={f"{item['instrument_id']}:{ms//1000}:{kind}" for ms,kind in events}
    receipts=ledger.get('funding_receipts',[])
    relevant=[r for r in receipts if r.get('at',through)<=through]
    actual={r['receipt_id'] for r in relevant}
    if len(actual)!=len(relevant) or actual!=expected:
        return 'UNAVAILABLE'
    return 'COMPLETE'


def closed_funding_status(item,ledger,repo,through,known_at,missing):
    if item['instrument_type']=='PERPETUAL' and decimal(ledger['quantity'])!=0:
        return 'UNAVAILABLE'
    return funding_coverage_status(item,ledger,repo,through,known_at,missing)


def open_funding_evidence(item,ledger,repo,through,known_at,missing):
    # The collector queries half-open minute ranges. Verify to the preceding
    # second, not a settlement at the unobserved right boundary.
    cutoff=through-1
    status=funding_coverage_status(item,ledger,repo,cutoff,known_at,[t for t in missing if t<=cutoff])
    return {'funding_status':'COVERED_THROUGH' if status=='COMPLETE' else status,
            'funding_verified_through':cutoff if status=='COMPLETE' else None,
            'funding_evidence_as_of':known_at}


def wait_for(connection,plan,reason):
    if plan['payload'].get('reconciliation_blocker')==reason:
        return plan
    return _update_payload(connection,plan,{'reconciliation_blocker':reason})


def reconcile_plan(connection,owner,account,plan,repo,now):
    payload=plan['payload'];aid=account['id'];state=plan['state']
    item=require_market_instrument(MARKET,payload['instrument_id'],connection=connection)
    at=payload['next_bar_at']
    if state=='ENTRY_PENDING' and now>=payload['expires_at']:
        return transition(connection,owner,aid,plan,'CANCELLED','PENDING_ENTRY_CANCELLED',
                          {'margin_budget':0,'fee_reserve_usd':0,'reason':'ENTRY_EXPIRED'},expected_revision=plan['revision'])
    pending=payload.get('pending_position_action')
    if pending and pending['action']=='ADD' and (now>=pending['expires_at'] or not auto_enabled(connection,aid)):
        plan=transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
            {'pending_position_action':None,'reconciliation_blocker':'EQUITY_ADD_EXPIRED_OR_DISABLED'},expected_revision=plan['revision'])
        payload=plan['payload']
    if at+60>now:
        return plan
    interval=market_session(MARKET,item['instrument_id'],at,at)
    session=interval['session_status']
    if session is None:
        return wait_for(connection,plan,'EQUITY_SESSION_UNAVAILABLE')
    if session not in OPEN_SESSIONS:
        if interval['ends_at'] is None:
            return wait_for(connection,plan,'EQUITY_SESSION_RESUME_UNCONFIRMED')
        resume=max(at+60,(interval['ends_at']+59)//60*60)
        return _update_payload(connection,plan,{'next_bar_at':min(resume,now//60*60),'reconciliation_blocker':None})
    bar=execution_minute(item,payload.get('baseline'),repo,at,now)
    if not bar:
        return wait_for(connection,plan,'EQUITY_CLOSED_BAR_UNAVAILABLE')
    execution_evidence={'instrument_id':item['instrument_id'],'minute':at,'known_at':now,
        'source':'NATIVE_ON_DEMAND' if payload.get('baseline') and payload['baseline']['instrument_id']!=item['instrument_id'] else 'NATIVE_STORED',
        'ohlc_hash':digest({k:bar[k] for k in ('timestamp','open','high','low','close')})}
    try:
        fx,spread,book=market_cost(item,repo,at)
    except ValueError:
        return wait_for(connection,plan,'EQUITY_EXECUTION_COST_UNAVAILABLE')
    q=decimal(payload['reserved_quantity'] if state=='ENTRY_PENDING' else payload['fill_ledger']['quantity']);sign=1 if q>0 else -1
    leverage=payload['leverage'];version=plan['origin_strategy_version_id']
    common=dict(instrument=item,quantity=abs(q),half_spread=spread,slippage=payload['slippage'],
                fee_rate=payload['fee_rate'],quote_to_usd=fx,direction=sign,leverage=leverage,strategy_version_id=version)
    if state=='ENTRY_PENDING':
        try:
            if account['is_active']!='true' or at>=payload['expires_at'] or (payload.get('origin')=='AUTONOMOUS_SHADOW' and not auto_enabled(connection,aid)):
                raise ValueError('EQUITY_ENTRY_EXPIRED_OR_INACTIVE')
            evidence,review,cost=approved(connection,owner,aid,version,item['instrument_id'])
            if review!=payload['review_id'] or evidence['evaluation_id']!=payload['evaluation_id']:
                raise ValueError('EQUITY_APPROVAL_CHANGED')
            baseline=payload.get('baseline')
            if baseline and evidence['report']['baseline']!=baseline:
                raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
            basis_status=strategy_basis_status(evidence['definition'],baseline,repo,at,cost.get('reference_instrument_id'))
            if abs(q)>decimal(book['ask_depth_avg'] if q>0 else book['bid_depth_avg']):
                raise ValueError('EQUITY_BOOK_SIZE_UNAVAILABLE')
            ledger=equity_accounting_fill(None,action='OPEN',reference_price=bar['open'],at=at,fill_id=plan['id']+':open',**common)
            px=decimal(ledger['avg_cost'])/fx
            if (px-decimal(payload['stop_loss']))*sign<=0 or (decimal(payload['take_profit'])-px)*sign<=0:
                raise ValueError('EQUITY_ENTRY_GAP_PROTECTION')
            limits=configured_limits(connection,aid,item['venue'],account['max_leverage'])
            reservation=decimal(payload['reservation_price_usd'])
            if abs(decimal(ledger['avg_cost'])/reservation-1)>decimal(limits.entry_deviation):
                raise ValueError('EQUITY_ENTRY_DEVIATION')
            plans=[p for p in plans_for_account(connection,aid) if p['id']!=plan['id']]
            risk=risk_check(connection,account,item,plans,q,px,decimal(payload['stop_loss']),leverage,fx,
                            decimal(ledger['fees']),now,session,basis_status)
            portion=abs(q)*px*fx/decimal(leverage)/decimal(risk['budget_equity_usd'])
            if portion>decimal(payload['holding_policy']['max_position_portion']) or portion>decimal(evidence['definition']['management_rules']['initial_position_portion']):
                raise ValueError('EQUITY_STRATEGY_POSITION_LIMIT')
        except (ValueError,HTTPException) as error:
            return transition(connection,owner,aid,plan,'BLOCKED','SHADOW_ENTRY_BLOCKED',
                {'reason':str(error) if isinstance(error,ValueError) else 'EQUITY_APPROVAL_UNAVAILABLE','margin_budget':0,'fee_reserve_usd':0},expected_revision=plan['revision'])
        plan=transition(connection,owner,aid,plan,'POSITION_OPEN','SHADOW_ORDER_SIMULATED',{
            'position':{'quantity':float(q),'leverage':leverage,'stop_loss':payload['stop_loss'],
                        'take_profit':payload['take_profit']},'fill_ledger':ledger,'filled_at':at,'last_execution_evidence':execution_evidence,
            'margin_budget':0,'fee_reserve_usd':0,'fill_account_risk':risk,'fill_model':'NATIVE_ON_DEMAND_CLOSED_MINUTE_OPEN' if payload.get('baseline') and payload['baseline']['instrument_id']!=item['instrument_id'] else 'NEXT_CLOSED_MINUTE_OPEN',
            'funding_status':'NOT_APPLICABLE' if item['instrument_type']=='TOKENIZED_EQUITY' else 'UNAVAILABLE',
            'expires_at':at+payload['holding_policy']['max_holding_seconds']},expected_revision=plan['revision'])
    # Preserve the old stop/target through the activation open. A gap cannot
    # be erased by a protection amendment made after the preceding bar.
    pending_protection=plan['payload'].get('pending_protection')
    result=None
    if pending_protection and at>=pending_protection['effective_from']:
        position=plan['payload']['position']
        if (decimal(bar['open'])-decimal(position['stop_loss']))*sign<=0:
            result=(bar['open'],at,'STOP')
        elif (decimal(position['take_profit'])-decimal(bar['open']))*sign<=0:
            result=(position['take_profit'],at,'TAKE_PROFIT')
        elif plan['state']!='EXIT_PENDING':
            changes={k:pending_protection[k] for k in ('stop_loss','take_profit')}
            plan=transition(connection,owner,aid,plan,'POSITION_MANAGING','PLAN_PROTECTION_UPDATED',
                {'position':{**position,**changes},**changes,'pending_protection':None,
                 'protection_effective_at':at},expected_revision=plan['revision'])
    # A stop and take-profit in the same observed bar uses the shared adverse-first rule.
    result=result or protection_exit(plan,bar)
    through=result[1] if result else at+60
    funded,funding_status,missing=settle_observed_funding(item,plan['payload']['fill_ledger'],repo,through,now)
    funding={'funding_status':funding_status,'funding_missing_observations':missing,
             'funding_checked_through':through}
    if not result:
        funding.update(open_funding_evidence(item,funded,repo,through,now,missing))
    if result:
        price,filled_at,reason=result
        ledger=equity_accounting_fill(funded,action='CLOSE',reference_price=price,
            at=filled_at,fill_id=plan['id']+':close',**common)
        funding['funding_status']=closed_funding_status(item,ledger,repo,filled_at,now,missing)
        funding.update(funding_verified_through=filled_at if funding['funding_status']=='COMPLETE' else None,
                       funding_evidence_as_of=now)
        if plan['state']!='EXIT_PENDING':
            plan=transition(connection,owner,aid,plan,'EXIT_PENDING','PLAN_EXIT_REQUESTED',
                            {'exit_reason':reason},expected_revision=plan['revision'])
        return transition(connection,owner,aid,plan,'CLOSED','SHADOW_ORDER_SIMULATED',{
            'position':None,'fill_ledger':ledger,'closed_at':filled_at,'last_execution_evidence':execution_evidence,'exit_reason':reason,
            'next_bar_at':at+60,'performance_eligible':False,'reconciliation_blocker':None,'pending_position_action':None,'pending_protection':None,**funding},expected_revision=plan['revision'])
    pending=plan['payload'].get('pending_position_action')
    if pending and at>pending['at'] and pending['action']=='ADD':
        try:
            if (not auto_enabled(connection,aid) or account['is_active']!='true'
                    or now>=pending['expires_at'] or now-(at+60)>120):
                raise ValueError('EQUITY_ADD_EXPIRED_OR_DISABLED')
            evidence,review,cost=approved(connection,owner,aid,version,item['instrument_id'])
            decision=pending['decision']
            if (review!=decision['review_id'] or evidence['evaluation_id']!=decision['evaluation_id']
                    or evidence['definition_hash']!=decision['definition_hash']):
                raise ValueError('EQUITY_AUTO_APPROVAL_CHANGED')
            authorize_action(funded,'ADD',version,payload['holding_policy'],at+60,entry_ready=decision['signal']['ready'])
            close_at=at+60
            close_fx,close_spread,close_book=market_cost(item,repo,close_at)
            qty=decimal(pending['quantity'])
            if qty>decimal(close_book['ask_depth_avg'] if sign>0 else close_book['bid_depth_avg']):
                raise ValueError('EQUITY_BOOK_SIZE_UNAVAILABLE')
            baseline=payload.get('baseline')
            if baseline and evidence['report']['baseline']!=baseline:
                raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
            basis_status=strategy_basis_status(evidence['definition'],baseline,repo,close_at,cost.get('reference_instrument_id'))
            filled=equity_accounting_fill(funded,action='ADD',reference_price=bar['close'],at=close_at,
                fill_id=pending['id'],**{**common,'quantity':qty,'quote_to_usd':close_fx,'half_spread':close_spread})
            fill=filled['fills'][-1];px=decimal(fill['price'])/close_fx
            limits=configured_limits(connection,aid,item['venue'],account['max_leverage'])
            if abs(decimal(fill['price'])/decimal(pending['reservation']['reference_price'])-1)>decimal(limits.entry_deviation):
                raise ValueError('EQUITY_ENTRY_DEVIATION')
            current={**plan,'payload':{**plan['payload'],**funding,'fill_ledger':funded,'pending_position_action':None,'next_bar_at':close_at}}
            plans=[current if x['id']==plan['id'] else x for x in plans_for_account(connection,aid)]
            if not any(x['id']==plan['id'] for x in plans):
                plans.append(current)
            reservation,risk=addition_budget(connection,account,item,current,plans,qty*sign,px,close_fx,
                decimal(fill['fee']),now,market_session(MARKET,item['instrument_id'],close_at,close_at)['session_status'],
                basis_status,evidence['definition'],pending['protection'])
            position={**plan['payload']['position'],**pending['protection'],'quantity':float(decimal(filled['quantity']))}
        except (ValueError,HTTPException) as error:
            return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
                {'pending_position_action':None,'next_bar_at':at+60,'fill_ledger':funded,
                 'reconciliation_blocker':str(error) if isinstance(error,ValueError) else 'EQUITY_APPROVAL_UNAVAILABLE',**funding},
                expected_revision=plan['revision'])
        return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_ORDER_SIMULATED',
            {'position':position,**pending['protection'],'protection_effective_at':close_at,
             'fill_ledger':filled,'pending_position_action':None,'addition_risk':risk,'last_execution_evidence':execution_evidence,
             'next_bar_at':at+60,'reconciliation_blocker':None,**funding},expected_revision=plan['revision'])
    if pending and at>pending['at']:
        if pending.get('decision') and not auto_enabled(connection,aid):
            return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
                {'pending_position_action':None,'next_bar_at':at+60,'fill_ledger':funded,
                 'reconciliation_blocker':'EQUITY_AUTO_DISABLED',**funding},expected_revision=plan['revision'])
        qty=decimal(pending['quantity'])
        # Adverse-first protective exits above supersede a pending reduction.
        # Only actual native liquidity may support a simulated partial fill.
        if qty>decimal(book['bid_depth_avg'] if sign>0 else book['ask_depth_avg']):
            return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
                {'pending_position_action':None,'next_bar_at':at+60,'fill_ledger':funded,
                 'reconciliation_blocker':'EQUITY_REDUCTION_DEPTH_UNAVAILABLE',**funding},expected_revision=plan['revision'])
        authorize_action(funded,'REDUCE',version,payload['holding_policy'],at)
        if not 0<qty<abs(decimal(funded['quantity'])):
            raise ValueError('EQUITY_REDUCTION_QUANTITY_CHANGED')
        try:
            close_fx,close_spread,close_book=market_cost(item,repo,at+60)
        except ValueError:
            return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
                {'pending_position_action':None,'next_bar_at':at+60,'fill_ledger':funded,
                 'reconciliation_blocker':'EQUITY_REDUCTION_COST_UNAVAILABLE',**funding},expected_revision=plan['revision'])
        if qty>decimal(close_book['bid_depth_avg'] if sign>0 else close_book['ask_depth_avg']):
            return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_POSITION_ACTION_BLOCKED',
                {'pending_position_action':None,'next_bar_at':at+60,'fill_ledger':funded,
                 'reconciliation_blocker':'EQUITY_REDUCTION_DEPTH_UNAVAILABLE',**funding},expected_revision=plan['revision'])
        reduced=equity_accounting_fill(funded,action='REDUCE',reference_price=bar['close'],
            at=at+60,fill_id=pending['id'],**{**common,'quantity':qty,'quote_to_usd':close_fx,'half_spread':close_spread})
        position={**plan['payload']['position'],'quantity':float(decimal(reduced['quantity']))}
        return transition(connection,owner,aid,plan,'POSITION_MANAGING','SHADOW_ORDER_SIMULATED',
            {'position':position,'fill_ledger':reduced,'pending_position_action':None,'last_execution_evidence':execution_evidence,
             'next_bar_at':at+60,'reconciliation_blocker':None,**funding},expected_revision=plan['revision'])
    return _update_payload(connection,plan,{'next_bar_at':at+60,'fill_ledger':funded,'reconciliation_blocker':None,**funding})


def refresh_open_funding(connection,plan,repo,now):
    p=plan['payload'];ledger=p.get('fill_ledger')
    if p.get('instrument_type')!='PERPETUAL' or not p.get('position') or not ledger:
        return plan
    through=min(p['next_bar_at'],now)
    if through<=ledger['opened_at'] or (p.get('funding_checked_through')==through and p.get('funding_evidence_as_of')==now):
        return plan
    item=require_market_instrument(MARKET,p['instrument_id'],connection=connection)
    funded,_,missing=settle_observed_funding(item,ledger,repo,through,now)
    proof=open_funding_evidence(item,funded,repo,through,now,missing)
    changes={'fill_ledger':funded,'funding_missing_observations':missing,
             'funding_checked_through':through,**proof}
    if any(p.get(k)!=v for k,v in changes.items()):
        return _update_payload(connection,plan,changes)
    return plan


def reconcile(owner,account_id):
    with trading_write_engine().begin() as connection:
        account=account_lock(connection,owner,account_id)
        plans=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW' AND state=ANY(:states)
            ORDER BY created_at,id FOR UPDATE
        """),dict(account=account_id,states=list(ACTIVE))).mappings().all()
        now=int(time.time());repo=EquityRepository()
        # Revisit previously complete settlements too: the exchange can
        # correct history. Rotate by last audit, without a new service/table.
        closed=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW' AND state='CLOSED'
              AND payload->>'instrument_type'='PERPETUAL'
              AND COALESCE((payload->>'funding_audit_at')::bigint,0)<=:now -
                  CASE WHEN payload->>'funding_status'='COMPLETE' THEN 3600 ELSE 60 END
            ORDER BY COALESCE((payload->>'funding_audit_at')::bigint,0),created_at,id
            LIMIT 100 FOR UPDATE
        """),dict(account=account_id,now=now)).mappings().all()
        for saved in closed:
            payload=saved['payload']
            item=require_market_instrument(MARKET,payload['instrument_id'],connection=connection)
            funded,status,missing=settle_observed_funding(item,payload['fill_ledger'],repo,payload['closed_at'],now)
            status=closed_funding_status(item,funded,repo,payload['closed_at'],now,missing)
            changed=(funded!=payload['fill_ledger'] or missing!=payload.get('funding_missing_observations')
                    or status!=payload.get('funding_status'))
            changes={'funding_audit_at':now}
            if changed:
                changes.update(fill_ledger=funded,funding_status=status,funding_missing_observations=missing,
                    funding_verified_through=payload['closed_at'] if status=='COMPLETE' else None,
                    funding_evidence_as_of=now)
            _update_payload(connection,dict(saved),changes)
        results=[]
        for saved in plans:
            result=dict(saved)
            for _ in range(60):
                previous=result['payload']['next_bar_at']
                result=reconcile_plan(connection,owner,account,result,repo,now)
                if result['state'] not in ACTIVE or result['payload']['next_bar_at']<=previous:
                    break
            if result['state'] in ACTIVE:
                result=refresh_open_funding(connection,result,repo,now)
            results.append(response(result))
        return {'market_type':MARKET,'account_id':account_id,'plans':results,'orders_submitted':0}


class EquityShadowAction(BaseModel):
    model_config=ConfigDict(extra='forbid',allow_inf_nan=False)
    account_id:int=Field(gt=0,le=2147483647)
    id:UUID
    expected_revision:int=Field(ge=1)
    action:Literal['CANCEL','EXIT','REDUCE','MOVE_STOP','ADJUST_TAKE_PROFIT']
    fraction:float|None=Field(default=None,gt=0,le=1)
    price:float|None=Field(default=None,gt=0)


def action(owner,request):
    with trading_write_engine().begin() as connection:
        account=account_lock(connection,owner,request.account_id)
        plan=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE id=:id AND account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW' FOR UPDATE
        """),dict(id=str(request.id),account=request.account_id)).mappings().one_or_none()
        if plan is None or plan['revision']!=request.expected_revision:
            raise ValueError('EQUITY_PLAN_REVISION_CONFLICT')
        if request.action in ('MOVE_STOP','ADJUST_TAKE_PROFIT'):
            if request.price is None or request.fraction is not None:
                raise ValueError('EQUITY_PROTECTION_PRICE_REQUIRED')
            item=require_market_instrument(MARKET,plan['payload']['instrument_id'],connection=connection)
            return response(queue_protection(connection,owner,account,dict(plan),item,request.action,request.price,int(time.time())))
        if request.price is not None:
            raise ValueError('EQUITY_UNEXPECTED_PROTECTION_PRICE')
        if request.action=='REDUCE':
            if request.fraction is None:
                raise ValueError('EQUITY_REDUCTION_FRACTION_REQUIRED')
            item=require_market_instrument(MARKET,plan['payload']['instrument_id'],connection=connection)
            return response(queue_reduction(connection,owner,request.account_id,dict(plan),item,request.fraction,int(time.time())))
        if request.fraction is not None:
            raise ValueError('EQUITY_UNEXPECTED_REDUCTION_FRACTION')
        if request.action=='CANCEL' and plan['state']=='ENTRY_PENDING':
            state,event,changes='CANCELLED','PENDING_ENTRY_CANCELLED',{'margin_budget':0,'fee_reserve_usd':0}
        elif request.action=='EXIT' and plan['state'] in ('POSITION_OPEN','POSITION_MANAGING'):
            state,event,changes='EXIT_PENDING','PLAN_EXIT_REQUESTED',{'exit_requested_at':int(time.time()),'exit_reason':'OWNER_EXIT','pending_position_action':None,'pending_protection':None}
        else:
            raise ValueError('EQUITY_PLAN_ACTION_UNAVAILABLE')
        return response(transition(connection,owner,request.account_id,dict(plan),state,event,changes,
                                   expected_revision=request.expected_revision))


def auto_enabled(connection,account):
    if any(os.getenv(key,'false').lower()!='true' for key in ('QUANT_EQUITY_SHADOW_AUTO_ENABLED','QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED')):
        return False
    raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                           {'key':f'equity.shadow.{account}'}).scalar_one_or_none()
    return bool(raw and json.loads(raw).get('auto_decision') is True)


def set_auto(owner,account,enabled):
    with trading_write_engine().begin() as connection:
        account_lock(connection,owner,account)
        key=f'equity.shadow.{account}'
        raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key FOR UPDATE'),
                               {'key':key}).scalar_one_or_none()
        if raw is None:
            raise ValueError('EQUITY_ACCOUNT_CONFIGURATION_REQUIRED')
        values=json.loads(raw)
        values['auto_decision']=enabled
        connection.execute(text('UPDATE system_configs SET value=:value,updated_at=CURRENT_TIMESTAMP WHERE key=:key'),
                           {'key':key,'value':canonical_json(values)})
    return {'market_type':MARKET,'account_id':account,'auto_decision':enabled,
            'worker_enabled':all(os.getenv(key,'false').lower()=='true' for key in ('QUANT_EQUITY_SHADOW_AUTO_ENABLED','QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED')),
            'orders_authorized':False}
