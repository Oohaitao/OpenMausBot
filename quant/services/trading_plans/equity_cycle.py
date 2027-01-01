"""Evidence-gated autonomous SHADOW entry using the original professional roles."""
import time
from uuid import NAMESPACE_URL,uuid4,uuid5
from decimal import ROUND_DOWN

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from clickhouse_connect.driver.exceptions import ClickHouseError
from redis.exceptions import RedisError
from pydantic import Field
from sqlalchemy import text

from services.canonical_market.equity_market import EquityRepository,OPEN_SESSIONS,equity_market_read
from services.canonical_market.source import require_market_instrument,market_session
from services.equity_factors import read_equity_factor_evidence
from services.evidence_hash import canonical_json,digest
from services.research_regime import classify_regime
from services.strategy_schema import StrategyDSL,Strict,satisfied
from services.trading_risk_policy import configured_limits
from services.trading_settings import trading_write_engine
from . import equity_shadow as shadow
from .position_kernel import decimal, authorize_action
from .portfolio_risk import available_entry_margin
from .recorded_agent import CycleAgentFailure, recorded_agent
from .decision_contract import MarketObservation, WithMemoryUse
from .role_memory import memory_usage
from services.quant_memory import recall_equity_memory
from .shadow_portfolio import plans_for_account,equity_shadow_assets,equity_marks
from typing import Literal


class EquityAnalysis(WithMemoryUse):
    observation: MarketObservation | None = None
    snapshot_id:str
    assessment:Literal['SUPPORT','WAIT']
    reason:str=Field(min_length=1,max_length=1200)


class EquityDecision(WithMemoryUse):
    snapshot_id:str
    action:Literal['PROPOSE_ENTRY','PROPOSE_REDUCE','PROPOSE_ADD','WAIT']
    reason:str=Field(min_length=1,max_length=1200)


def signal_facts(dsl,series,bars,cutoff):
    """Only the currently supported 1m factor lane. Require matching closed evidence."""
    if dsl.signal_timeframe!='1m' or dsl.execution_timeframe!='1m' or any(r.period!='1m' for r in dsl.factor_requirements):
        raise ValueError('EQUITY_AUTO_TIMEFRAME_UNSUPPORTED')
    if len(bars)<15:
        raise ValueError('EQUITY_ATR_COVERAGE_UNAVAILABLE')
    bars=bars[-15:]
    last=bars[-1]['timestamp']
    if not 0<=cutoff-(last+60)<=120 or any(
            b['timestamp']!=last-60*(14-i) or not b['timestamp']+60<=b['observed_at']<=cutoff
            or b['received_at']>cutoff for i,b in enumerate(bars)):
        raise ValueError('EQUITY_ATR_COVERAGE_UNAVAILABLE')
    facts=[]
    by_name={r['name']:r for r in series}
    for rule in dsl.factor_requirements:
        matching=[r for r in by_name.get(rule.name,{}).get('items',[])
                  if r['timestamp']==last and last+60<=r['available_at']<=cutoff]
        proof=max(matching,key=lambda r:r['available_at']) if matching else None
        value=proof['value'] if proof else None
        facts.append({'name':rule.name,'period':'1m','value':value,
                      'required':rule.required,'satisfied':not rule.required or satisfied(rule,value),'snapshot':proof})
    regime=classify_regime(facts)
    ranges=[max(b['high']-b['low'],abs(b['high']-a['close']),abs(b['low']-a['close']))
            for a,b in zip(bars,bars[1:])]
    atr=sum(ranges)/14
    ready=all(f['satisfied'] for f in facts) and regime in dsl.regime_allow and dsl.direction!='observe' and atr>0
    return {'ready':ready,'regime':regime,'factors':facts,'atr':atr,'bar_at':last,'close':bars[-1]['close']}


def observed_signal_loss(signal):
    required=[f for f in signal['factors'] if f['required']]
    return bool(required and all(f['snapshot'] is not None and f['value'] is not None for f in required)
                and any(not f['satisfied'] for f in required))


def entry_intent(item,dsl,assets,limits,market,fx,spread,cost,signal,account,request_id,version,*,held=None):
    sign=1 if dsl.direction=='long' else -1
    leverage=min(dsl.holding_policy.leverage_cap,limits.max_leverage)
    if held:
        leverage=held['payload']['position']['leverage']
    if item['instrument_type']=='TOKENIZED_EQUITY':
        leverage=1
    if not limits.min_leverage <= leverage <= limits.max_leverage:
        raise ValueError("ACCOUNT_LEVERAGE_LIMIT")
    price=decimal(market['price'])
    fill=price+sign*(spread+price*decimal(cost['slippage']))
    fee=decimal(cost['fee_rate'])
    if fill<=0 or assets['equity'] is None or assets['cash'] is None or decimal(assets['equity'])<=0:
        raise ValueError('EQUITY_AUTO_CAPITAL_UNAVAILABLE')
    portion=min(decimal(dsl.management_rules.initial_position_portion),decimal(dsl.holding_policy.max_position_portion),
                decimal(limits.margin_per_entry))
    if held:
        ledger=held['payload']['fill_ledger']
        used=abs(decimal(ledger['quantity']))*decimal(ledger['avg_cost'])/leverage
        portion=min(decimal(dsl.management_rules.addition_portion),decimal(limits.margin_per_entry),
                    decimal(dsl.holding_policy.max_position_portion)-used/decimal(assets['equity']))
    usd=available_entry_margin(equity=assets['equity'],cash=assets['cash'],
        margin_used=assets['position_margin_usd'],entry_limit=decimal(assets['equity'])*portion,
        total_ratio=limits.margin_total,
        reserved_margin=sum((decimal(r['margin']) for r in assets['reservations']),decimal(0)))
    if usd<=0:
        raise ValueError('EQUITY_AUTO_CAPITAL_UNAVAILABLE')
    q=usd/(fill*fx*(decimal(1)/leverage+fee))
    meta=item['venue_metadata']
    if item['venue']=='hyperliquid' and meta.get('szDecimals') is not None:
        step=decimal(10)**(-int(meta['szDecimals']))
    elif item['venue']=='binance':
        filters=meta.get('filters',[])
        lot=next((f for f in filters if f['filterType']=='MARKET_LOT_SIZE' and decimal(f['stepSize'])>0),None)
        lot=lot or next((f for f in filters if f['filterType']=='LOT_SIZE'),None)
        if not lot:raise ValueError('EQUITY_QUANTITY_RULES_UNAVAILABLE')
        step=decimal(lot['stepSize'])
        q=min(q,decimal(lot['maxQty']))
    else:raise ValueError('EQUITY_QUANTITY_RULES_UNAVAILABLE')
    quantity=(q/step).to_integral_value(rounding=ROUND_DOWN)*step*sign
    shadow.quantity_valid(item,quantity)
    # Transfer volatility as a relative distance, not raw price units from
    # a differently quoted or denominated baseline.
    atr=decimal(signal['atr'])*price/decimal(signal['close']) if signal.get('close') else decimal(signal['atr'])
    stop=price-sign*atr*decimal(dsl.risk.stop_loss_atr)
    take=price+sign*atr*decimal(dsl.risk.take_profit_atr)
    if held:
        # The evaluated ADD policy recalculates ATR protection but never widens
        # the owned stop. The old protection stays in force until the fill.
        old_stop=decimal(held['payload']['position']['stop_loss'])
        stop=max(stop,old_stop) if sign>0 else min(stop,old_stop)
    from investment.risk import verify_exit_prices
    verify_exit_prices(sign,stop,take,fill,leverage=leverage,entry_limits=limits)
    return shadow.EquityShadowIntent(account_id=account,request_id=request_id,strategy_version_id=version,
           instrument_id=item['instrument_id'],quantity=float(quantity),leverage=leverage,
           stop_loss=float(stop),take_profit=float(take))


def record(connection,owner,account,item,identity,event,payload):
    now=int(time.time())
    return connection.execute(text("""
        INSERT INTO adaptive_engine_events(id,owner_id,account_id,symbol,event_type,target_type,target_id,
          event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,:event,'cycle',:target,:key,:now,:now,CAST(:payload AS json))
        ON CONFLICT(event_key) DO NOTHING
    """),{'id':str(uuid4()),'owner':owner,'account':account,'symbol':item['venue_symbol'],
          'event':event,'target':str(identity),'key':f'equity-cycle:{identity}:{event}','now':now,
          'payload':canonical_json({'market_type':'US_EQUITY','instrument_id':item['instrument_id'],**payload})}).rowcount==1


def run(owner,account,version,instrument,*,token_budget):
    cutoff=int(time.time())//60*60
    identity=uuid5(NAMESPACE_URL,f'omb:equity-cycle:{owner}:{account}:{version}:{instrument}:{cutoff}')
    with trading_write_engine().begin() as connection:
        account_row=shadow.account_lock(connection,owner,account)
        if account_row['is_active']!='true' or not shadow.auto_enabled(connection,account):
            return {'status':'DISABLED'}
        item=require_market_instrument('US_EQUITY',instrument,connection=connection)
        evidence,review,cost=shadow.approved(connection,owner,account,version,instrument)
        dsl=StrategyDSL.model_validate(evidence['definition'])
        plans=plans_for_account(connection,account)
        active=[p for p in plans if p['payload'].get('instrument_id')==instrument
                and p['state'] in shadow.ACTIVE+('RECONCILIATION_REQUIRED',)]
        held=active[0] if len(active)==1 and active[0]['state'] in ('POSITION_OPEN','POSITION_MANAGING') else None
        if active and (held is None or held['origin_strategy_version_id']!=version
                or held['payload'].get('pending_position_action') or held['payload'].get('pending_protection') or held['payload'].get('origin')!='AUTONOMOUS_SHADOW'):
            return {'status':'POSITION_EXISTS'}
        if dsl.signal_timeframe!='1m' or dsl.execution_timeframe!='1m' or any(r.period!='1m' for r in dsl.factor_requirements):
            return {'status':'UNAVAILABLE','reason':'EQUITY_AUTO_TIMEFRAME_UNSUPPORTED'}
        if not record(connection,owner,account,item,identity,'SHADOW_CYCLE_STARTED',{'cutoff':cutoff,'market_source':item['venue'],'strategy_version_id':version}):
            return {'status':'ALREADY_RECORDED'}
        now=int(time.time())
        assets=equity_shadow_assets(plans,account_row['initial_capital'],equity_marks(connection,plans,now),as_of=now)
        limits=configured_limits(connection,account,item['venue'],account_row['max_leverage'])
        portfolio = {k:assets[k] for k in ('currency','equity','cash','frozen_cash','positions','reservations',
                                           'position_margin_usd','pending_reserved_usd','status','blockers')}
        portfolio['observed_at'] = now
        capital = ('CAPITAL_GAP' if assets['status']!='available' else
                   'NO_FREE_CAPITAL' if decimal(assets['cash'])<=0 or decimal(assets['equity'])<=0 else 'AVAILABLE')
    outcome={'status':'WAIT'}
    usage, memory_status, run_ids = [], {}, []
    try:
        refs={k:cost[k] for k in ('reference_instrument_id','benchmark_instrument_id','crypto_reference_source','crypto_reference_symbol','roster_id') if cost.get(k)}
        baselines={k:evidence['report'].get(k) for k in ('baseline','benchmark_baseline')}
        baseline=baselines['baseline']
        if not baseline:
            raise ValueError('EQUITY_REPLAY_BASELINE_REVALIDATION_REQUIRED')
        data=read_equity_factor_evidence(owner,account,instrument,[r.name for r in dsl.factor_requirements],
                                         cutoff-3600,cutoff,expected_baselines=baselines,**refs)
        if any(data.get(k)!=v for k,v in baselines.items()):
            raise ValueError('EQUITY_BASELINE_MAPPING_CHANGED')
        repo=EquityRepository()
        bars=repo.bars(baseline['instrument_id'],cutoff-1800,cutoff,limit=30,known_at=cutoff)
        signal={**signal_facts(dsl,data['series'],bars,cutoff),'baseline':baseline}
        operation='OPEN'
        if held:
            if observed_signal_loss(signal) and dsl.management_rules.reduce_on_signal_loss and dsl.holding_policy.allow_reduce:
                operation='REDUCE'
            elif signal['ready'] and dsl.management_rules.add_on_new_signal:
                ledger=held['payload']['fill_ledger']
                if signal['bar_at']<=max(ledger['last_action_at'],held['payload'].get('last_add_signal_bar',0)):
                    outcome={'status':'WAIT','reason':'EQUITY_ADD_REQUIRES_NEW_SIGNAL_BAR'}
                    return outcome
                authorize_action(ledger,'ADD',version,held['payload']['holding_policy'],cutoff,entry_ready=True)
                operation='ADD'
            else:
                outcome={'status':'WAIT','reason':'EQUITY_MANAGEMENT_SIGNAL_NOT_READY','signal':signal}
                return outcome
        elif not signal['ready']:
            outcome={'status':'WAIT','reason':'EQUITY_SIGNAL_NOT_READY','signal':signal}
            return outcome
        market=equity_market_read(instrument,minutes=15)
        now=market['as_of']
        if (market['stale'] or not market['ticker'] or market['session']['session_status'] not in OPEN_SESSIONS
                or market.get('baseline')!=baseline or market.get('baseline_stale')
                or market_session('US_EQUITY',baseline['instrument_id'],signal['bar_at'],cutoff)['session_status'] not in OPEN_SESSIONS):
            raise ValueError('EQUITY_AUTO_MARKET_EVIDENCE_UNAVAILABLE')
        if operation!='REDUCE':
            shadow.strategy_basis_status(evidence['definition'],baseline,repo,now,cost.get('reference_instrument_id'))
        fx,spread,book=shadow.market_cost(item,repo,now)
        if operation=='REDUCE':
            fraction=dsl.management_rules.reduction_fraction
            qty=shadow.reduction_quantity(item,held['payload']['fill_ledger'],fraction)
            candidate={'action':'REDUCE','plan_id':held['id'],'revision':held['revision'],
                       'quantity':str(qty),'fraction':fraction}
        else:
            intent=entry_intent(item,dsl,assets,limits,market,fx,spread,cost,signal,account,identity,version,held=held)
            candidate={**intent.model_dump(mode='json'),'action':operation}
        envelope={'cycle_id':str(identity),'snapshot_id':str(identity),'execution_mode':'SHADOW',
                  'market_type':'US_EQUITY','instrument_id':instrument,'deadline':cutoff+60,
                  'market_asof':now,'source':item['venue'],'symbol':item['venue_symbol'],
                  'strategy_evidence':{version:{'definition_hash':evidence['definition_hash'],'evaluation_id':evidence['evaluation_id']}}}
        action={'OPEN':'PROPOSE_ENTRY','REDUCE':'PROPOSE_REDUCE','ADD':'PROPOSE_ADD'}[operation]
        facts={'snapshot_id':str(identity),'market_type':'US_EQUITY','instrument_id':instrument,
               'execution_mode':'SHADOW','strategy_version_id':version,'signal':signal,
               'portfolio':portfolio,'capital_status':capital,'account_risk_constraints':limits.model_dump(),
               'allowed_actions':['WAIT',action],
               'cost_basis':{'fee_rate':cost['fee_rate'],'slippage':cost['slippage'],'source':cost.get('cost_source'),
                             'half_spread':str(spread),'observed_at':book['observed_at'],'price_to_usd':str(fx)},
               'market':{'market_source':item['venue'],'instrument_type':item['instrument_type'],
                         'quote_currency':item['quote_currency'],'contract_multiplier':item['contract_multiplier'],
                         **{k:market.get(k) for k in ('as_of','observed_at','received_at','price','price_kind','session','basis','klines','metrics','orderbook','baseline','baseline_price','baseline_session')}},
               'candidate':candidate,'authority':'SHADOW_ONLY_CONFIRM_OR_WAIT'}
        analysis_memory=recall_equity_memory(owner,account,'analysis',instrument,as_of=now,training_cutoff=cutoff,limit=3)
        analysis,analysis_id=recorded_agent(owner,account,'analysis',envelope,{**facts,'memory':analysis_memory},
                                           EquityAnalysis,token_budget=token_budget//2)
        run_ids.append(analysis_id)
        usage.extend(memory_usage(analysis_memory,analysis,'analysis'))
        memory_status['analysis']=analysis_memory['status']
        if analysis.snapshot_id!=envelope['snapshot_id'] or analysis.assessment!='SUPPORT':
            outcome={'status':'WAIT','reason':'ANALYSIS_WAIT','analysis_run_id':analysis_id}
            return outcome
        memory=recall_equity_memory(owner,account,'decision',instrument,as_of=now,training_cutoff=cutoff,limit=3)
        decision,decision_id=recorded_agent(owner,account,'decision',envelope,{**facts,'analysis':analysis.model_dump(),'memory':memory},
                                           EquityDecision,token_budget=token_budget//2)
        run_ids.append(decision_id)
        usage.extend(memory_usage(memory,decision,'decision'))
        memory_status['decision']=memory['status']
        if decision.snapshot_id!=envelope['snapshot_id'] or decision.action!=action:
            outcome={'status':'WAIT','reason':'DECISION_WAIT','decision_run_id':decision_id}
            return outcome
        cycle={'cycle_id':str(identity),'deadline':envelope['deadline'],'evaluation_id':evidence['evaluation_id'],
               'definition_hash':evidence['definition_hash'],'review_id':review,'reference_price':market['price'],
               'analysis_run_id':analysis_id,'decision_run_id':decision_id,'signal':signal,'facts_hash':digest(facts)}
        if operation=='REDUCE':
            outcome={'status':'REDUCTION_QUEUED','plan':shadow.queue_auto_reduction(owner,account,held['id'],
                held['revision'],version,instrument,fraction,cycle)}
        elif operation=='ADD':
            outcome={'status':'ADDITION_QUEUED','plan':shadow.queue_auto_addition(owner,held['id'],held['revision'],intent,cycle)}
        else:
            outcome={'status':'PLAN_CREATED','plan':shadow.submit(owner,intent,cycle=cycle)}
        return outcome
    except (ValueError,HTTPException,SQLAlchemyError,ClickHouseError,RedisError,KeyError,OSError) as error:
        outcome={'status':'UNAVAILABLE','reason':str(error) if isinstance(error,ValueError) else type(error).__name__}
        if isinstance(error, CycleAgentFailure):
            run_ids.append(error.run_id)
            outcome['agent_error'] = error.reason
        return outcome
    finally:
        outcome.update(memory_usage=usage,memory_status=memory_status,strategy_version_id=version,cutoff=cutoff,
                       market_source=item['venue'], agent_run_ids=run_ids, portfolio_hash=digest(portfolio),
                       risk_policy_hash=digest(limits.model_dump()), capital_status=capital, orders_submitted=0)
        with trading_write_engine().begin() as connection:
            record(connection,owner,account,item,identity,'SHADOW_CYCLE_FINISHED',outcome)
