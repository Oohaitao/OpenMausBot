"""Run Bot-requested historical collection using Alpha-X's original venue job tables."""
import json
import logging
import time
from contextlib import contextmanager
from decimal import InvalidOperation

from clickhouse_connect.driver.exceptions import ClickHouseError
from requests.exceptions import RequestException
from sqlalchemy import text

from database.connection import collection_write_engine
from services.canonical_market.ingestion import BinanceMarketIngestion, CanonicalMarketIngestion
from services.canonical_market.public_exchange import BinancePublic, HyperliquidPublic
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.source import get_primary_source
from services.collection_status import BACKFILL_RECORD_KIND, BACKFILL_RECORD_PREFIX, BACKFILL_TABLES


log = logging.getLogger(__name__)
BACKFILL_LOCK = {'hyperliquid': 728038104, 'binance': 728038105}
EXPECTED_COLLECTOR_ERRORS = (ClickHouseError, RequestException, InvalidOperation, KeyError, IndexError, TypeError, ValueError)


@contextmanager
def collection_lock(source):
    lookup = {'lock': BACKFILL_LOCK[source]}
    with collection_write_engine().connect().execution_options(isolation_level='AUTOCOMMIT') as connection:
        locked = connection.execute(text('SELECT pg_try_advisory_lock(:lock)'), lookup).scalar_one()
        try:
            yield locked
        finally:
            if locked:
                connection.execute(text('SELECT pg_advisory_unlock(:lock)'), lookup)


@contextmanager
def primary_writer(source):
    # Share the switch lock only during the write, never during an exchange request.
    with collection_write_engine().begin() as connection:
        connection.execute(text('SELECT pg_advisory_xact_lock_shared(:lock)'), {'lock': BACKFILL_LOCK[source] + 10})
        if (_config_value(connection, 'primary_market_source') or 'hyperliquid') != source:
            raise ValueError('PRIMARY_MARKET_SOURCE_CHANGED')
        yield


def _encode(record):
    return json.dumps({'kind': BACKFILL_RECORD_KIND, **record}, separators=(',', ':'), allow_nan=False)


def _config_value(connection, key):
    return connection.execute(text('SELECT value FROM system_configs WHERE key = :key'), {'key': key}).scalar_one_or_none()


def _set_config(connection, key, value):
    connection.execute(text('''
        INSERT INTO system_configs (key, value) VALUES (:key, :value)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    '''), {'key': key, 'value': value})


def collection_enabled(connection, market_type):
    return _config_value(connection, f'collection_enabled:{market_type}') != 'false'


def collection_controls():
    from database.connection import read_engine
    with read_engine().connect() as connection:
        return {market: collection_enabled(connection, market) for market in ('CRYPTO', 'US_EQUITY')}


def set_collection_enabled(market_type, enabled):
    with collection_write_engine().begin() as connection:
        _set_config(connection, f'collection_enabled:{market_type}', 'true' if enabled else 'false')
    return {'state': 'SAVED', 'market_type': market_type, 'enabled': enabled}


def collection_runtime(market_type, heartbeat, now):
    enabled = collection_controls()[market_type]
    observed = heartbeat.get('observed_at', 0)
    state = (heartbeat.get('collection_states') or {}).get(market_type)
    if not observed or now - observed > 30:
        state = 'UNAVAILABLE'
    elif state is None or (enabled and state in ('PAUSED', 'PAUSING')) or (not enabled and state not in ('PAUSED', 'PAUSING')):
        state = 'STARTING' if enabled else 'PAUSING'
    return {'enabled': enabled, 'state': state, 'observed_at': observed or None}


def refresh_market_symbols(source):
    client = BinancePublic() if source == 'binance' else HyperliquidPublic()
    symbols = client.available_symbols()
    if not symbols:
        return {'state': 'UNAVAILABLE', 'reason': 'MARKET_SYMBOLS_UNAVAILABLE'}
    rows = [{'symbol': symbol, 'name': remote, 'type': 'hip3' if remote.startswith('xyz:') else None}
            for symbol, remote in sorted(symbols.items())]
    with collection_write_engine().begin() as connection:
        _set_config(connection, f'{source}_available_symbols', json.dumps(rows, ensure_ascii=False))
    return {'state': 'SAVED', 'symbols': [row['symbol'] for row in rows]}


def save_collection_config(source, symbols, retention_days, make_primary):
    symbols = list(dict.fromkeys(symbols))
    with collection_write_engine().begin() as connection:
        for lock in BACKFILL_LOCK.values():
            connection.execute(text('SELECT pg_advisory_xact_lock(:lock)'), {'lock': lock + 10})
        available = _config_value(connection, f'{source}_available_symbols')
        known = {row['symbol'] for row in json.loads(available)} if available else set()
        primary = _config_value(connection, 'primary_market_source') or 'hyperliquid'
        if not make_primary and primary != source:
            return {'state': 'UNAVAILABLE', 'reason': 'PRIMARY_MARKET_SOURCE_MISMATCH'}
        selected = set(configured_symbols(connection, primary))
        if not make_primary and set(symbols) - (known | selected):
            return {'state': 'UNAVAILABLE', 'reason': 'COLLECTION_SYMBOLS_UNKNOWN'}
        if make_primary and primary != source:
            for table in BACKFILL_TABLES.values():
                active = connection.execute(text(
                    f"SELECT EXISTS(SELECT 1 FROM {table} WHERE status IN ('pending', 'running'))"
                )).scalar_one()
                if active:
                    return {'state': 'UNAVAILABLE', 'reason': 'BACKFILL_IN_PROGRESS'}
            # A switch changes the writer, not the assets or their retention period.
            _set_config(connection, f'{source}_selected_symbols', json.dumps(configured_symbols(connection, primary)))
            _set_config(connection, f'{source}_retention_days', _config_value(connection, f'{primary}_retention_days') or '365')
            _set_config(connection, 'primary_market_source', source)
        if not make_primary:
            _set_config(connection, f'{source}_selected_symbols', json.dumps(symbols))
            _set_config(connection, f'{source}_retention_days', str(retention_days))
    return {'state': 'SAVED', 'primary_source': source if make_primary else primary}


def configured_symbols(connection, source):
    raw = _config_value(connection, f'{source}_selected_symbols')
    if raw is None:
        return []
    symbols = json.loads(raw)
    if not isinstance(symbols, list) or len(symbols) > 10 or any(not isinstance(symbol, str) or not symbol for symbol in symbols):
        raise ValueError('INVALID_PERSISTED_WATCHLIST')
    return list(dict.fromkeys(symbols))


def collector_for(connection, source):
    repo = MarketDataRepository(source=source, write_guard=primary_writer)
    if source == 'binance':
        return BinanceMarketIngestion(repository=repo)
    raw = _config_value(connection, 'hyperliquid_available_symbols')
    symbols = json.loads(raw) if raw else []
    hip3 = {item['symbol'].split(':', 1)[-1].upper(): 'xyz:' + item['symbol'].split(':', 1)[-1].upper()
            for item in symbols if isinstance(item, dict) and item.get('type', item.get('category')) == 'hip3'}
    return CanonicalMarketIngestion(client=HyperliquidPublic(hip3), repository=repo)


def enqueue_backfill(source, days):
    end = int(time.time()) // 60 * 60
    start = end - (min(days * 1440, 5000) if source == 'hyperliquid' else days * 1440) * 60
    return _enqueue(source, {'start': start, 'end': end})


def enqueue_recent_collection(source):
    end = int(time.time()) // 60 * 60
    return _enqueue(source, {'operation': 'recent', 'start': end - 300, 'end': end})


def enqueue_retention_cleanup(source, expected_days):
    return _enqueue(source, {'operation': 'retention', 'retention_days': expected_days})


def _enqueue(source, record):
    table = BACKFILL_TABLES[source]
    retention = record.get('operation') == 'retention'
    with collection_write_engine().begin() as connection:
        # Serialize admissions inside the same venue, including concurrent HTTP retries.
        connection.execute(text('SELECT pg_advisory_xact_lock(:lock)'), {'lock': BACKFILL_LOCK[source] + 10})
        primary = _config_value(connection, 'primary_market_source') or 'hyperliquid'
        if primary != source:
            return {'state': 'UNAVAILABLE', 'reason': 'PRIMARY_MARKET_SOURCE_MISMATCH'}
        symbols = [] if retention else configured_symbols(connection, source)
        if not retention and not symbols:
            return {'state': 'UNAVAILABLE', 'reason': 'COLLECTION_WATCHLIST_EMPTY'}
        pending = connection.execute(text(f'''
            SELECT id, status, progress, error_message FROM {table} WHERE status IN ('pending', 'running')
            ORDER BY id DESC LIMIT 1
        ''')).mappings().one_or_none()
        if pending is not None:
            previous = pending.error_message
            previous_kind = (json.loads(previous).get('operation') if previous
                             and previous.startswith(BACKFILL_RECORD_PREFIX) else None)
            if previous_kind != record.get('operation'):
                return {'state': 'UNAVAILABLE', 'reason': 'BACKFILL_IN_PROGRESS'}
            return {'state': 'EXISTING', 'id': pending.id, 'status': pending.status, 'progress': pending.progress}
        if retention:
            raw = _config_value(connection, f'{source}_retention_days')
            days = int(raw) if raw and raw.isdecimal() else 365
            if days != record['retention_days']:
                return {'state': 'UNAVAILABLE', 'reason': 'RETENTION_SETTINGS_CHANGED'}
            record.update(start=0, end=int(time.time()) - days * 86400)
        record = connection.execute(text(f'''
            INSERT INTO {table} (symbols, status, progress, error_message)
            VALUES (:symbols, 'pending', 0, :data) RETURNING id, status, progress
        '''), {'symbols': ','.join(symbols), 'data': _encode(record)}).mappings().one()
    return {'state': 'QUEUED', **record}


def _claim(source, retention_only):
    table = BACKFILL_TABLES[source]
    with collection_write_engine().begin() as connection:
        row = connection.execute(text(f'''
            SELECT id, symbols, error_message FROM {table}
            WHERE status IN ('pending', 'running') AND starts_with(error_message, :owned)
              AND (NOT :retention_only OR CASE WHEN starts_with(error_message, :owned)
                   THEN CAST(error_message AS jsonb) ->> 'operation' = 'retention' ELSE FALSE END)
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
        '''), {'owned': BACKFILL_RECORD_PREFIX, 'retention_only': retention_only}).mappings().one_or_none()
        if row is not None:
            connection.execute(text(f'''
                UPDATE {table} SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = :id
            '''), {'id': row.id})
    return row


def _update(source, job_id, receipt, status, progress):
    with collection_write_engine().begin() as connection:
        connection.execute(text(f'''
            UPDATE {BACKFILL_TABLES[source]} SET status = :status,
                progress = GREATEST(progress, :progress), error_message = :data, updated_at = CURRENT_TIMESTAMP
            WHERE id = :id AND status = 'running'
        '''), {'id': job_id, 'status': status, 'progress': progress, 'data': _encode(receipt)})


def repair_closed_minutes(source, now):
    """Repair one recent hole per symbol without competing with requested imports."""
    with collection_lock(source) as have_lock:
        if not have_lock or get_primary_source() != source:
            return
        with collection_write_engine().connect() as connection:
            if not collection_enabled(connection, 'CRYPTO'):
                return
            symbols = configured_symbols(connection, source)
            retention = int(_config_value(connection, f'{source}_retention_days') or 7)
            collector = collector_for(connection, source)
        # Respect both venue availability and the user's retention. Let the minute job finish first.
        end = now // 60 * 60 - 300
        depth = min(retention * 1440 - 5, 4990 if source == 'hyperliquid' else 1440 * 30)
        for symbol in symbols:
            if get_primary_source() != source:
                break
            try:
                gaps = collector.repository.missing_ranges(symbol, end-depth*60, end, include_flow=source == 'binance')
                if not gaps:
                    continue
                first, until = gaps[-1]
                start = max(first, until-1000*60)
                collector.backfill(symbol, start, until)
                remaining = collector.repository.missing_ranges(symbol, start, until, include_flow=source == 'binance')
                log.info('Minute repair source=%s symbol=%s start=%s end=%s fetched_at=%s missing=%d',
                         source, symbol, start, until, int(time.time()), sum((b-a)//60 for a,b in remaining))
            except EXPECTED_COLLECTOR_ERRORS as error:
                log.warning('Minute repair unavailable %s/%s (%s)', source, symbol, type(error).__name__)


def process_backfill(source, retention_only=False):
    with collection_lock(source) as have_lock:
        if not have_lock:
            return
        row = _claim(source, retention_only)
        if row is None:
            return
        receipt = json.loads(row.error_message)
        if receipt.get('operation') == 'retention':
            cleanup_retained_history(source, row.id, receipt)
            return
        start, end = receipt['start'], receipt['end']
        symbols = row.symbols.split(',')
        with collection_write_engine().connect() as connection:
            collector = collector_for(connection, source)
        results = list(receipt.get('results', ()))
        for index in range(len(results), len(symbols)):
            symbol = symbols[index]
            def progress(fraction, count):
                update = {**receipt, 'results': results, 'current_symbol': symbol, 'current_rows': count}
                _update(source, row.id, update, 'running', min(99, int(100 * (index + fraction) / len(symbols))))

            if get_primary_source() != source:
                results.append({'symbol': symbol, 'status': 'failed', 'reason': 'PRIMARY_MARKET_SOURCE_CHANGED'})
                break
            try:
                if source == 'binance' and receipt.get('operation') != 'recent':
                    result = collector.backfill_history(symbol, start, end, progress)
                else:
                    count = flow = 0
                    for left, right in collector.repository.missing_ranges(symbol, start, end, include_flow=source == 'binance'):
                        added = collector.backfill(symbol, left, right, progress)
                        count += added['kline_count'] if isinstance(added, dict) else added
                        if isinstance(added, dict):
                            flow += added['flow_count']
                    missing = sum((right - left) // 60 for left, right in collector.repository.missing_ranges(symbol, start, end, include_flow=source == 'binance'))
                    status = ('partial' if count or flow else 'failed') if missing else 'completed'
                    result = {'status': status, 'kline_count': count, 'flow_count': flow, 'missing_minutes': missing}
            except EXPECTED_COLLECTOR_ERRORS as error:
                log.warning('Market backfill failed source=%s job=%d symbol=%s error=%s', source, row.id, symbol, type(error).__name__)
                result = {'status': 'failed', 'reason': type(error).__name__}
            results.append({'symbol': symbol, **result})
            _update(source, row.id, {**receipt, 'results': results},
                    'running', min(99, (index + 1) * 100 // len(symbols)))
        statuses = {item['status'] for item in results}
        state = 'completed' if statuses == {'completed'} else 'failed' if statuses == {'failed'} else 'partial'
        _update(source, row.id, {**receipt, 'results': results}, state, 100)


def cleanup_retained_history(source, job_id, receipt):
    repository = MarketDataRepository(source=source)
    completed = list(receipt.get('cleaned_tables', []))
    tables = ('market_klines_1m', 'market_flow_1m')
    for table in tables:
        if table in completed:
            continue
        try:
            repository.client.command(f'''
                ALTER TABLE {table} DELETE WHERE ts < fromUnixTimestamp(%(cutoff)s)
            ''', parameters={'cutoff': receipt['end']}, settings={'mutations_sync': 1})
        except ClickHouseError as error:
            log.warning('Collection retention cleanup failed source=%s table=%s error=%s', source, table, type(error).__name__)
            _update(source, job_id, {**receipt, 'cleaned_tables': completed, 'reason': type(error).__name__}, 'failed', len(completed) * 50)
            return
        completed.append(table)
        _update(source, job_id, {**receipt, 'cleaned_tables': completed}, 'running', len(completed) * 50)
    _update(source, job_id, {**receipt, 'cleaned_tables': completed}, 'completed', 100)
