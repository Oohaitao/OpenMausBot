"""Create an original simulated entry only within a checked account transaction."""
import json
import time
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4

from sqlalchemy import text

from services.evidence_hash import canonical_json, digest
from services.entry_candidate_service import reserve_signal
from services.trading_risk_engine import RiskEngine
from services.trading_risk_policy import runtime_policy
from .plan_state import transition
from .position_kernel import evaluated_policy, exceeds_portion_limit, validate_management_intent
from .shadow_portfolio import check_new_risk, plans_for_account, portfolio
from .shadow_reconciliation import current_risk_proof


def save_thesis(connection,owner,account,symbol,version_id,analysis):
    values=analysis.model_dump()
    previous=connection.execute(text("""
        SELECT id,revision FROM adaptive_trading_theses
        WHERE account_id=:account AND symbol=:symbol AND strategy_version_id=:version
        ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE
    """),{'account':account,'symbol':symbol,'version':version_id}).mappings().one_or_none()
    state='INVALIDATED' if analysis.action=='INVALIDATE' else 'OBSERVING'
    now=datetime.now(timezone.utc).isoformat()
    args={'id':previous['id'] if previous else str(uuid4()),'account':account,'symbol':symbol,
          'version':version_id,'state':state,'revision':previous['revision']+1 if previous else 1,
          'payload':canonical_json(values),'created':now}
    if previous:
        connection.execute(text("""
            UPDATE adaptive_trading_theses SET state=:state,revision=:revision,payload=CAST(:payload AS json)
            WHERE id=:id AND account_id=:account
        """),args)
    else:
        connection.execute(text("""
            INSERT INTO adaptive_trading_theses(id,account_id,symbol,strategy_version_id,state,revision,payload,created_at)
            VALUES (:id,:account,:symbol,:version,:state,:revision,CAST(:payload AS json),:created)
        """),args)
    return {'id':args['id'],'state':state,'revision':args['revision']}


def create_entry(connection,owner,account,scope,envelope,pool,version,thesis,decision,limits,market,decision_id,*,cycle_result=None):
    symbol,source=envelope['symbol'],envelope['execution_exchange']
    intent=decision.intent
    if decision.plan_action!='PROPOSE_ENTRY' or thesis['state']=='INVALIDATED':
        raise ValueError('STRATEGY_ENTRY_BLOCKED')
    if intent is None or (intent.snapshot_id,intent.symbol)!=(envelope['snapshot_id'],symbol):
        raise ValueError('DECISION_SNAPSHOT_SCOPE_MISMATCH')
    definition=version['definition']
    if version['id'] not in pool['ready_ids'] or decision.strategy_version_id!=version['id']:
        raise ValueError('ENTRY_SIGNAL_NOT_READY')
    direction=definition['direction']
    if direction=='observe' or intent.operation!=('buy' if direction=='long' else 'sell') or intent.direction!=direction:
        raise ValueError('STRATEGY_DIRECTION_MISMATCH')
    if intent.entry_plan.type!='market':
        raise ValueError('UNSUPPORTED_LIMIT_ENTRY')
    holding=evaluated_policy(definition)
    if (intent.requested_risk.leverage>min(holding['leverage_cap'],limits.max_leverage)
            or exceeds_portion_limit(intent.requested_risk.target_portion,limits.margin_per_entry,limits.position_portion_tolerance)):
        raise ValueError('STRATEGY_RISK_BUDGET_EXCEEDED')
    validate_management_intent(definition,'OPEN',intent.requested_risk.target_portion,
                               entry_ready=True,relative_tolerance=limits.position_portion_tolerance)
    if version['report']['risk_policy_version']!=digest(limits.model_dump()):
        raise ValueError('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
    rules=runtime_policy(limits,scope['max_leverage'])
    if not current_risk_proof(account,rules,configuration_revision=scope['revision']):
        raise ValueError('RISK_RUNTIME_NOT_READY')
    plans=plans_for_account(connection,account)
    if any(plan['symbol']==symbol and (plan['payload'].get('position') or plan['state'] in
            ('DRAFT','WAITING_ENTRY','ENTRY_PENDING','PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING',
             'EXIT_PENDING','RECONCILIATION_REQUIRED')) for plan in plans):
        raise ValueError('SHADOW_CAPITAL_POSITION_ALREADY_OWNED')
    assets=portfolio(plans,scope['initial_capital'])
    price=market['realtime']['price']
    if price is None or price<=0:
        raise ValueError('MARKET_REFERENCE_UNAVAILABLE')
    risk_state={'execution_exchange':source,'margin_per_entry':limits.margin_per_entry,
        'margin_total':limits.margin_total,'stop_risk':limits.stop_risk,'entry_deviation':limits.entry_deviation,
        'min_stop_distance':limits.stop_min,'min_take_profit_distance':limits.take_profit_min,
        'position_portion_tolerance':limits.position_portion_tolerance}
    result=RiskEngine().validate_and_normalize(intent,SimpleNamespace(snapshot_id=envelope['snapshot_id'],
        symbol=symbol,data=market),assets,limits.max_leverage,risk_state,execution_price=price)
    if cycle_result is not None:
        cycle_result['risk']={'approved':result.approved,'reason':result.reason,'reference_price':price,
                              'observed_at':(market['quote']['trade'] or {}).get('observed_at')}
    if not result.approved:
        raise ValueError(result.reason)
    if intent.take_profit.price is None or intent.stop_loss.price is None:
        raise ValueError('ENTRY_PROTECTION_REQUIRED')
    margin=min(assets['cash'],(assets['total_assets'] if source=='binance' else assets['cash'])
               *result.decision['target_portion_of_balance'])
    if margin<=0:
        raise ValueError('SHADOW_MARGIN_UNAVAILABLE')
    leverage=result.decision['leverage']
    exposure=check_new_risk(plans,scope['initial_capital'],rules,symbol=symbol,
        quantity=margin*leverage/price,price=price,stop=intent.stop_loss.price,leverage=leverage)
    match_id=connection.execute(text("""
        SELECT id FROM adaptive_strategy_match_runs
        WHERE account_id=:account AND symbol=:symbol AND market_source=:source
          AND settings_revision=:revision AND state<>'PENDING'
        ORDER BY bar_closed_at DESC,available_at DESC LIMIT 1
    """),{'account':account,'symbol':symbol,'source':source,'revision':scope['revision']}).scalar_one_or_none()
    if not match_id:
        raise ValueError('STRATEGY_MATCH_EVIDENCE_REQUIRED')
    costs_raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
        {'key':f'adaptive.research.v25.{account}'}).scalar_one_or_none()
    if not costs_raw:
        raise ValueError('SHADOW_COST_CONFIGURATION_REQUIRED')
    costs=json.loads(costs_raw)
    # The plan's signal reservation and original factor snapshot commit with the plan.
    signal=reserve_signal(connection,owner,account,symbol,source,version['id'],pool=pool)
    evidence=connection.execute(text("""
        SELECT payload FROM adaptive_engine_events WHERE event_key=:key AND account_id=:account
    """),{'key':'entry-signal:'+signal,'account':account}).scalar_one()
    now=int(time.time())
    normalized=intent.model_dump()
    normalized['requested_risk']['leverage']=leverage
    normalized['requested_risk']['target_portion']=result.decision['target_portion_of_balance']
    payload={'intent':normalized,'risk':result.model_dump(),'snapshot_id':envelope['snapshot_id'],
        'cycle_id':envelope['cycle_id'],'decision_id':decision_id,'created_at_epoch':now,'market_source':source,
        'factor_snapshot_id':evidence['factor_snapshot_id'],'entry_signal_id':signal,'reservation_price':price,
        'account_risk':exposure,'risk_runtime_policy_hash':digest(rules.model_dump()),
        'risk_policy_version':digest(limits.model_dump()),'margin_budget':margin,'holding_policy':holding,
        'expires_at':now+holding['max_holding_seconds'],'cost_basis':'POSITION_MARGIN',
        'fee_rate':costs.get('research_fee_rate'),'slippage':costs.get('research_slippage'),
        'funding_rate':costs.get('research_funding_rate')}
    plan={'id':str(uuid4()),'account_id':account,'symbol':symbol,'thesis_id':thesis['id'],
        'origin_strategy_version_id':version['id'],'match_run_id':match_id,'state':'DRAFT',
        'revision':1,'execution_mode':'SHADOW','payload':payload}
    connection.execute(text("""
        INSERT INTO adaptive_trading_plans(id,account_id,symbol,thesis_id,origin_strategy_version_id,
            match_run_id,state,revision,execution_mode,payload,created_at)
        VALUES (:id,:account_id,:symbol,:thesis_id,:origin_strategy_version_id,:match_run_id,
            :state,:revision,:execution_mode,CAST(:payload AS json),:created_at)
    """),{**plan,'payload':canonical_json(payload),'created_at':datetime.now(timezone.utc).isoformat()})
    plan=transition(connection,owner,account,plan,'WAITING_ENTRY','PLAN_CREATED',{},expected_revision=1)
    return transition(connection,owner,account,plan,'ENTRY_PENDING','PLAN_ACTION_APPROVED',{},expected_revision=plan['revision'])
