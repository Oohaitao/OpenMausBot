"""Classic bound-program research jobs and their original Alpha-X evidence."""
import hashlib
import json
import time
from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.factor_reads import factor_catalog, lock_factor_catalog
from services.market_regime_classifier import default_regime_config
from services.research_budget import check_budget
from services.research_classic_engine.decision import DecisionExecutor, validate_program
from services.research_classic_engine.engine import ProgramBacktestEngine
from services.research_classic_engine.execution_simulator import ExecutionSimulator
from services.research_classic_engine.market import ClassicMarket
from services.research_classic_engine.models import BacktestConfig, TriggerEvent
from services.research_classic_engine.virtual_account import VirtualAccount
from services.research_jobs import account_research_fenced, insert_job, require_research_dispatch_owner
from services.signal_workbench import _lock_catalog, replay_definitions
from services.signal_rules import DEFAULT_COOLDOWN_SECONDS
from services.strategy_schema import Strict


class ClassicRequest(Strict):
    account_id: int = Field(gt=0)
    binding_id: int = Field(gt=0)
    start_time_ms: int = Field(gt=0)
    end_time_ms: int = Field(gt=0)
    initial_balance: float = Field(gt=0, allow_inf_nan=False)
    slippage_percent: float = Field(ge=0, lt=100, allow_inf_nan=False)
    fee_rate: float = Field(ge=0, lt=100, allow_inf_nan=False)
    request_key: str = Field(min_length=1, max_length=120)


def _decoded(value):
    return json.loads(value) if isinstance(value, str) and value else value


def _timestamp(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).replace(tzinfo=None)


_BINDINGS = """
    FROM account_program_bindings b JOIN trading_programs p ON p.id=b.program_id
    WHERE b.account_id=:account AND p.user_id=:owner
      AND b.is_deleted IS NOT TRUE AND p.is_deleted IS NOT TRUE
"""
_RUNS = """
    FROM backtest_results r JOIN account_program_bindings b ON r.binding_id=b.id
    WHERE b.account_id=:account AND (r.user_id IS NULL OR r.user_id=:owner)
      AND r.backtest_type='program'
"""
_SUMMARY = """
    r.id,r.binding_id,r.start_time,r.end_time,r.status,r.error_message,
    COALESCE(r.exchange,'hyperliquid') AS exchange,r.initial_balance,r.final_equity,
    r.total_pnl,r.total_pnl_percent,r.max_drawdown,r.max_drawdown_percent,r.total_triggers,
    r.total_trades,r.winning_trades,r.losing_trades,r.win_rate,r.profit_factor,r.sharpe_ratio,
    r.created_at,r.completed_at,r.execution_time_ms
"""
_EVIDENCE = {'evidence_kind':'CLASSIC_PROGRAM_REPLAY','out_of_sample':False}


def classic_bindings(owner, account_id):
    with read_engine().connect() as conn:
        require_owned_account(account_id, owner, connection=conn)
        rows = conn.execute(text('SELECT b.id,p.name,p.id AS program_id,b.exchange,' +
             'b.scheduled_trigger_enabled,b.trigger_interval,b.signal_pool_ids ' + _BINDINGS +
             ' ORDER BY p.name,b.id'), {'owner':owner,'account':account_id}).mappings()
        return {'state':'AVAILABLE','items':[{**r, 'signal_pool_ids':_decoded(r['signal_pool_ids']) or []} for r in rows]}


def classic_history(owner, account_id, *, limit=25, offset=0):
    with read_engine().connect() as conn:
        require_owned_account(account_id, owner, connection=conn)
        params = {'owner':owner,'account':account_id,'limit':limit,'offset':offset}
        rows = conn.execute(text('SELECT '+_SUMMARY+_RUNS+' ORDER BY r.created_at DESC,r.id DESC LIMIT :limit OFFSET :offset'),
                            params).mappings()
        return {'state':'AVAILABLE','items':[{**r, **_EVIDENCE} for r in rows],
                'total':conn.execute(text('SELECT count(*) '+_RUNS), params).scalar_one()}


def classic_detail(owner, account_id, run_id, *, limit=100, offset=0):
    with read_engine().connect() as conn:
        require_owned_account(account_id, owner, connection=conn)
        params = {'owner':owner,'account':account_id,'run':run_id,'limit':limit,'offset':offset}
        row = conn.execute(text('SELECT '+_SUMMARY+', r.config,r.equity_curve '+_RUNS+' AND r.id=:run'),params).mappings().one_or_none()
        if row is None:
            raise HTTPException(404,'Classic backtest not found')
        logs = conn.execute(text('SELECT * FROM backtest_trigger_logs WHERE backtest_id=:run ORDER BY trigger_index,id LIMIT :limit OFFSET :offset'),params).mappings()
        items = [{**entry, **{k:_decoded(entry[k]) for k in ('decision_input','decision_output','data_queries','execution_logs')}} for entry in logs]
        return {'state':'AVAILABLE','item':{**row, **_EVIDENCE,'config':_decoded(row['config']),'equity_curve':_decoded(row['equity_curve'])},
                'items':items, 'total':conn.execute(text('SELECT count(*) FROM backtest_trigger_logs WHERE backtest_id=:run'),params).scalar_one()}


def _freeze(conn, owner, request):
    binding = conn.execute(text('SELECT b.*,p.name,p.code '+_BINDINGS+' AND b.id=:binding FOR SHARE OF b,p'),
            {'owner':owner,'account':request.account_id,'binding':request.binding_id}).mappings().one_or_none()
    if binding is None:
        raise ValueError('CLASSIC_PROGRAM_BINDING_NOT_FOUND')
    validate_program(binding['code'])
    _lock_catalog(conn)
    pools, symbols = [], set()
    source = binding['exchange'] or 'hyperliquid'
    for pool_id in _decoded(binding['signal_pool_ids']) or []:
        pool = conn.execute(text("""SELECT id,pool_name,symbols,signal_ids,logic,cooldown_seconds FROM signal_pools
            WHERE id=:id AND exchange='crypto' AND is_deleted IS NOT TRUE
              AND COALESCE(source_type,'market_signals')='market_signals'"""),{'id':pool_id,'source':source}).mappings().one_or_none()
        if not pool:
            raise ValueError('CLASSIC_MARKET_SIGNAL_POOL_UNAVAILABLE')
        ids = _decoded(pool['signal_ids']) or []
        members = conn.execute(text("""SELECT id,signal_name,trigger_condition FROM signal_definitions
            WHERE id=ANY(:ids) AND exchange='crypto' AND is_deleted IS NOT TRUE ORDER BY id"""),
                {'ids':ids, 'source':source}).mappings().all()
        if not members or set(ids) != {m['id'] for m in members}:
            raise ValueError('CLASSIC_SIGNAL_DEFINITION_MISSING')
        symbols.update(_decoded(pool['symbols']) or [])
        pools.append({'id':pool['id'],'name':pool['pool_name'],'logic':pool['logic'] or 'OR','cooldown_seconds':pool['cooldown_seconds'],
                      'definitions':[{**m,'trigger_condition':_decoded(m['trigger_condition'])} for m in members]})
    interval = binding['trigger_interval'] if binding['scheduled_trigger_enabled'] else None
    if (interval is not None and interval <= 0) or (not pools and not interval):
        raise ValueError('CLASSIC_TRIGGER_CONFIGURATION_REQUIRED')
    settings = _decoded(conn.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                    {'key':f'adaptive.research.v25.{request.account_id}'}).scalar_one_or_none()) or {}
    seconds = settings.get('max_runtime_seconds')
    if not settings.get('enabled') or not settings.get('python_enabled') or type(seconds) is not int or seconds < 1:
        raise ValueError('CLASSIC_RESEARCH_RUNTIME_NOT_CONFIGURED')
    fields = ','.join(vars(default_regime_config()))
    regime = conn.execute(text(f'SELECT {fields} FROM market_regime_configs WHERE is_default IS TRUE ORDER BY id LIMIT 1')).mappings().first()
    lock_factor_catalog(conn)
    factors = factor_catalog(owner, connection=conn)['factors']
    return {'effective_budget':{'max_runtime_seconds':seconds}, 'python_enabled':True,
            'code':binding['code'],'code_sha256':hashlib.sha256(binding['code'].encode()).hexdigest(),
            'program_id':binding['program_id'],'name':binding['name'],'exchange':source,
            'symbols':sorted(symbols) or ['BTC'], 'signal_pools':pools,'scheduled_interval_sec':interval,
            'regime': dict(regime) if regime else None,'factor_definitions':{f['name']:f for f in factors}}


def submit_classic(owner, payload, *, origin=None):
    require_research_dispatch_owner()
    intent = payload.model_dump(exclude={'request_key'})
    intent_hash = digest(intent)
    key = 'omb:classic:' + payload.request_key
    with strategy_write_engine().begin() as conn:
        require_owned_account(payload.account_id, owner, connection=conn)
        conn.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:key,0))'),{'key':f'{owner}:{key}'})
        existing = conn.execute(text('SELECT id,state,result FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND idempotency_key=:key'),
                                {'owner':owner,'key':key}).mappings().one_or_none()
        if existing:
            if existing['result'].get('intent_hash') != intent_hash or existing['result'].get('bot_origin') != origin:
                raise ValueError('RESEARCH_REQUEST_CONFLICT')
            return {'state':existing['state'],'job_id':existing['id']}
        if account_research_fenced(conn, payload.account_id):
            raise ValueError('RESEARCH_ACCOUNT_FENCED')
        end_ms = min(payload.end_time_ms, int(time.time()*1000))
        if end_ms <= payload.start_time_ms:
            raise ValueError('CLASSIC_BACKTEST_WINDOW_INVALID')
        snapshot = _freeze(conn, owner, payload)
        result = {'dispatcher':'openmausbot','operation':'CLASSIC_PROGRAM_REPLAY','phase':'QUEUED',
                  'intent_hash':intent_hash,'configuration_snapshot':snapshot,'bot_origin':origin}
        inputs = {**intent,'end_time_ms':end_ms, 'market_source':snapshot['exchange']}
        job_id = insert_job(conn, owner, payload.account_id, 'VALIDATION', inputs, result, key)
    return {'state':'REQUESTED','job_id':job_id}


def _events(config, pools, market):
    events = []
    for pool in pools:
        definitions = [(m['id'],m['trigger_condition']) for m in pool['definitions']]
        by_id = {m['id']:m for m in pool['definitions']}
        for symbol in config.symbols:
            check_budget()
            values = SimpleNamespace(symbol=symbol, source=config.exchange,
                                     start=(config.start_time_ms + 999)//1000,end=config.end_time_ms//1000)
            replay = replay_definitions(values, pool['logic'], definitions,
                                        cooldown_seconds=pool.get('cooldown_seconds', DEFAULT_COOLDOWN_SECONDS))
            if replay['state'] != 'AVAILABLE':
                raise ValueError('CLASSIC_SIGNAL_HISTORY_UNAVAILABLE')
            for item in replay['items']:
                market.set_current_time(item['time'] * 1000)
                matches = []
                for match in item['matches']:
                    member = by_id[match['signal_id']]
                    observation = match['value']
                    matches.append({**member['trigger_condition'], **match, 'signal_name':member['signal_name'],
                                    **(observation if isinstance(observation,dict) else {})})
                events.append(TriggerEvent(market.current_time_ms, 'signal',symbol,pool['id'],pool['name'],
                                           pool['logic'],matches,market.get_regime(symbol,'5m')))
    return sorted(events,key=lambda event:event.timestamp)


def execute_classic(job):
    start = time.monotonic()
    request, snapshot = job['request'], job['result']['configuration_snapshot']
    config = BacktestConfig(code=snapshot['code'],signal_pool_ids=[p['id'] for p in snapshot['signal_pools']],
        symbols=snapshot['symbols'], scheduled_interval_sec=snapshot['scheduled_interval_sec'], exchange=snapshot['exchange'],
        **{k:request[k] for k in ('start_time_ms','end_time_ms','initial_balance','slippage_percent','fee_rate')})
    validate_program(config.code)
    engine = ProgramBacktestEngine()
    account = VirtualAccount(config.initial_balance)
    simulator = ExecutionSimulator(slippage_percent=config.slippage_percent, fee_rate=config.fee_rate)
    trades, curve, triggers, logs = [], [], [], []
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as conn:
        require_owned_account(job['account_id'], job['owner_id'], connection=conn)
        market = ClassicMarket(conn, job['owner_id'], snapshot)
        executor = DecisionExecutor(market)
        signals = _events(config, snapshot['signal_pools'], market)
        for step in engine.events(config, signals, account, simulator, market, executor):
            trigger = step.trigger
            triggers.append(trigger)
            for trade in step.tp_sl_trades:
                trades.append(trade)
                curve.append({'timestamp':trade.exit_timestamp,'equity':trade.equity_after,'balance':account.balance,'trigger_type':trade.exit_reason})
                logs.append({'trigger_type':trade.exit_reason, 'trigger_time':_timestamp(trade.exit_timestamp),
                    'symbol':trade.symbol,'decision_action':'close','decision_symbol':trade.symbol,'decision_side':trade.side,
                    'decision_size':trade.size,'decision_reason':trade.reason,'entry_price':trade.entry_price,'exit_price':trade.exit_price,
                    'pnl':0,'fee':trade.fee,'unrealized_pnl':0,'realized_pnl':trade.pnl,'equity_before':step.equity_before,
                    'equity_after':trade.equity_after, 'decision_input':{'trigger':trade.exit_reason.upper(),
                        'entry_price':trade.entry_price,'exit_price':trade.exit_price}})
            trade = step.trade
            if trade:
                trades.append(trade)
            curve.append({'timestamp':trigger.timestamp,'equity':step.equity_after,'balance':account.balance,'trigger_type':trigger.trigger_type})
            result = step.executor_result
            decision = result.decision
            logs.append({'trigger_type':trigger.trigger_type,'trigger_time':_timestamp(trigger.timestamp),'symbol':step.trigger_symbol,
                'decision_action':decision.operation if decision else 'hold','decision_symbol':(decision.symbol if decision else '') or step.trigger_symbol,
                'decision_side':trade.side if trade else None,'decision_size':trade.size if trade else None,'decision_reason':decision.reason if decision else '',
                'entry_price':trade.entry_price if trade else step.prices.get(step.trigger_symbol),'pnl':0,'fee':trade.fee if trade else 0,
                'unrealized_pnl':step.unrealized_pnl,'realized_pnl':trade.pnl if trade and trade.operation=='close' else 0,
                'equity_before':step.equity_before,'equity_after':step.equity_after,'decision_input':{
                    'balance':step.balance_before,'equity':step.equity_after_tp_sl,'used_margin':step.used_margin_before,
                    'margin_usage_percent':step.margin_usage_percent_before,'trigger_type':trigger.trigger_type,'trigger_symbol':step.trigger_symbol,
                    'prices':step.prices,'positions':step.positions_before,'signal_pool_name':trigger.pool_name or '',
                    'pool_logic':trigger.pool_logic or 'OR','triggered_signals':trigger.triggered_signals,'trigger_market_regime':trigger.market_regime},
                'decision_output':decision.to_dict() if decision else None,'data_queries':step.data_queries or None,
                'execution_error':result.error,'execution_logs':result.logs or None})
    if not triggers:
        raise ValueError('CLASSIC_NO_TRIGGER_EVENTS')
    report = engine._calculate_result(trades, curve, triggers, account, config)
    metrics = {k:getattr(report,k) for k in ('total_pnl','total_pnl_percent','max_drawdown','max_drawdown_percent','total_triggers',
        'total_trades','winning_trades','losing_trades','win_rate','profit_factor','sharpe_ratio')}
    return {'metrics':{**metrics,'final_equity':account.equity},'logs':logs,'curve':curve,
            'elapsed':int((time.monotonic()-start)*1000),'decision_errors':sum(bool(row.get('execution_error')) for row in logs)}


def persist_classic(connection, job, calculation):
    """Called inside the lease-checked transaction that also finalizes the research job."""
    snap = job['result']['configuration_snapshot']
    req = job['request']
    config = {**_EVIDENCE, 'signal_pool_ids':[p['id'] for p in snap['signal_pools']],
              'symbols':snap['symbols'],'scheduled_interval_sec':snap['scheduled_interval_sec'],
              'slippage_percent':req['slippage_percent'],'fee_rate':req['fee_rate'],
              'program_id':snap['program_id'],'program_sha256':snap['code_sha256'],
              'research_job_id':job['id'],'market_data_source':'canonical_closed_bars_and_mark_price',
              'signal_replay':'native_market_signal_pool','decision_errors':calculation['decision_errors']}
    metrics = calculation['metrics']
    fields = ','.join(metrics)
    placeholders = ','.join(':'+name for name in metrics)
    run_id = connection.execute(text(f"""
        INSERT INTO backtest_results (backtest_type,binding_id,user_id,exchange,config,start_time,end_time,
            initial_balance,{fields},equity_curve,execution_time_ms,status,completed_at)
        VALUES ('program',:binding,:owner,:source,:config,:start,:end,:initial,{placeholders},
            :curve,:elapsed,'completed',CURRENT_TIMESTAMP) RETURNING id"""),
        {**metrics,'binding':req['binding_id'],'owner':job['owner_id'],'source':snap['exchange'],
        'config':canonical_json(config),'start':_timestamp(req['start_time_ms']),'end':_timestamp(req['end_time_ms']),
        'initial':req['initial_balance'],'curve':canonical_json(calculation['curve']),'elapsed':calculation['elapsed']}).scalar_one()
    log_fields = ('trigger_type','trigger_time','symbol','decision_action','decision_symbol','decision_side',
        'decision_size','decision_reason','entry_price','exit_price','pnl','fee','unrealized_pnl','realized_pnl',
        'equity_before','equity_after','decision_input','decision_output','data_queries','execution_logs','execution_error')
    insert = text(f"""INSERT INTO backtest_trigger_logs (backtest_id,trigger_index,decision_type,{','.join(log_fields)})
                      VALUES (:run,:index,'program',{','.join(':'+k for k in log_fields)})""")
    chunk = []
    for index, item in enumerate(calculation['logs']):
        row = {k:item.get(k) for k in log_fields}
        for key in ('decision_input','decision_output','data_queries','execution_logs'):
            if row[key] is not None:
                row[key] = canonical_json(row[key])
        chunk.append({**row,'run':run_id,'index':index})
        if len(chunk) >= 250:
            connection.execute(insert,chunk)
            chunk.clear()
    if chunk:
        connection.execute(insert,chunk)
    return {**_EVIDENCE, 'run_id':run_id, **metrics,'decision_errors':calculation['decision_errors'],
            'orders_submitted':0}
