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
from services.strategy_match_preview import current_match
from services.trading_market_capital import cycle_venue_capital
from services.trading_risk_policy import configured_limits, runtime_policy
from .shadow_risk_evidence import risk_observation
from services.trading_settings import trading_write_engine
from . import cycle_guard
from .account_market_profile import cycle_profiles,project_market,profile_extras
from .role_memory import market_fingerprint, memory_usage, recall_role_memory
from .decision_contract import PlanDecision, ThesisUpdate
from .position_management import apply_management, management_context
from .recorded_agent import analyze_pool, recorded_agent, CycleAgentFailure
from .cycle_evidence import classify_cycle, decision_capital, window_already_recorded
from .shadow_plan_creation import create_entry, save_thesis
from .portfolio_risk import available_entry_margin
from .position_kernel import decimal
from .shadow_portfolio import plans_for_account, portfolio


def require_dispatch():
    if os.getenv('QUANT_SHADOW_DISPATCH_OWNER')!='openmausbot':
        raise ValueError('NATIVE_SHADOW_DISPATCH_DISABLED')


def evidence_loop_enabled():
    return os.getenv('ANALYSIS_EVIDENCE_LOOP_ENABLED','').lower() in {'1','true','yes','on'}


def _market(connection,account,symbol,source,*,freeze_evidence=None,preview=False):
    if freeze_evidence is None:
        freeze_evidence=evidence_loop_enabled()
    selection,role_profiles=cycle_profiles(connection,account)
    samples=orderbook_samples(symbol,source)
    quote=live_market(symbol,source)
    cutoff=datetime.now(timezone.utc)
    at=cutoff.timestamp()
    end=int(at)//60*60
    repository=MarketDataRepository(source=source)
    asset=repository.recent_records('market_asset_metrics',symbol,at-180,at,limit=1)
    config=selection['config']
    minute_count=max(3,config['timeframes'].get('1m',{}).get('kline_count',0))
    minutes=repository.aggregate_range(symbol,'1m',end-minute_count*60,end)
    data=build_factual_market(repository,symbol,cutoff,config,asset[0] if asset else {},
                              {'1m':minutes},samples)
    data['captured_at'] = time.time()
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
        original=analysis['config']
        if original['evidence']['enabled'] or (preview and analysis.get('source')=='default'):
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


def _pool(connection,owner,account,symbol,source,plan,*,as_of=None):
    try:
        return build_entry_pool(connection,owner,account,symbol,source,observed_at=as_of)
    except ValueError as error:
        if not plan:
            raise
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
        now = int(time.time())
        bucket = now // width * width
        key=f'shadow-cycle:{account}:{source}:{symbol}:{bucket}'
        if window_already_recorded(connection, key, bucket, width):
            return None
        match = current_match(connection, account, source, symbol, config, scope['revision'], now)
        # Let the matcher publish the closed bucket before claiming it. Never delay position protection.
        if (os.getenv('QUANT_MATCHING_DISPATCH_OWNER') == 'openmausbot'
                and (not match or match['state'] == 'PENDING') and now + 30 < bucket + width
                and not cycle_guard.owned_plan(connection, account, symbol)):
            return 'MATCH_PENDING'
        identity=str(uuid5(NAMESPACE_URL,key))
        if not _event(connection,owner,account,symbol,key,'SHADOW_CYCLE_STARTED',identity,
            {'market_source':source,'bucket':bucket,'width':width,'configuration_revision':scope['revision'],'orders_submitted':0}):
            return None
        return identity,key,bucket,scope['revision'],width,match


def _facts(connection,owner,account,symbol,source,claim):
    scope=cycle_guard.account_scope(connection,owner,account)
    config=MatchSettings.model_validate(scope['values'])
    if not config.auto_match or scope['revision']!=claim[3]:
        raise ValueError('CYCLE_CONFIGURATION_CHANGED')
    plan=cycle_guard.owned_plan(connection,account,symbol)
    if plan and (plan['payload']['market_source']!=source or plan['state'] in ('EXIT_PENDING','RECONCILIATION_REQUIRED')):
        raise ValueError('PENDING_POSITION_RECONCILIATION')
    market=_market(connection,account,symbol,source,freeze_evidence=False) if plan else _market(connection,account,symbol,source)
    pool=_pool(connection,owner,account,symbol,source,plan,as_of=market['observed_at'])
    envelope=cycle_guard.freeze(connection,owner,account,symbol,source,market['snapshot_id'],pool,plan,as_of=market['observed_at'])
    width=TIMEFRAMES[config.execution_timeframe]
    if envelope['market_asof']//width*width!=claim[2] or time.time()>=envelope['deadline']:
        raise ValueError('CYCLE_EXPIRED')
    limits=configured_limits(connection,account,source,scope['max_leverage'])
    refs={market['snapshot_id'],*pool['ready_ids']}
    for candidate in pool['candidates']:
        refs.update(str(item['factor_value_id']) for item in candidate.get('factor_evidence',{}).get('factors',[])
                    if item.get('factor_value_id') is not None)
    return scope,plan,market,pool,envelope,limits,sorted(refs)


def market_check(market):
    """未调用智能体时，保留筛选实际检查的行情范围。这里没有角色请求。"""
    data = market['market_context']
    trade = market['quote']['trade'] or {}
    return {'cutoff': data.get('cutoff_timestamp'), 'coverage': data.get('_availability', {}),
            'quality': market['data_quality'], 'price': trade.get('price'), 'observed_at': trade.get('observed_at')}


def execution_context(assets, market, limits, *, owned, pending=False, entry_ready=True):
    capital = decision_capital(assets, market['symbol'], 'WAIT')
    margin = None
    if capital != 'CAPITAL_GAP':
        margin = available_entry_margin(
            equity=assets['total_assets'], cash=assets['cash'], margin_used=assets['frozen_cash'],
            entry_limit=decimal(assets['total_assets']) * decimal(limits.margin_per_entry),
            total_ratio=limits.margin_total)
        if not margin:
            capital = 'NO_FREE_CAPITAL'
    quality = market['data_quality']
    actions = ['WAIT']
    if pending:
        actions.append('CANCEL_PENDING_ENTRY')
    elif owned:
        actions.extend(['KEEP_POSITION', 'REDUCE_POSITION', 'MOVE_STOP', 'ADJUST_TAKE_PROFIT', 'EXIT_POSITION'])
    if entry_ready and not pending and capital == 'AVAILABLE' and not quality.get('block_new_trade'):
        actions.append('ADD_POSITION' if owned else 'PROPOSE_ENTRY')
    return {'allowed_actions': actions, 'entry_types': ['market'], 'capital_status': capital,
            'entry_margin_limit': str(margin) if margin is not None else None,
            'market_reference': {'price': market['realtime']['price'],
                                 'observed_at': (market['quote']['trade'] or {}).get('observed_at'),
                                 'source': market['market_source'], 'symbol': market['symbol']}}


def run_shadow_cycle(owner,account,symbol,source,*,lease,token_budget):
    require_dispatch()
    if not lease.owned():
        raise ValueError('ADAPTIVE_LEASE_LOST')
    claim=_claim_cycle(owner,account,symbol,source)
    if not claim:
        return {'status':'WAIT','reason':'CYCLE_ALREADY_RECORDED','orders_submitted':0}
    if claim == 'MATCH_PENDING':
        return {'status':'WAIT','reason':'MATCH_PENDING','orders_submitted':0}
    ids=[]
    match = claim[5]
    result={'status':'WAIT','reason':'CYCLE_INTERRUPTED','market_source':source,'orders_submitted':0,
            'width':claim[4],'bucket':claim[2], 'strategy_match':match}
    try:
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            venue_capital = cycle_venue_capital(connection, owner, account, source)
            scope,plan,market,pool,envelope,limits,refs=_facts(connection,owner,account,symbol,source,claim)
            plans=plans_for_account(connection,account)
            assets=portfolio(plans,scope['initial_capital'])
            assets.update(observed_at=int(time.time()), currency=scope.get('ledger_currency'), source='PLAN_LEDGER',
                          pending_orders=[{'symbol':p['symbol'],'state':p['state'],
                                           'reserved_margin':p['payload'].get('margin_budget')}
                                          for p in plans if p['state'] in ('ENTRY_PENDING','EXIT_PENDING',
                                              'PARTIALLY_FILLED','RECONCILIATION_REQUIRED')])
            owned=_version(connection,owner,plan['origin_strategy_version_id']) if plan else None
        risk_check = risk_observation(account, runtime_policy(limits, scope['max_leverage']),
                                      configuration_revision=scope['revision'])
        result['risk_check'] = risk_check
        if venue_capital:
            result['venue_capital'] = {k: v for k, v in venue_capital.items()
                                       if k not in ('equity', 'available', 'initial_margin')}
        fingerprint=market_fingerprint(market)
        result.update(pool_diagnostics(pool), market_fingerprint=fingerprint, snapshot_id=market['snapshot_id'],
                      risk_policy_hash=digest(limits.model_dump()), has_position=bool(plan))
        if not plan and not pool['ready_ids']:
            result.update(reason='NO_READY_OPPORTUNITY', market_check=market_check(market),
                          portfolio_hash=digest(assets), capital_status=decision_capital(assets, symbol, 'WAIT'))
            return result
        match_ready = bool(match and match['state'] in ('MATCHED', 'KEPT'))
        entry_ready = match_ready and risk_check['ready'] and (not plan or owned['id'] in pool['ready_ids'])
        execution=execution_context(assets, market, limits, owned=bool(plan),
                                    pending=bool(plan and plan['state']=='ENTRY_PENDING'),
                                    entry_ready=entry_ready)
        result.update(capital_status=execution['capital_status'], portfolio_hash=digest(assets))
        if not plan and 'PROPOSE_ENTRY' not in execution['allowed_actions']:
            result['market_check'] = market_check(market)
            if not match_ready:
                result['reason'] = 'STRATEGY_MATCH_UNAVAILABLE' if not match or match['state']=='PENDING' else 'NO_ELIGIBLE_STRATEGY'
            elif not risk_check['ready']:
                result.update(status='BLOCKED', reason='RISK_RUNTIME_NOT_READY')
            else:
                result['reason']=execution['capital_status'] if execution['capital_status']!='AVAILABLE' else 'MARKET_DATA_QUALITY'
            return result
        with trading_write_engine().begin() as connection:
            cycle_guard.check(connection,envelope)
            frozen_factors=persist_pool_evidence(connection,owner,account,pool)
        refs=sorted(set(refs)|set(frozen_factors.values()))
        common={**execution,'factor_snapshot_ids':frozen_factors,'account_id':account,'symbol':symbol,'execution_mode':'SHADOW',
                'snapshot_id':market['snapshot_id'],'market':project_market(market,'analysis'),'entry_candidate_pool':pool,
                'cycle_envelope':envelope,'portfolio':assets,'account_risk_constraints':limits.model_dump(),
                'venue_capital':venue_capital, 'risk_check':risk_check, 'strategy_match':match,
                'allowed_evidence_refs':refs}
        if owned:
            common['position_management_context']=management_context(owned,plan)
        analysis_memory=recall_role_memory(owner,account,'analysis',symbol,source,
            [owned['id']] if owned else pool['ready_ids'],as_of=envelope['market_asof'],fingerprint=fingerprint)
        analysis_refs=set(refs)|{item['memory_id'] for item in analysis_memory['items']}
        analysis_facts={**common,'memory':analysis_memory,'allowed_evidence_refs':sorted(analysis_refs)}
        if owned:
            analysis,analysis_id=recorded_agent(owner,account,'analysis',envelope,analysis_facts,ThesisUpdate,
                                                 token_budget=token_budget)
        else:
            analysis,analysis_id=analyze_pool(owner,account,envelope,analysis_facts,market,result,token_budget)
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
            {**common,'supplement_summary':result.get('evidence_responses',[]),'market':project_market(market,'decision'),'memory':memory,'allowed_evidence_refs':sorted(set(refs)|memory_ids),'analysis':analysis.model_dump(),'strategy':version['definition'],
             'strategy_version_id':selected,'previous_thesis':prior,'position':plan['payload'] if plan else None,
             'entry_allowed':bool({'PROPOSE_ENTRY','ADD_POSITION'}.intersection(execution['allowed_actions']))},PlanDecision,token_budget=token_budget)
        ids.append(decision_id)
        result['memory_status']['decision']=memory['status']
        result['memory_usage'].extend(memory_usage(memory,decision,'decision'))
        result['plan_action']=decision.plan_action
        if decision.plan_action not in execution['allowed_actions']:
            raise ValueError('ACTION_NOT_AVAILABLE')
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
                result['reason']=decision.reason
                if decision.plan_action=='KEEP_POSITION':
                    result['capital_status']=decision_capital(assets,symbol,decision.plan_action)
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
                                     decision,limits,market,decision_id,cycle_result=result)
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
