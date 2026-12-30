"""Independent closed-window factor producer."""
import json
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
from redis.exceptions import RedisError

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import factor_write_engine, read_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.realtime_cache import write_cache, read_cache, market_redis
from services.canonical_market.source import get_primary_source
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_effectiveness import refresh_effectiveness
from services.factor_materialization import (
    build_input_fingerprint,
    calculate_history,
    calculate_latest,
    classify_missing_gaps,
    factor_definitions_version,
    factor_engine_version,
    persist_history,
    persist_latest,
)
from services.factor_reads import active_custom_factors, lock_factor_catalog
from services.factor_registry import FACTOR_REGISTRY


log = logging.getLogger(__name__)

# Prioritize shortest closed intervals first so 1m factors publish as soon as data is ready.
DEFAULT_PERIODS = ('1m', '3m', '5m', '15m', '1h', '4h')
MAX_RETRYABLE_GAP_ATTEMPTS = 6
FINGERPRINT_KEY_PREFIX = 'quant:factor:fp'
READY_CHANNEL_PREFIX = 'quant:market:ready'
DEFAULT_FALLBACK_DELAY = 8


def load_watchlist(source):
    with read_engine().connect() as connection:
        raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                                 {'key': f'{source}_selected_symbols'}).scalar_one_or_none()
    if raw is None:
        log.warning('Factor watchlist is not configured for %s', source)
        return []
    symbols = json.loads(raw)
    if not isinstance(symbols, list) or any(not isinstance(symbol, str) or not symbol for symbol in symbols):
        raise ValueError('Invalid persisted factor watchlist')
    return list(dict.fromkeys(symbols))[:10]


def _fingerprint_cache_key(source, symbol, period):
    return f'{FINGERPRINT_KEY_PREFIX}:{source}:{symbol}:{period}'


def _verify_persisted_count(source, symbol, period, bar_timestamp, expected_count):
    """Cross-check a restored Redis fingerprint against PostgreSQL factor_values."""
    if expected_count <= 0:
        return False
    try:
        with read_engine().connect() as connection:
            actual = connection.execute(text("""
                SELECT count(DISTINCT factor_name)
                FROM factor_values
                WHERE exchange = :source AND symbol = :symbol AND period = :period
                  AND timestamp = :ts AND value IS NOT NULL
            """), {
                'source': source,
                'symbol': symbol,
                'period': period,
                'ts': int(bar_timestamp),
            }).scalar_one()
        return int(actual or 0) >= int(expected_count)
    except SQLAlchemyError as error:
        log.warning('Fingerprint persistence check unavailable for %s/%s/%s (%s)',
                    source, symbol, period, type(error).__name__)
        return False


def _load_fingerprint_state(completed, source, symbol, period, bar_end, width, *, persist_fingerprints):
    key = (symbol, period)
    state = completed.get(('fp', *key))
    if isinstance(state, dict) and state.get('source') == source and state.get('bar_end') == bar_end:
        return state
    if not persist_fingerprints:
        return None
    cached = read_cache(_fingerprint_cache_key(source, symbol, period))
    if (not cached
            or cached.get('source') != source
            or cached.get('symbol') != symbol
            or cached.get('period') != period
            or cached.get('bar_end') != bar_end
            or cached.get('status') not in ('complete', 'stable_missing')
            or not cached.get('fingerprint')):
        return None
    expected = int(cached.get('computed_count') or 0)
    if not _verify_persisted_count(source, symbol, period, bar_end - width, expected):
        return None
    completed[('fp', *key)] = cached
    return cached


def _safe_history_revision(repository, symbol, bar_end):
    getter = getattr(repository, 'klines_history_revision', None)
    if not callable(getter):
        return None
    try:
        return getter(symbol, bar_end)
    except (ClickHouseError, ValueError, TypeError) as error:
        log.warning('History revision check unavailable for %s (%s)', symbol, type(error).__name__)
        return None


def _micro_revision(repository, symbol, start, end):
    try:
        parts = repository.microstructure_window_revision(symbol, start, end)
        for name in ("flow", "asset", "orderbook"):
            part = parts.get(name)
            if (not isinstance(part, dict) or type(part.get("count")) is not int or part["count"] < 0
                    or type(part.get("xor_version")) is not int
                    or part["count"] and type(part.get("max_version")) is not int):
                return None
        return parts
    except (AttributeError, ClickHouseError, OSError, ValueError, TypeError) as error:
        log.warning("Microstructure revision unavailable (%s)", type(error).__name__)
        return None


def _save_fingerprint_state(completed, source, symbol, period, width, state, *, persist_fingerprints):
    completed[('fp', symbol, period)] = state
    if persist_fingerprints:
        ttl = min(max(width * 2, 3600), 172800)
        write_cache(_fingerprint_cache_key(source, symbol, period), state, ttl)


def _missing_last_minute(revision, bar_end):
    """Only a confirmed history read can prove the final minute is absent."""
    if not isinstance(revision, dict):
        return False
    count, last = revision.get('bar_count'), revision.get('last_ts')
    if type(count) is not int:
        return False
    if count == 0:
        return 'last_ts' in revision and last is None
    return count > 0 and type(last) is int and last > 0 and last % 60 == 0 and last < bar_end - 60


def tick(completed, now, periods, *, persist_fingerprints=True):
    source = get_primary_source()
    symbols = load_watchlist(source)
    if not symbols:
        completed.clear()
        raise ValueError('FACTOR_WATCHLIST_EMPTY')
    return _calculate_cycle(completed, now, periods, source, symbols, MarketDataRepository(source=source),
                            persist_fingerprints=persist_fingerprints)


def _calculate_cycle(completed, now, periods, source, symbols, repository, *, persist_fingerprints=True):
    # Keep the timer and attempt count with the same source and closed bucket
    # as its fingerprint. Nothing from an old watchlist may wake this worker.
    widths = {period: interval_minutes(period) * 60 for period in periods}
    for key, state in list(completed.items()):
        if (not isinstance(state, dict) or state.get('source') != source or state.get('symbol') not in symbols
                or state.get('period') not in widths or key != ('fp', state['symbol'], state['period'])):
            del completed[key]
            continue
        width = widths[state['period']]
        if state.get('bar_end') != now // width * width:
            del completed[key]
    with read_engine().connect() as connection:
        definitions = active_custom_factors(connection)
    defs_version = factor_definitions_version(definitions)
    eng_version = factor_engine_version()
    processed = failures = skipped_unchanged = 0
    history = {}
    for period, width in widths.items():
        bar_end = now // width * width
        for symbol in symbols:
            state = _load_fingerprint_state(
                completed, source, symbol, period, bar_end, width,
                persist_fingerprints=persist_fingerprints,
            ) or {}
            if (symbol, bar_end) not in history:
                history[symbol, bar_end] = _safe_history_revision(repository, symbol, bar_end)
            history_rev = history[symbol, bar_end]
            absent = _missing_last_minute(history_rev, bar_end)
            micro = _micro_revision(repository, symbol, bar_end - width, bar_end) if history_rev and not absent else None
            current_fp = build_input_fingerprint(
                source, symbol, period, bar_end, history_rev, defs_version, eng_version,
                micro_revision=micro,
            ) if micro is not None else None
            unchanged = current_fp is not None and current_fp == state.get('fingerprint')
            if unchanged and state.get('status') in ('complete', 'stable_missing'):
                skipped_unchanged += 1
                continue

            # A late last minute, microstructure revision or definition change
            # can release the wait immediately. Missing evidence is not a hit.
            # Even without all fingerprint components a known revision
            # change invalidates a retry timer, never a completed result.
            probe = (history_rev, defs_version, eng_version) if current_fp is None else None
            changed = (absent != state.get('absent', False) or current_fp is not None and not unchanged
                       or state.get('probe') != probe)
            if state.get('retry_at', 0) > now and not changed:
                continue
            result = dict(source=source, symbol=symbol, period=period, bar_end=bar_end, fingerprint=current_fp)
            try:
                if absent:
                    rows, missing, written = [], [{'reason': 'missing_closed_bucket'}], 0
                else:
                    rows, missing = calculate_latest(repository, symbol, period, bar_end, definitions)
                    # Do not hold the catalog lock while reading ClickHouse.
                    with factor_write_engine().begin() as connection:
                        lock_factor_catalog(connection)
                        if active_custom_factors(connection) != definitions:
                            completed[('fp', symbol, period)] = dict(result, status='retryable_gap', retry_at=now+15, probe=probe)
                            continue
                        written = persist_latest(connection, rows)
            except (ClickHouseError, SQLAlchemyError, ValueError) as error:
                failures += 1
                completed[('fp', symbol, period)] = dict(result, status='retryable_gap', retry_at=now+15, probe=probe)
                log.warning('Factor computation failed for %s/%s/%s (%s)', source, symbol, period, type(error).__name__)
                continue

            processed += int(bool(rows))
            gaps = sorted({item['reason'] for item in missing})
            result.update(computed_count=len(rows), missing_count=len(missing), missing_reasons=gaps)
            log.info('Factor observation %s/%s/%s closed_at=%d computed=%d stored=%d missing=%d reasons=%s',
                     source, symbol, period, bar_end, len(rows), written, len(missing), gaps)
            retry = not rows or bool(classify_missing_gaps(missing)['retryable_gap'])
            if retry:
                attempts = state.get('attempts', 0) + 1
                # Missing candles do not exhaust the independent budget for
                # incomplete factors once an actual bucket arrives.
                partial_attempts = (1 if changed else state.get('partial_attempts', 0) + 1) if rows else 0
                due = bar_end + width
                if not rows and current_fp is None and not absent:
                    # No evidence that the minute is still missing. Preserve
                    # the existing 15s fallback only for this open interval.
                    due = min(due, now + 15)
                elif (partial_attempts if rows else attempts) < MAX_RETRYABLE_GAP_ATTEMPTS:
                    due = min(due, now + (300 if rows else 15))
                elif current_fp is None and not absent and now < due - 60:
                    # For partial results without a reliable revision, reserve
                    # a single last-minute check instead of polling indefinitely.
                    due -= 60
                result.update(status='retryable_gap', attempts=attempts, partial_attempts=partial_attempts,
                              retry_at=due, absent=absent, probe=probe)
            else:
                result['status'] = 'stable_missing' if missing else 'complete'
            _save_fingerprint_state(completed, source, symbol, period, width, result,
                                    persist_fingerprints=persist_fingerprints and not retry and current_fp is not None)
    return {
        'processed': processed,
        'failures': failures,
        'skipped_unchanged': skipped_unchanged,
        'incomplete_families': sum(state.get('status') == 'retryable_gap' for state in completed.values()),
        'error': 'FACTOR_COMPUTATION_FAILED' if failures else None,
    }


def _minute_dependencies_ready(repository, source, symbols, bar_end):
    if not symbols:
        return False
    checker = getattr(repository, 'latest_closed_minute_ready', None)
    if callable(checker):
        try:
            ready = checker(symbols, bar_end)
            if len(ready) >= len(symbols):
                return True
        except (ClickHouseError, ValueError, TypeError) as error:
            log.warning('Data readiness check unavailable (%s)', type(error).__name__)
    return False


def wait_for_due_cycle(
    stopped,
    completed,
    now,
    source=None,
    symbols=None,
    repository=None,
    *,
    fallback_delay=DEFAULT_FALLBACK_DELAY,
    poll_interval=1.0,
):
    """Wake as soon as the just-closed minute's dependencies commit, with :08 fallback and retry support."""
    next_bar_end = (int(now) // 60 + 1) * 60
    fallback_deadline = next_bar_end + fallback_delay

    retry_dues = [
        state['retry_at'] for state in completed.values()
        if isinstance(state, dict) and state.get('retry_at', 0) > now
        and (source is None or state.get('source') == source)
        and (symbols is None or state.get('symbol') in symbols)
    ]
    earliest_retry = min(retry_dues) if retry_dues else None
    if earliest_retry is not None and earliest_retry < next_bar_end:
        delay = max(0.2, min(20.0, earliest_retry - time.time()))
        stopped.wait(delay)
        return 'retry'

    # Wait until the minute boundary closes.
    until_close = next_bar_end - time.time()
    if until_close > 0:
        if stopped.wait(until_close):
            return 'stopped'

    if not source or not symbols or repository is None:
        remaining = fallback_deadline - time.time()
        if remaining > 0:
            stopped.wait(remaining)
        return 'fallback'

    # Optional Redis pubsub fast-path; always verified against committed ClickHouse rows.
    pubsub = None
    try:
        client = market_redis()
        if client is not None:
            pubsub = client.pubsub(ignore_subscribe_messages=True)
            pubsub.subscribe(f'{READY_CHANNEL_PREFIX}:{source}')
    except RedisError:
        pubsub = None

    try:
        while not stopped.is_set():
            if _minute_dependencies_ready(repository, source, symbols, next_bar_end):
                return 'data_ready'
            remaining = fallback_deadline - time.time()
            if remaining <= 0:
                return 'fallback'
            step = min(poll_interval, remaining)
            if pubsub is not None:
                try:
                    message = pubsub.get_message(timeout=step)
                except RedisError:
                    message = None
                if message and message.get('data'):
                    try:
                        payload = json.loads(message['data'])
                    except (TypeError, ValueError):
                        payload = {}
                    if payload.get('closed_at') == next_bar_end:
                        if _minute_dependencies_ready(repository, source, symbols, next_bar_end):
                            return 'data_ready'
            else:
                collector = read_cache(f'market:collector:mainnet:{source}')
                if collector.get('closed_at') == next_bar_end:
                    if _minute_dependencies_ready(repository, source, symbols, next_bar_end):
                        return 'data_ready'
                if stopped.wait(step):
                    return 'stopped'
        return 'stopped'
    finally:
        if pubsub is not None:
            try:
                pubsub.close()
            except RedisError:
                pass


def refresh_due_effectiveness(completed, now, periods):
    if now < completed.get('retry_at', 0):
        return
    source = get_primary_source()
    symbols = load_watchlist(source)
    if not symbols:
        return
    repository = MarketDataRepository(source=source)
    # OpenMausBot Quant uses a daily UTC 01:00 boundary rather than each chart interval.
    effective_day = (now - 3600) // 86400
    if all(completed.get((symbol, period)) == effective_day for period in periods for symbol in symbols):
        return
    # Real-time observations can run even if the separate daily statistics table is read-only.
    with factor_write_engine().connect() as connection:
        if not connection.scalar(text("SELECT has_table_privilege('factor_effectiveness','INSERT')")):
            completed['retry_at'] = now + 900
            log.warning('Daily factor statistics are read-only. Continuing closed-bar observations.')
            return
    cutoff = effective_day * 86400
    for period in periods:
        for symbol in symbols:
            key = symbol, period
            if completed.get(key) == effective_day:
                continue
            try:
                result = refresh_effectiveness(repository, symbol, period, cutoff, force=False, latest_only=True)
            except (ClickHouseError, SQLAlchemyError, ValueError) as error:
                log.warning('Factor effectiveness unavailable for %s/%s/%s (%s)',
                            source, symbol, period, type(error).__name__)
                continue
            completed[key] = effective_day
            log.info('Factor effectiveness %s/%s/%s %s', source, symbol, period, result)


BATCH_REQUEST = 'quant:factor:batch:request'
BATCH_PROGRESS = 'quant:factor:batch:progress'


def batch_progress(owner):
    pending = read_cache(BATCH_REQUEST)
    progress = read_cache(BATCH_PROGRESS)
    current = progress if not pending or pending.get('id') == progress.get('id') else pending
    return {key: value for key, value in current.items() if key != 'owner'} if current.get('owner') == owner else {'status': 'busy' if pending else 'idle'}


def batch_estimate(source, period):
    symbols = load_watchlist(source)
    repository = MarketDataRepository(source=source)
    width = interval_minutes(period) * 60
    cutoff = int(time.time()) // width * width
    coverage = {symbol: len(repository.aggregate_range(symbol, period, 0, cutoff)) for symbol in symbols}
    with read_engine().connect() as connection:
        count = len(FACTOR_REGISTRY) + len(active_custom_factors(connection))
    return {'source': source, 'period': period, 'symbols': symbols, 'factor_count': count,
            'coverage': coverage, 'total_bars': sum(coverage.values())}


def enqueue_batch(owner, source, period):
    client = market_redis()
    if client is None or not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise ValueError('FACTOR_WORKER_NOT_CONFIGURED')
    symbols = load_watchlist(source)
    if not symbols:
        raise ValueError('FACTOR_WATCHLIST_EMPTY')
    job = {'id': str(uuid4()), 'owner': owner, 'source': source, 'period': period, 'symbols': symbols,
           'status': 'queued', 'phase': 'values', 'completed': 0, 'total': len(symbols), 'results': []}
    if not client.set(BATCH_REQUEST, json.dumps(job), nx=True, ex=86400):
        return batch_progress(owner)
    return {key: value for key, value in job.items() if key != "owner"}


def process_batch():
    job = read_cache(BATCH_REQUEST)
    if not job:
        return
    client = market_redis()
    repository = MarketDataRepository(source=job['source'])
    period = job['period']
    width = interval_minutes(period) * 60
    cutoff = int(time.time()) // width * width
    job.update(status='running', cutoff=cutoff, results=[])

    def publish():
        client.setex(BATCH_PROGRESS, 86400, json.dumps(job, allow_nan=False))
        client.setex('quant:worker:factor', 180, json.dumps({'observed_at': int(time.time()), 'batch_id': job['id']}))

    for phase in ('values', 'effectiveness'):
        for index, symbol in enumerate(job['symbols']):
            job.update(phase=phase, completed=index, current_symbol=symbol)
            publish()
            item = {'symbol': symbol, 'phase': phase}
            try:
                if phase == 'values':
                    latest = repository.latest_closed_end(symbol, cutoff)
                    if latest is None:
                        item.update(state='UNAVAILABLE', written=0, reason='NO_CLOSED_BARS')
                    else:
                        end = latest // width * width
                        with factor_write_engine().begin() as connection:
                            lock_factor_catalog(connection)
                            rows, missing = calculate_latest(repository, symbol, period, end, active_custom_factors(connection))
                            written = persist_latest(connection, rows)
                            # Original explicit recompute repairs builtin technical/derived history.
                            start = max(width, end - min(180 * 86400, 10000 * width))
                            names = [d['name'] for d in FACTOR_REGISTRY if d['compute_type'] in ('technical', 'derived')]
                            history = persist_history(connection, calculate_history(job['source'], symbol, period, names, start, end)) if rows and start < end else {'changed_rows': 0, 'computed_rows': 0}
                        item.update(state='RECORDED' if rows else 'UNAVAILABLE', written=written, computed=len(rows), history=history, missing=missing)
                else:
                    item.update(refresh_effectiveness(repository, symbol, period, cutoff, force=True))
            except (SQLAlchemyError, ClickHouseError, ValueError) as error:
                item.update(state='ERROR', reason=type(error).__name__)
            job['results'].append(item)
            job['completed'] = index + 1
            publish()
    errors = sum(item['state'] == 'ERROR' for item in job['results'])
    changed = sum(item.get('written', 0) + item.get('changed', 0) + item.get('history', {}).get('changed_rows', 0) for item in job['results'])
    job.update(status='partial' if errors and changed else 'error' if errors else 'done' if changed else 'skipped', changed=changed)
    publish()
    client.delete(BATCH_REQUEST)


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("factor_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise SystemExit('The factor writer database is not configured')
    periods = DEFAULT_PERIODS
    if os.getenv('ADAPTIVE_ENGINE_ENABLED', '').lower() in {'1', 'true', 'yes', 'on'}:
        periods += ('1d',)
    completed = {}
    effectiveness_completed = {}
    # Daily IC/ICIR can take several minutes. Never queue another pass while one is running.
    statistics = ThreadPoolExecutor(max_workers=1)
    pending = None
    while not stopped.is_set():
        now = int(time.time())
        source = None
        symbols = None
        repository = None
        try:
            source = get_primary_source()
            symbols = load_watchlist(source)
            if not symbols:
                completed.clear()
                raise ValueError('FACTOR_WATCHLIST_EMPTY')
            repository = MarketDataRepository(source=source)
            report = _calculate_cycle(completed, now, periods, source, symbols, repository)
            write_cache('quant:worker:factor', {'observed_at': int(time.time()), **report}, 180)
            process_batch()
            if pending is not None and pending.done():
                finished, pending = pending, None
                finished.result()
            if pending is None:
                pending = statistics.submit(refresh_due_effectiveness, effectiveness_completed, now, periods)
        except (ClickHouseError, SQLAlchemyError, ValueError, RedisError) as error:
            log.warning('Factor cycle unavailable (%s)', type(error).__name__)
            write_cache('quant:worker:factor', {'observed_at': int(time.time()), 'error': type(error).__name__}, 180)
        wait_for_due_cycle(stopped, completed, now, source, symbols, repository)
    statistics.shutdown()


if __name__ == '__main__':
    main()
