"""Private native quant routes for stored news and market signals."""
import json
import time
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, Header, Query
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.news_factor_evidence import news_factor_asof
from services.news_market_context import load_market_context
from services.news_publication import CLASSIFIER_NAMESPACE, DigestRequest, NAMESPACE, queue_digest
from services.news_schedules import MacroScheduleWrite, read_macro_schedule, save_macro_schedule
from services.signal_runtime import read_states
from services.signal_workbench import DeleteSignalRecord, Period, PoolWrite, ReplayRequest, SignalWrite
from services.signal_workbench import analyze, delete_record, replay, save_pool, save_signal
from services.wallet_signal_runtime import wallet_status


router = APIRouter()
Venue = Literal['hyperliquid', 'binance']
Symbol = Annotated[str, Query(min_length=1, max_length=20, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')]
Identity = Annotated[int, Header(gt=0, le=2147483647)]
Account = Annotated[int, Query(gt=0, le=2147483647)]


def utc_iso(value):
    return value.replace(tzinfo=value.tzinfo or timezone.utc).isoformat() if value is not None else None


def decode_row(row, objects=(), arrays=(), timestamps=()):
    result = dict(row)
    for key in (*objects, *arrays):
        value = result[key]
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                value = value if key == 'market_regime' else None
        if key in arrays and not isinstance(value, list):
            value = []
        if key in ('trigger_condition', 'source_config') and not isinstance(value, dict):
            value = {}
        result[key] = value
    for key in timestamps:
        result[key] = utc_iso(result[key])
    return result


@router.get('/news/articles')
def articles(symbol: Symbol | None = None, source: Annotated[str | None, Query(max_length=255)] = None,
             sentiment: Literal['bullish', 'bearish', 'neutral'] | None = None,
             hours: Annotated[int, Query(ge=1, le=168)] = 24,
             offset: Annotated[int, Query(ge=0, le=10000)] = 0,
             limit: Annotated[int, Query(ge=1, le=50)] = 20):
    end = datetime.now(timezone.utc).replace(tzinfo=None)
    filters = ['published_at >= :start', 'published_at <= :end']
    values = {'start': end - timedelta(hours=hours), 'end': end, 'offset': offset, 'limit': limit + 1}
    if symbol:
        filters.append("(POSITION(:symbol_key IN symbols) > 0 OR POSITION('\"_MACRO\"' IN symbols) > 0)")
        values['symbol_key'] = json.dumps(symbol.upper())
    if source:
        filters.append('source_domain = :source')
        values['source'] = source
    if sentiment:
        filters.append('sentiment = :sentiment')
        values['sentiment'] = sentiment
    condition = ' AND '.join(filters)
    with read_engine().connect() as connection:
        rows = connection.execute(text(f'''
            SELECT id, source_domain, source_url, title, summary, published_at, symbols, sentiment,
                   sentiment_source, ai_summary, relevance_score
            FROM news_articles WHERE {condition}
            ORDER BY published_at DESC, id DESC LIMIT :limit OFFSET :offset
        '''), values).mappings().all()
    items = [decode_row(row, arrays=('symbols',), timestamps=('published_at',)) for row in rows[:limit]]
    return {'items': items, 'offset': offset, 'has_more': len(rows) > limit}


@router.get('/news/market-context')
def market_context(symbol: Symbol, source: Venue, hours: Annotated[int, Query(ge=1, le=168)] = 24):
    return load_market_context(symbol, source, hours)


@router.post('/signals/definition')
def signal_definition(request: SignalWrite):
    try:
        return save_signal(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/pool')
def signal_pool(request: PoolWrite):
    try:
        return save_pool(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/delete')
def delete_signal(request: DeleteSignalRecord):
    try:
        return delete_record(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/replay')
def signal_replay(request: ReplayRequest):
    try:
        return replay(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.get('/signals/analysis')
def signal_analysis(metric: Annotated[str, Query(min_length=1, max_length=100)],
                    symbol: Symbol, source: Venue, period: Period,
                    start: Annotated[int, Query(gt=0)], end: Annotated[int, Query(gt=0)]):
    try:
        return analyze(metric, symbol, source, period, start, end)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.get('/news/macro')
def macro(account_id: Account, x_quant_user_id: Identity, symbol: Symbol | None = None,
          limit: Annotated[int, Query(ge=1, le=30)] = 10):
    now = int(time.time())
    with read_engine().connect() as connection:
        require_owned_account(account_id, x_quant_user_id, connection=connection)
        digests = connection.execute(text('''
            SELECT id, news_agent_run_id, evidence_hash, content_hash, window_start, window_end,
                   available_at, summary, facts, source_refs
            FROM macro_digest_versions WHERE owner_id = :owner AND available_at <= :now
            ORDER BY available_at DESC, window_end DESC, id DESC LIMIT :limit
        '''), {'owner': x_quant_user_id, 'now': now, 'limit': limit}).mappings().all()
        definitions = connection.execute(text('''
            SELECT name, description FROM news_factor_definitions
            WHERE owner_id = :owner AND active ORDER BY name
        '''), {'owner': x_quant_user_id}).all()
        factors = []
        for definition in definitions:
            latest = news_factor_asof(connection, x_quant_user_id, definition.name, now)
            if latest is not None:
                factors.append({**latest, 'description': definition.description, 'expired': latest['expires_at'] <= now})
    items = [dict(row) for row in digests]
    if symbol:
        wanted = {symbol.upper(), '_MACRO'}
        for item in items:
            item['facts'] = [fact for fact in item['facts']
                             if not fact.get('symbols') or wanted.intersection(fact['symbols'])]
    return {'items': items, 'factors': factors}


@router.post('/news/macro')
def request_macro(request: DigestRequest, x_quant_user_id: Identity):
    return queue_digest(x_quant_user_id, request.account_id, request.hours, request.retry_job_id)


@router.get('/news/macro-schedule')
def macro_schedule(account_id: Account, x_quant_user_id: Identity):
    return read_macro_schedule(x_quant_user_id, account_id)


@router.post('/news/macro-schedule')
def configure_macro_schedule(request: MacroScheduleWrite, x_quant_user_id: Identity):
    return save_macro_schedule(x_quant_user_id, request)


@router.get('/news/macro-jobs')
def macro_jobs(account_id: Account, x_quant_user_id: Identity):
    with read_engine().connect() as connection:
        require_owned_account(account_id, x_quant_user_id, connection=connection)
        rows = connection.execute(text('''
            SELECT id, state, error_code, created_at, finished_at, result ->> 'digest_id' AS digest_id
            FROM ecosystem_agent_jobs
            WHERE owner_id = :owner AND account_id = :account AND agent_key = 'news'
              AND idempotency_key LIKE :prefix AND idempotency_key NOT LIKE :classifier
              ORDER BY created_at DESC, id DESC LIMIT 20
        '''), {'owner': x_quant_user_id, 'account': account_id, 'prefix': NAMESPACE + '%',
               'classifier': CLASSIFIER_NAMESPACE + '%'}).mappings().all()
    return {'items': [dict(row) for row in rows]}


@router.get('/signals/catalog')
def signal_catalog():
    with read_engine().connect() as connection:
        definitions = connection.execute(text('''
            SELECT id, signal_name, description, trigger_condition, COALESCE(enabled, true) AS enabled,
                   exchange, updated_at
            FROM signal_definitions WHERE NOT is_deleted ORDER BY id DESC
        ''')).mappings().all()
        pools = connection.execute(text('''
            SELECT id, pool_name, signal_ids, symbols, COALESCE(logic, 'OR') AS logic,
                   COALESCE(enabled, true) AS enabled, exchange, source_type, source_config
            FROM signal_pools WHERE NOT is_deleted ORDER BY id DESC
        ''')).mappings().all()
    return {
        'signals': [decode_row(row, objects=('trigger_condition',), timestamps=('updated_at',)) for row in definitions],
        'pools': [decode_row(row, objects=('source_config',), arrays=('signal_ids', 'symbols')) for row in pools],
    }


@router.get('/signals/states')
def signal_states(source: Venue):
    return read_states(source)


@router.get('/signals/wallet-status')
def wallet_tracking_status():
    return wallet_status()


@router.get('/signals/history')
def signal_history(symbol: Symbol | None = None, source: Venue | None = None,
                   pool_id: Annotated[int | None, Query(gt=0)] = None,
                   offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                   limit: Annotated[int, Query(ge=1, le=100)] = 30):
    filters = ['true']
    values = {'offset': offset, 'limit': limit + 1}
    if symbol:
        filters.append('l.symbol = :symbol')
        values['symbol'] = symbol.upper()
    if source:
        filters.append('COALESCE(d.exchange, p.exchange) = :source')
        values['source'] = source
    if pool_id is not None:
        filters.append('l.pool_id = :pool_id')
        values['pool_id'] = pool_id
    condition = ' AND '.join(filters)
    with read_engine().connect() as connection:
        rows = connection.execute(text(f'''
            SELECT l.id, l.signal_id, l.pool_id, l.symbol, l.trigger_value, l.triggered_at, l.market_regime,
                   d.signal_name, p.pool_name, COALESCE(d.exchange, p.exchange) AS exchange
            FROM signal_trigger_logs l LEFT JOIN signal_definitions d ON d.id = l.signal_id
            LEFT JOIN signal_pools p ON p.id = l.pool_id WHERE {condition}
            ORDER BY l.triggered_at DESC NULLS LAST, l.id DESC LIMIT :limit OFFSET :offset
        '''), values).mappings().all()
    items = [decode_row(row, objects=('trigger_value', 'market_regime'), timestamps=('triggered_at',)) for row in rows[:limit]]
    return {'items': items, 'offset': offset, 'has_more': len(rows) > limit}


@router.get('/signals/statistics')
def signal_statistics(source:Venue,symbol:Symbol|None=None,
                      pool_id:Annotated[int|None,Query(gt=0)]=None,
                      signal_id:Annotated[int|None,Query(gt=0)]=None):
    end=datetime.now(timezone.utc).replace(tzinfo=None)
    start=(end-timedelta(days=6)).replace(hour=0,minute=0,second=0,microsecond=0)
    with read_engine().connect() as connection:
        records=connection.execute(text('''
            SELECT date_trunc('day',l.triggered_at) AS day,count(*) AS count,
              sum(CASE WHEN jsonb_typeof(l.trigger_value::jsonb->'confidence')='number' THEN
                       CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric BETWEEN 0 AND 100 THEN
                         CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric<=1
                            THEN (l.trigger_value::jsonb->>'confidence')::numeric*100
                            ELSE (l.trigger_value::jsonb->>'confidence')::numeric END END END) AS confidence_sum,
              count(CASE WHEN jsonb_typeof(l.trigger_value::jsonb->'confidence')='number' THEN
                    CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric BETWEEN 0 AND 100 THEN 1 END END) AS valid_confidence_count
            FROM signal_trigger_logs l
            LEFT JOIN signal_definitions d ON d.id=l.signal_id
            LEFT JOIN signal_pools p ON p.id=l.pool_id
            WHERE COALESCE(d.exchange,p.exchange)=:source AND l.triggered_at>=:start AND l.triggered_at<=:end
              AND (CAST(:symbol AS text) IS NULL OR l.symbol=:symbol)
              AND (CAST(:pool AS integer) IS NULL OR l.pool_id=:pool)
              AND (CAST(:signal AS integer) IS NULL OR l.signal_id=:signal)
            GROUP BY 1 ORDER BY 1
        '''),{'source':source,'symbol':symbol.upper() if symbol else None,'pool':pool_id,'signal':signal_id,
              'start':start,'end':end}).mappings().all()
    by_day={r['day'].date():r for r in records}
    days=[(start+timedelta(days=i)).date() for i in range(7)]
    count=sum(r['valid_confidence_count'] for r in records)
    return {'items':[{'day':day.isoformat(),'count':by_day[day]['count'] if day in by_day else 0} for day in days],
            'total':sum(r['count'] for r in records),'confidence_samples':count,
            'average_confidence':float(sum(r['confidence_sum'] or 0 for r in records)/count) if count else None,
            'average_forward_return':None,'source':'stored_trigger_logs','timezone':'UTC'}


@router.get('/signals/account-bindings')
def signal_account_bindings(x_quant_user_id:Identity,source:Venue):
    with read_engine().connect() as connection:
        rows=connection.execute(text('''
            SELECT a.id AS account_id,a.name,c.signal_pool_id,c.signal_pool_ids,c.price_threshold,
                   c.trigger_interval,c.scheduled_trigger_enabled,c.enabled
            FROM accounts a JOIN account_strategy_configs c ON c.account_id=a.id
            JOIN users u ON u.id=a.user_id
            WHERE a.user_id=:owner AND NOT a.is_deleted AND u.is_active='true' AND c.exchange=:source
            ORDER BY a.id
        '''),{'owner':x_quant_user_id,'source':source}).mappings().all()
    items=[]
    for row in rows:
        item=decode_row(row,arrays=('signal_pool_ids',))
        if item['signal_pool_id'] is not None and item['signal_pool_id'] not in item['signal_pool_ids']:
            item['signal_pool_ids'].append(item['signal_pool_id'])
        items.append(item)
    return {'items':items,'execution_owner':'Alpha-X Classic'}


from services.assistant_reports import ReportRequest,DraftRequest,queue_report,report_history,legacy_history,preview_draft,save_draft


@router.post('/assistant/report')
def assistant_report(request:ReportRequest,x_quant_user_id:Identity):
    return queue_report(x_quant_user_id,request)


@router.get('/assistant/reports')
def assistant_reports(account_id:Account,x_quant_user_id:Identity,kind:Literal['signal','attribution']):
    return report_history(x_quant_user_id,account_id,kind)


@router.get('/assistant/legacy')
def assistant_legacy(x_quant_user_id:Identity,kind:Literal['signal','attribution'],conversation:Annotated[int|None,Query(gt=0)]=None):
    return legacy_history(x_quant_user_id,kind,conversation)


@router.post('/assistant/draft-preview')
def assistant_preview(request:DraftRequest,x_quant_user_id:Identity):
    return preview_draft(x_quant_user_id,request)


@router.post('/assistant/draft-save')
def assistant_save(request:DraftRequest,x_quant_user_id:Identity):
    return save_draft(x_quant_user_id,request)
