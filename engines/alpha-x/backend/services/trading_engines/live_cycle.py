"""Original professional analysis/decision consumption for LIVE accounts.

No independent model platform. Reuse the native factual context, professional
task receipts, original execution contract and internal durable executor.
"""
import os
import time
from types import SimpleNamespace
from decimal import Decimal
from uuid import NAMESPACE_URL,uuid5

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.realtime_cache import market_redis
from services.evidence_hash import digest
from services.entry_candidate_service import build_entry_pool,validate_selection,persist_pool_evidence,pool_diagnostics
from services.strategy_schema import MatchSettings,TIMEFRAMES
from services.trading_engines.live_execution_gate import dispatch_enabled
from services.trading_engines.live_executor import execute_intent
from services.trading_engines.live_protection_management import request_protection_change
from services.trading_engines.live_mandate import scope,verify
from services.trading_engines.live_journal import UNRESOLVED, capital_execution_fingerprint
from services.trading_engines.live_risk_observation import frozen_context,_balance
from services.trading_plans.decision_contract import PlanDecision
from services.trading_plans.recorded_agent import analyze_pool, recorded_agent, CycleAgentFailure
from services.trading_plans.cycle_evidence import classify_cycle, decision_capital, window_already_recorded
from services.trading_plans.role_memory import market_fingerprint, memory_usage, recall_role_memory
from services.trading_plans.account_market_profile import project_market
from services.trading_plans.shadow_cycle import _market,_quality,_event,_version,execution_context,market_check
from services.trading_plans.cycle_guard import runtime_identity
from services.trading_risk_engine import RiskEngine
from services.trading_risk_policy import configured_limits
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_positions
from services.live_market import live_market


def _identity(connection,owner,account,symbol):
    context=frozen_context(connection,owner,account)
    settings=MatchSettings.model_validate(context['settings']['values'])
    binding=context['binding']
    if (context['settings']['execution_mode']!='LIVE' or not settings.auto_match
            or symbol not in settings.symbols):
        raise ValueError('LIVE_CYCLE_SCOPE_CHANGED')
    row=connection.execute(text("""
        SELECT a.initial_capital,a.max_leverage FROM accounts a
        WHERE a.id=:account AND a.user_id=:owner AND a.is_active='true' AND NOT a.is_deleted
    """),{'owner':owner,'account':account}).mappings().one_or_none()
    if not row:
        raise ValueError('LIVE_ACCOUNT_UNAVAILABLE')
    identity=digest({'binding':binding,'revision':str(context['settings']['revision']),
        'runtime':runtime_identity(connection,account,binding['exchange'],row),
        'activity':capital_execution_fingerprint(context['journals'])})
    return context,settings,identity


def run_live_cycle(owner,account,symbol,*,lease,token_budget):
    if not dispatch_enabled() or not lease.owned():
        raise ValueError('LIVE_CYCLE_DISABLED_OR_LEASE_LOST')
    engine=trading_write_engine()
    with engine.begin() as connection:
        context,settings,identity=_identity(connection,owner,account,symbol)
        source=settings.market_source
        width=TIMEFRAMES[settings.execution_timeframe]
        bucket=int(time.time())//width*width
        key=f'live-cycle:{account}:{source}:{symbol}:{bucket}'
        if window_already_recorded(connection, key, bucket, width):
            return {'status':'WAIT','reason':'CYCLE_ALREADY_RECORDED'}
        cycle_id=str(uuid5(NAMESPACE_URL,key))
        if not _event(connection,owner,account,symbol,key,'LIVE_CYCLE_STARTED',cycle_id,
                      {'market_source':source,'bucket':bucket,'width':width,'orders_submitted':0}):
            return {'status':'WAIT','reason':'CYCLE_ALREADY_RECORDED'}
    result={'status':'BLOCKED','reason':'LIVE_CYCLE_INTERRUPTED','market_source':source}
    ids=[]
    try:
        binding,wallet=context['binding'],context['wallet']
        verify(binding,wallet)
        balance=_balance(binding['exchange'],wallet)
        observed=observe_positions(binding['exchange'],wallet)
        if observed['status']!='available' or not balance['venue_capable']:
            raise ValueError('LIVE_ACCOUNT_STATE_UNAVAILABLE')
        if len({p['symbol'] for p in observed['items']})!=len(observed['items']):
            raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
        position=next((p for p in observed['items'] if p['symbol']==symbol),None)
        owned=[j for j in context['journals'] if not j['payload'].get('parent_id')
               and j['state']=='PROTECTED' and j['payload']['intent']['symbol']==symbol]
        if len(owned)>1 or bool(owned)!=bool(position):
            raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
        prior=owned[0] if owned else None
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            if _identity(connection,owner,account,symbol)[2]!=identity:
                raise ValueError('LIVE_CYCLE_CONTEXT_CHANGED')
            market=_market(connection,account,symbol,source,freeze_evidence=False) if prior else _market(connection,account,symbol,source)
            if context['settings']['enabled']:
                pool=build_entry_pool(connection,owner,account,symbol,source,execution_mode='LIVE',observed_at=market['observed_at'])
            else:
                pool={'execution_mode':'LIVE','account_id':account,'symbol':symbol,'market_source':source,
                      'configuration_revision':str(context['settings']['revision']),'candidates':[],
                      'ready_ids':[],'pool_hash':digest([cycle_id,'REDUCE_ONLY'])}
            trader=configured_limits(connection,account,binding['exchange'],context['settings']['max_leverage'])
        fingerprint=market_fingerprint(market)
        result.update(pool_diagnostics(pool), market_fingerprint=fingerprint, snapshot_id=market['snapshot_id'],
                      risk_policy_hash=digest(trader.model_dump()), has_position=bool(prior))
        positions=[{key:str(value) if isinstance(value,Decimal) else value for key,value in item.items()}
                   for item in observed['items']]
        position=next((item for item in positions if item['symbol']==symbol),None)
        assets={'total_assets':float(balance['equity']) if balance['equity'] is not None else None,
                'cash':float(balance['available_balance']) if balance['available_balance'] is not None else None,
                'frozen_cash':float(balance['used_margin']) if balance['used_margin'] is not None else None,
                'budget_complete':balance.get('budget_complete',True),
                'currency':balance.get('balance_currency'), 'observed_at':balance.get('observed_at'), 'source':binding['exchange'],
                'positions':{p['symbol']:p for p in positions},
                'pending_orders':[{'state':j['state'],'symbol':(j['payload'].get('intent') or {}).get('symbol')}
                                  for j in context['journals'] if j['state'] in UNRESOLVED]}
        if not prior and not pool['ready_ids']:
            result.update(status='WAIT', reason='NO_READY_OPPORTUNITY', market_check=market_check(market),
                          portfolio_hash=digest(assets), capital_status=decision_capital(assets, symbol, 'WAIT'))
            return result
        envelope={'cycle_id':cycle_id,'account_id':account,'symbol':symbol,
                  'market_source':source,'width':width,'execution_exchange':binding['exchange'],'snapshot_id':market['snapshot_id'],'execution_mode':'LIVE',
                  'deadline':bucket+width,'market_asof':int(market['observed_at']),'capital_identity':binding['canonical_identity_digest'],
                  'configuration_revision':str(context['settings']['revision']),'pool_hash':pool['pool_hash'],
                  'position_revision':prior['payload'].get('position_revision',0) if prior else 0}
        if not bucket<=envelope['market_asof']<envelope['deadline'] or time.time()>=envelope['deadline']:
            raise ValueError('LIVE_CYCLE_EXPIRED')
        refs={market['snapshot_id'],*pool['ready_ids']}
        if prior: refs.add(prior['strategy_version_id'])
        for candidate in pool['candidates']:
            refs.update(str(f['factor_value_id']) for f in candidate.get('factor_evidence',{}).get('factors',[])
                        if f.get('factor_value_id') is not None)
        with engine.begin() as connection:
            if _identity(connection,owner,account,symbol)[2]!=identity:
                raise ValueError('LIVE_CYCLE_CONTEXT_CHANGED')
            frozen_factors=persist_pool_evidence(connection,owner,account,pool)
        refs.update(frozen_factors.values())
        execution=execution_context(assets, market, trader, owned=bool(prior),
                                    entry_ready=not assets['pending_orders'] and
                                    (not prior or prior['strategy_version_id'] in pool['ready_ids']))
        result.update(capital_status=execution['capital_status'], portfolio_hash=digest(assets))
        if not prior and 'PROPOSE_ENTRY' not in execution['allowed_actions']:
            result.update(status='WAIT', market_check=market_check(market),
                          reason='LIVE_UNRESOLVED_ORDER' if assets['pending_orders'] else
                          execution['capital_status'] if execution['capital_status']!='AVAILABLE' else 'MARKET_DATA_QUALITY')
            return result
        facts={**execution,'factor_snapshot_ids':frozen_factors,'account_id':account,'symbol':symbol,'execution_mode':'LIVE','market':project_market(market,'analysis'),
               'snapshot_id':market['snapshot_id'],'portfolio':assets,'entry_candidate_pool':pool,
               'cycle_envelope':envelope,'position':position,'prior_plan':prior['payload'] if prior else None,
               'account_risk_constraints':trader.model_dump(),'allowed_evidence_refs':sorted(refs)}
        analysis_memory=recall_role_memory(owner,account,'analysis',symbol,source,
            [prior['strategy_version_id']] if prior else pool['ready_ids'],as_of=envelope['market_asof'],fingerprint=fingerprint)
        analysis_refs=refs|{item['memory_id'] for item in analysis_memory['items']}
        analysis,analysis_id=analyze_pool(owner,account,envelope,
            {**facts,'memory':analysis_memory,'allowed_evidence_refs':sorted(analysis_refs)},market,result,token_budget)
        ids.append(analysis_id)
        result['memory_usage']=memory_usage(analysis_memory,analysis,'analysis')
        result['memory_status']={'analysis':analysis_memory['status']}
        if not set(analysis.supporting_evidence)<=analysis_refs:
            raise ValueError('LIVE_ANALYSIS_EVIDENCE_INVALID')
        coverage=validate_selection(pool,analysis.model_dump())
        selected=prior['strategy_version_id'] if prior else coverage['selected_strategy_version_id']
        if not selected:
            result.update(status='WAIT',reason='NO_SELECTION')
            return result
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            if _identity(connection,owner,account,symbol)[2]!=identity:
                raise ValueError('LIVE_CYCLE_CONTEXT_CHANGED')
            version=_version(connection,owner,selected)
        result['selected_version_id']=selected
        decision_memory=recall_role_memory(owner,account,'decision',symbol,source,[selected],
                                           as_of=envelope['market_asof'],fingerprint=fingerprint)
        memory_ids={item['memory_id'] for item in decision_memory['items']}
        decision,decision_id=recorded_agent(owner,account,'decision',envelope,{**facts,
            'supplement_summary':result.get('evidence_responses',[]),
            'market':project_market(market,'decision'),'memory':decision_memory,'allowed_evidence_refs':sorted(refs|memory_ids),
            'analysis':analysis.model_dump(),'strategy':version['definition'],'strategy_version_id':selected},
            PlanDecision,token_budget=token_budget)
        ids.append(decision_id)
        result['memory_status']['decision']=decision_memory['status']
        result['memory_usage'].extend(memory_usage(decision_memory,decision,'decision'))
        result['plan_action']=decision.plan_action
        if decision.plan_action not in execution['allowed_actions']:
            raise ValueError('ACTION_NOT_AVAILABLE')
        if decision.strategy_version_id!=selected:
            raise ValueError('LIVE_DECISION_STRATEGY_MISMATCH')
        if decision.plan_action in ('WAIT','KEEP_POSITION'):
            result.update(status='WAIT',reason=decision.reason)
            if decision.plan_action=='KEEP_POSITION':
                result['capital_status']=decision_capital(assets,symbol,decision.plan_action)
            return result
        actions={'PROPOSE_ENTRY':'OPEN','ADD_POSITION':'ADD','REDUCE_POSITION':'REDUCE','EXIT_POSITION':'CLOSE'}
        management=decision.plan_action in ('MOVE_STOP','ADJUST_TAKE_PROFIT')
        if decision.plan_action not in actions and not management:
            raise ValueError('LIVE_ACTION_NOT_CONNECTED')
        intent=decision.intent
        if not intent or intent.snapshot_id!=market['snapshot_id'] or intent.symbol!=symbol or not set(intent.memory_refs)<=memory_ids:
            raise ValueError('LIVE_DECISION_SCOPE_MISMATCH')
        action=decision.plan_action if management else actions[decision.plan_action]
        if action in ('OPEN','ADD') and (analysis.action=='INVALIDATE' or coverage['status']!='COMPLETE'
                or coverage['selected_strategy_version_id']!=selected or intent.entry_plan.type!='market'):
            raise ValueError('LIVE_ENTRY_COMPARISON_OR_INTENT_INVALID')
        if bool(prior)!=(action!='OPEN'):
            raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
        if action in ('OPEN','ADD'):
            quote=live_market(symbol,source)
            quality=_quality(market['market_context'],quote)
            market={**market,'data_quality':quality}
            if not quote['trade']:
                raise ValueError('LIVE_MARKET_REFERENCE_UNAVAILABLE')
            risk=RiskEngine().validate_and_normalize(intent,SimpleNamespace(snapshot_id=market['snapshot_id'],
                symbol=symbol,data=market),assets,trader.max_leverage,
                {'execution_exchange':binding['exchange'],'margin_per_entry':trader.margin_per_entry,
                 'margin_total':trader.margin_total,'stop_risk':trader.stop_risk,'entry_deviation':trader.entry_deviation,
                 'min_stop_distance':trader.stop_min,'min_take_profit_distance':trader.take_profit_min,
                 'position_portion_tolerance':trader.position_portion_tolerance},execution_price=quote['trade']['price'])
            result['risk']={'approved':risk.approved,'reason':risk.reason,'reference_price':quote['trade']['price'],
                            'observed_at':quote['trade'].get('observed_at')}
            if not risk.approved:
                raise ValueError(risk.reason)
        # Independent risk lane remains available during inference. Acquire the
        # same capital lease only for the short actual execution transaction.
        capital_lease=market_redis().lock(f"{os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')}:cycle:risk:{account}",
                                        timeout=120,blocking_timeout=0)
        if not capital_lease.acquire(blocking=False):
            raise ValueError('LIVE_CAPITAL_LEASE_UNAVAILABLE')
        try:
            with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
                if not lease.owned() or _identity(connection,owner,account,symbol)[2]!=identity:
                    raise ValueError('LIVE_CYCLE_CONTEXT_CHANGED')
            normalized={'symbol':symbol,'operation':intent.operation,'leverage':intent.requested_risk.leverage,
                'portion':intent.requested_risk.target_portion,'stop_loss':intent.stop_loss.price,
                'take_profit':intent.take_profit.price,'snapshot_id':market['snapshot_id'],'decision_id':decision_id,
                'position_action':action,'expected_position_revision':envelope['position_revision'],'memory_refs':intent.memory_refs}
            if action in ('OPEN','ADD'):
                normalized['leverage']=risk.decision['leverage']
                normalized['portion']=risk.decision['target_portion_of_balance']
                normalized['model_reference_price']=str(intent.entry_plan.price or quote['trade']['price'])
            if management:
                row=request_protection_change(owner,account,selected,cycle_id,normalized,lease=capital_lease,
                                              deadline=envelope['deadline'])
            else:
                row=execute_intent(owner,account,selected,cycle_id,normalized,lease=capital_lease,
                    pool=pool,selection=analysis.model_dump(),deadline=envelope['deadline'])
            result.update(status=row['state'],reason=decision.reason,journal_id=row['id'])
        finally:
            if capital_lease.owned():
                capital_lease.release()
        return result
    except ValueError as error:
        if isinstance(error, CycleAgentFailure):
            ids.append(error.run_id)
            result['agent_error'] = error.reason
        result.update(status='BLOCKED',reason=str(error)[:160])
        return result
    finally:
        result['width']=width
        result['agent_run_ids'] = ids
        result['assessment'] = classify_cycle(result)
        with engine.begin() as connection:
            _event(connection,owner,account,symbol,key+':complete','LIVE_CYCLE_COMPLETED',cycle_id,result)
