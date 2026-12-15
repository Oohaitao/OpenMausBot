"""The original model-to-plan cycle for SHADOW accounts only."""
import os
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid4, uuid5

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.repository import MarketDataRepository
from services.evidence_hash import canonical_json, digest
from services.entry_candidate_service import build_entry_pool, validate_selection,persist_pool_evidence,pool_diagnostics
from services.live_market import live_market, orderbook_samples
from services.market_context import build_factual_market
from services.strategy_schema import MatchSettings, TIMEFRAMES
from services.trading_risk_policy import configured_limits
from services.trading_settings import trading_write_engine
from . import cycle_guard
from .account_market_profile import cycle_profiles,project_market,profile_extras,default_profile
from .role_memory import market_fingerprint, memory_usage, recall_role_memory
from .decision_contract import PlanDecision, PoolSelection, ThesisUpdate
from .position_management import apply_management, management_context
from .recorded_agent import recorded_agent, CycleAgentFailure
from .cycle_evidence import classify_cycle, decision_capital, window_already_recorded
from .shadow_plan_creation import create_entry, save_thesis
from .shadow_portfolio import plans_for_account, portfolio


def require_dispatch():
    if os.getenv('QUANT_SHADOW_DISPATCH_OWNER')!='openmausbot':
        raise ValueError('NATIVE_SHADOW_DISPATCH_DISABLED')


def _market(connection,account,symbol,source,*,freeze_evidence=False,preview=False):
    selection,role_profiles=cycle_profiles(connection,account)
    if preview and selection is None:
        config=default_profile()
        selection={'config':config,'revision':0,'hash':digest(config),'source':'default'}
    cutoff=datetime.now(timezone.utc)
    at=cutoff.timestamp()
    end=int(at)//60*60
    repository=MarketDataRepository(source=source)
    asset=repository.recent_records('market_asset_metrics',symbol,at-180,at,limit=1)
    config=selection['config'] if selection else {'timeframes':{period:{'enabled':True,'kline_count':count}
                          for period,count in {'3m':3,'1h':1,'4h':6}.items()}}
    minute_count=max(3,config['timeframes'].get('1m',{}).get('kline_count',0))
    minutes=repository.aggregate_range(symbol,'1m',end-minute_count*60,end)
    samples=orderbook_samples(symbol,source)
    data=build_factual_market(repository,symbol,cutoff,config,asset[0] if asset else {},
                              {'1m':minutes},samples)
    quote=live_market(symbol,source)
    market={'snapshot_id':str(uuid4()),'symbol':symbol,'market_source':source,'environment':'mainnet',
            'market_context':data,'data_quality':_quality(data,quote),
            'realtime':{'price':quote['trade']['price'] if quote['trade'] else None,
                        'mark_price':data['market']['mark'],'oracle_price':data['market']['oracle']},
            'quote':quote,'context_selection':selection,'role_profiles':role_profiles}
    extras_cache={}
    market['profile_extras']={role:profile_extras(connection,market,role,symbol,source,at,samples,repository,extras_cache) for role in ('analysis','decision')}
    market['observed_at']=at
    if freeze_evidence:
        from copy import deepcopy
        analysis=role_profiles.get('analysis') or selection
        original=analysis['config'] if analysis else default_profile()
        if original['evidence']['enabled'] or (analysis and analysis.get('source')=='default') or analysis is None:
            extended=deepcopy(original)
            for period in extended['timeframes'].values():
                if period['enabled']:
                    period['kline_count']=max(period['kline_count'],original['evidence']['max_kline_count'])
            extended['record_limits']={key:100 for key in original['record_limits']}
            extended['record_limits']['indicator_values']=100
            expanded={'config':extended,'revision':analysis['revision'] if analysis else 0,'hash':digest(extended)}
            extra_minutes=repository.aggregate_range(symbol,'1m',end-max(3,extended['timeframes']['1m']['kline_count'])*60,end)
            frozen=build_factual_market(repository,symbol,cutoff,extended,asset[0] if asset else {},{'1m':extra_minutes},samples)
            capture={**market,'market_context':frozen,'context_selection':expanded,'role_profiles':{'analysis':expanded}}
            capture['profile_extras']={'analysis':profile_extras(connection,capture,'analysis',symbol,source,at,samples,repository,extras_cache)}
            # Preserve source quality counts for evidence completeness before projecting fields.
            market['frozen_evidence']={'projection':project_market(capture,'analysis'),
                'coverage':{tf:{str(bar['ts']):bar['coverage'] for bar in window['candles']}
                            for tf,window in frozen['timeframes'].items()},
                'max_kline_count':original['evidence']['max_kline_count']}
    return market


def _quality(data,quote):
    book=quote['orderbook']
    return {**data['data_quality'],'block_new_trade':not (
        data['data_quality']['analysis_allowed'] and quote['trade'] and book
        and book['spread_bps'] is not None and book['spread_bps']>=0
        and book['sample_age_ms'] is not None and 0<=book['sample_age_ms']<=30_000)}


def _version(connection,owner,version_id):
    return dict(connection.execute(text("""
        SELECT v.id,v.definition,v.definition_hash,v.evaluation_id,v.state,e.report
        FROM adaptive_strategy_versions v LEFT JOIN adaptive_strategy_validation_runs e
          ON e.id=v.evaluation_id AND e.owner_id=v.owner_id AND e.strategy_version_id=v.id
        WHERE v.id=:version AND v.owner_id=:owner
    """),{'owner':owner,'version':version_id}).mappings().one())


def _pool(connection,owner,account,symbol,source,plan):
    if not plan:
        return build_entry_pool(connection,owner,account,symbol,source)
    try:
        return build_entry_pool(connection,owner,account,symbol,source)
    except ValueError as error:
        result={'account_id':account,'symbol':symbol,'market_source':source,'execution_mode':'SHADOW',
                'candidates':[],'ready_ids':[],'total_count':0,'status':'ENTRY_EVIDENCE_UNAVAILABLE',
                'reason':str(error)}
        return {**result,'pool_hash':digest(result)}


def _event(connection,owner,account,symbol,key,event,target_id,payload):
    return connection.execute(text("""
        INSERT INTO adaptive_engine_events(id,owner_id,account_id,symbol,event_type,target_type,target_id,
            event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,:event,'cycle',:target,:key,:now,:now,CAST(:payload AS json))
        ON CONFLICT(event_key) DO NOTHING
    """),{'id':str(uuid4()),'owner':owner,'account':account,'symbol':symbol,'event':event,'target':target_id,
          'key':key,'now':int(time.time()),'payload':canonical_json(payload)}).rowcount==1


def _claim_cycle(owner,account,symbol,source):
    with trading_write_engine().begin() as connection:
        scope=cycle_guard.account_scope(connection,owner,account,lock=True)
        config=MatchSettings.model_validate(scope['values'])
        if not config.auto_match or symbol not in config.symbols or source!=config.market_source:
            raise ValueError('CYCLE_CONFIGURATION_CHANGED')
        width=TIMEFRAMES[config.execution_timeframe]
        bucket=int(time.time())//width*width
        key=f'shadow-cycle:{account}:{source}:{symbol}:{bucket}'
        if window_already_recorded(connection, key, bucket, width):
            return None
        identity=str(uuid5(NAMESPACE_URL,key))
        if not _event(connection,owner,account,symbol,key,'SHADOW_CYCLE_STARTED',identity,
            {'market_source':source,'bucket':bucket,'width':width,'configuration_revision':scope['revision'],'orders_submitted':0}):
            return None
        return identity,key,bucket,scope['revision']


def _facts(connection,owner,account,symbol,source,claim):
    scope=cycle_guard.account_scope(connection,owner,account)
    config=MatchSettings.model_validate(scope['values'])
    if not config.auto_match or scope['revision']!=claim[3]:
        raise ValueError('CYCLE_CONFIGURATION_CHANGED')
    plan=cycle_guard.owned_plan(connection,account,symbol)
    if plan and (plan['payload']['market_source']!=source or plan['state'] in ('EXIT_PENDING','RECONCILIATION_REQUIRED')):
        raise ValueError('PENDING_POSITION_RECONCILIATION')
    market=_market(connection,account,symbol,source)
    pool=_pool(connection,owner,account,symbol,source,plan)
    envelope=cycle_guard.freeze(connection,owner,account,symbol,source,market['snapshot_id'],pool,plan)
    width=TIMEFRAMES[config.execution_timeframe]
    if envelope['market_asof']//width*width!=claim[2]:
        raise ValueError('CYCLE_EXPIRED')
    limits=configured_limits(connection,account,source,scope['max_leverage'])
    refs={market['snapshot_id'],*pool['ready_ids']}
    for candidate in pool['candidates']:
        refs.update(str(item['factor_value_id']) for item in candidate.get('factor_evidence',{}).get('factors',[])
                    if item.get('factor_value_id') is not None)
    return scope,plan,market,pool,envelope,limits,sorted(refs)


def run_shadow_cycle(owner,account,symbol,source,*,lease,token_budget):
    require_dispatch()
    if not lease.owned():
        raise ValueError('ADAPTIVE_LEASE_LOST')
    claim=_claim_cycle(owner,account,symbol,source)
    if not claim:
        return {'status':'WAIT','reason':'CYCLE_ALREADY_RECORDED','orders_submitted':0}
    ids=[]
    result={'status':'WAIT','reason':'CYCLE_INTERRUPTED','market_source':source,'orders_submitted':0}
    try:
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            scope,plan,market,pool,envelope,limits,refs=_facts(connection,owner,account,symbol,source,claim)
            assets=portfolio(plans_for_account(connection,account),scope['initial_capital'])
            owned=_version(connection,owner,plan['origin_strategy_version_id']) if plan else None
        fingerprint=market_fingerprint(market)
        result.update(pool_diagnostics(pool), market_fingerprint=fingerprint, snapshot_id=market['snapshot_id'],
                      risk_policy_hash=digest(limits.model_dump()), has_position=bool(plan))
        if not plan and not pool['ready_ids']:
            result['reason']='NO_READY_OPPORTUNITY'
            return result
        with trading_write_engine().begin() as connection:
            cycle_guard.check(connection,envelope)
            frozen_factors=persist_pool_evidence(connection,owner,account,pool)
        refs=sorted(set(refs)|set(frozen_factors.values()))
        common={'factor_snapshot_ids':frozen_factors,'account_id':account,'symbol':symbol,'execution_mode':'SHADOW',
                'snapshot_id':market['snapshot_id'],'market':project_market(market,'analysis'),'entry_candidate_pool':pool,
                'cycle_envelope':envelope,'portfolio':assets,'account_risk_constraints':limits.model_dump(),
                'allowed_evidence_refs':refs}
        if owned:
            common['position_management_context']=management_context(owned,plan)
        analysis_memory=recall_role_memory(owner,account,'analysis',symbol,source,
            [owned['id']] if owned else pool['ready_ids'],as_of=envelope['market_asof'],fingerprint=fingerprint)
        analysis_refs=set(refs)|{item['memory_id'] for item in analysis_memory['items']}
        analysis,analysis_id=recorded_agent(owner,account,'analysis',envelope,
            {**common,'memory':analysis_memory,'allowed_evidence_refs':sorted(analysis_refs)},
            ThesisUpdate if owned else PoolSelection,token_budget=token_budget)
        ids.append(analysis_id)
        result['memory_usage']=memory_usage(analysis_memory,analysis,'analysis')
        result['memory_status']={'analysis':analysis_memory['status']}
        if not set(analysis.supporting_evidence)<=analysis_refs:
            raise ValueError('ANALYSIS_EVIDENCE_REFERENCE_NOT_FROZEN')
        if not owned:
            coverage=validate_selection(pool,analysis.model_dump())
            if coverage['status']!='COMPLETE':
                raise ValueError('POOL_COMPARISON_INCOMPLETE')
            selected=analysis.selected_strategy_version_id
            if selected is None:
                result['reason']='NO_SELECTION'
                return result
        else:
            selected=owned['id']
        result['selected_version_id']=selected
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            cycle_guard.check(connection,envelope)
            version=_version(connection,owner,selected)
            prior=connection.execute(text("""
                SELECT payload FROM adaptive_trading_theses WHERE account_id=:account AND symbol=:symbol
                  AND strategy_version_id=:version ORDER BY created_at DESC,id DESC LIMIT 1
            """),{'account':account,'symbol':symbol,'version':selected}).scalar_one_or_none()
        memory=recall_role_memory(owner,account,'decision',symbol,source,[selected],as_of=envelope['market_asof'],fingerprint=fingerprint)
        memory_ids={item['memory_id'] for item in memory['items']}
        decision,decision_id=recorded_agent(owner,account,'decision',envelope,
            {**common,'market':project_market(market,'decision'),'memory':memory,'allowed_evidence_refs':sorted(set(refs)|memory_ids),'analysis':analysis.model_dump(),'strategy':version['definition'],
             'strategy_version_id':selected,'previous_thesis':prior,'position':plan['payload'] if plan else None,
             'entry_allowed':selected in pool['ready_ids']},PlanDecision,token_budget=token_budget)
        ids.append(decision_id)
        result['memory_status']['decision']=memory['status']
        result['memory_usage'].extend(memory_usage(memory,decision,'decision'))
        result['plan_action']=decision.plan_action
        if decision.strategy_version_id!=selected:
            raise ValueError('DECISION_STRATEGY_MISMATCH')
        if decision.intent and (decision.intent.snapshot_id,decision.intent.symbol)!=(market['snapshot_id'],symbol):
            raise ValueError('DECISION_SNAPSHOT_SCOPE_MISMATCH')
        if decision.intent and not set(decision.intent.memory_refs)<=memory_ids:
            raise ValueError('DECISION_MEMORY_REFERENCE_NOT_FROZEN')
        with trading_write_engine().begin() as connection:
            require_dispatch()
            if not lease.owned():
                raise ValueError('ADAPTIVE_LEASE_LOST')
            scope,plan=cycle_guard.check(connection,envelope,lock=True)
            version=_version(connection,owner,selected)
            fresh=live_market(symbol,source)
            price=fresh['trade']['price'] if fresh['trade'] else None
            market={**market,'quote':fresh,'realtime':{**market['realtime'],'price':price},
                    'data_quality':_quality(market['market_context'],fresh)}
            thesis=save_thesis(connection,owner,account,symbol,selected,analysis)
            if decision.plan_action in ('WAIT','KEEP_POSITION'):
                result.update(reason=decision.reason, capital_status=decision_capital(assets, symbol, decision.plan_action))
            elif plan:
                current_pool=_pool(connection,owner,account,symbol,source,plan)
                updated=apply_management(connection,owner,account,plan,version,decision,limits,
                    snapshot_id=envelope['snapshot_id'],price=price,entry_ready=selected in current_pool['ready_ids'],
                    decision_id=decision_id)
                result.update(status=updated['state'],plan_id=updated['id'],reason=decision.reason)
            else:
                if price is None or not market['data_quality']['analysis_allowed']:
                    raise ValueError('MARKET_REFERENCE_UNAVAILABLE')
                updated=create_entry(connection,owner,account,scope,envelope,pool,version,thesis,
                                     decision,limits,market,decision_id)
                result.update(status=updated['state'],plan_id=updated['id'],reason=decision.reason)
            if not lease.owned():
                raise ValueError('ADAPTIVE_LEASE_LOST')
        return result
    except ValueError as error:
        result.pop('plan_id',None)
        if isinstance(error, CycleAgentFailure):
            ids.append(error.run_id)
            result['agent_error'] = error.reason
        result.update(status='BLOCKED',reason=str(error)[:160])
        return result
    except SQLAlchemyError:
        result.pop('plan_id',None)
        result.update(status='ERROR',reason='CYCLE_DATABASE_ERROR')
        raise
    finally:
        result['agent_run_ids'] = ids
        result['assessment'] = classify_cycle(result)
        with trading_write_engine().begin() as connection:
            _event(connection,owner,account,symbol,claim[1]+':complete','SHADOW_CYCLE_COMPLETED',claim[0],result)
