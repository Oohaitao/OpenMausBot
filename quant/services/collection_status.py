"""Project collection quality from persisted observations and original backfill records."""
import json
import time
from datetime import timezone

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.realtime_cache import COLLECTION_WORKER_KEY, read_cache
from services.canonical_market.source import get_primary_source


BACKFILL_TABLES = {'hyperliquid': 'hyperliquid_backfill_tasks', 'binance': 'binance_backfill_tasks'}
BACKFILL_RECORD_KIND = 'openmausbot_collection_v1'
BACKFILL_RECORD_PREFIX = '{"kind":"' + BACKFILL_RECORD_KIND + '",'
STREAMS = (
    ('klines', 'market_klines_1m', 'is_closed = 1 AND modulo(toUnixTimestamp64Milli(ts),60000) = 0'),
    ('flow', 'market_flow_1m', 'modulo(toUnixTimestamp64Milli(ts),60000) = 0 AND isFinite(taker_buy_volume) '
                               'AND isFinite(taker_sell_volume) AND taker_buy_volume >= 0 AND taker_sell_volume >= 0'),
    ('asset', 'market_asset_metrics', 'isNotNull(open_interest) OR isNotNull(funding_rate) OR isNotNull(mark_price)'),
    ('orderbook', 'market_orderbook_1m', 'sample_count > 0'),
)
DAY = 86400


def _epoch(value):
    return int(value.replace(tzinfo=value.tzinfo or timezone.utc).timestamp()) if value is not None else None


def _configuration(source, primary):
    watch_key = f'{primary}_selected_symbols'
    retention_key = f'{primary}_retention_days'
    available_key = f'{source}_available_symbols'
    with read_engine().connect() as connection:
        rows = connection.execute(text('''
            SELECT key, value FROM system_configs WHERE key IN (:watch_key, :retention_key, :available_key)
        '''), {'watch_key': watch_key, 'retention_key': retention_key, 'available_key': available_key}).mappings().all()
        tasks = connection.execute(text(f'''
            SELECT id, symbols, status, progress, created_at, updated_at, error_message
            FROM {BACKFILL_TABLES[source]} ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 12
        ''')).mappings().all()
    settings = {row.key: row.value for row in rows}
    watchlist = json.loads(settings[watch_key]) if watch_key in settings else []
    if not isinstance(watchlist, list) or any(not isinstance(symbol, str) for symbol in watchlist):
        raise ValueError('INVALID_PERSISTED_WATCHLIST')
    retention = settings.get(retention_key)
    retention_days = int(retention) if retention and retention.isdecimal() else 365
    history = []
    for task in tasks:
        data = {'id': task.id, 'symbols': task.symbols.split(',') if task.symbols else [], 'status': task.status,
                'progress': task.progress, 'created_at': _epoch(task.created_at), 'updated_at': _epoch(task.updated_at)}
        if task.error_message and task.error_message.startswith(BACKFILL_RECORD_PREFIX):
            record = json.loads(task.error_message)
            data.update(start=record['start'], end=record['end'], results=record.get('results', []),
                        current_symbol=record.get('current_symbol'), current_rows=record.get('current_rows'),
                        operation=record.get('operation'), retention_days=record.get('retention_days'),
                        cleaned_tables=record.get('cleaned_tables'), reason=record.get('reason'))
        history.append(data)
    available = json.loads(settings[available_key]) if settings.get(available_key) else []
    return watchlist, retention_days, [row['symbol'] for row in available], history


def _stream_summary(repository, key, table, condition, start, cutoff, now, watchlist):
    rows = repository.client.query(f'''
        SELECT symbol, intDiv(toUnixTimestamp(ts),86400) * 86400 AS day,
            count() AS records, argMax(source, ts) AS last_source, max(toUnixTimestamp(ts)) AS latest
        FROM {table} FINAL
        WHERE ({condition}) AND ts >= fromUnixTimestamp({{start:Int64}})
            AND ts < fromUnixTimestamp({{cutoff:Int64}})
        GROUP BY symbol, day ORDER BY symbol, day
    ''', parameters={'start': start, 'cutoff': cutoff}).named_results()
    symbols = {symbol: {'symbol': symbol, 'latest': None, 'records': 0, 'days': []} for symbol in watchlist}
    for row in rows:
        item = symbols.setdefault(row['symbol'], {'symbol': row['symbol'], 'latest': None, 'records': 0, 'days': []})
        item['records'] += row['records']
        item['latest'] = row['latest']
        item['source'] = row.get('last_source')
        item['days'].append({'day': row['day'], 'records': row['records']})
    latest = max((item['latest'] for item in symbols.values() if item['latest'] is not None), default=None)
    return {'id': key, 'latest': latest, 'age_seconds': now - latest if latest is not None else None,
            'records': sum(item['records'] for item in symbols.values()),
            'symbols': sorted(symbols.values(), key=lambda item: item['symbol'])}


def collection_status(source=None, days=7):
    now = int(time.time())
    cutoff = now // 60 * 60
    start = (cutoff - 1) // DAY * DAY - (days - 1) * DAY
    primary = get_primary_source()
    source = source or primary
    watchlist, retention_days, available, tasks = _configuration(source, primary)
    repository = MarketDataRepository(source=source)
    streams = [_stream_summary(repository, key, table, condition, start, cutoff, now, watchlist)
               for key, table, condition in STREAMS]
    heartbeat = read_cache(COLLECTION_WORKER_KEY)
    stream = read_cache(f'market:stream:mainnet:{source}') if heartbeat.get('source') == source and heartbeat.get('stream_running') else {}
    from services.collection_jobs import collection_runtime
    return {'source': source, 'primary_source': primary,
            'collection_runtime': collection_runtime('CRYPTO', heartbeat, now), 'environment': 'mainnet', 'as_of': now,
            'start': start, 'cutoff': cutoff, 'retention_days': retention_days, 'selected_symbols': watchlist,
            'available_symbols': available, 'streams': streams, 'backfill_tasks': tasks,
            'worker': read_cache(f'market:collector:mainnet:{source}') or None,
            'worker_heartbeat': heartbeat or None, 'stream_worker': stream or None}
