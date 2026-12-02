"""Independent closed-window factor producer."""
import json
import logging
import os
import time
from datetime import datetime, timezone

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import factor_write_engine, read_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.realtime_cache import write_cache
from services.canonical_market.source import get_primary_source
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_effectiveness import refresh_effectiveness
from services.factor_materialization import calculate_latest, persist_latest
from services.factor_reads import active_custom_factors, lock_factor_catalog


log = logging.getLogger(__name__)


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


def tick(completed, now, periods):
    source = get_primary_source()
    symbols = load_watchlist(source)
    if not symbols:
        return
    repository = MarketDataRepository(source=source)
    for period in periods:
        width = interval_minutes(period) * 60
        bar_end = now // width * width
        for symbol in symbols:
            key = source, symbol, period
            if completed.get(key) == bar_end:
                continue
            try:
                with factor_write_engine().begin() as connection:
                    lock_factor_catalog(connection)
                    rows, missing = calculate_latest(repository, symbol, period, bar_end, active_custom_factors(connection))
                    written = persist_latest(connection, rows)
            except (ClickHouseError, SQLAlchemyError, ValueError) as error:
                log.warning('Factor computation failed for %s/%s/%s (%s)', source, symbol, period, type(error).__name__)
                continue
            log.info('Factor observation %s/%s/%s closed_at=%d computed=%d stored=%d missing=%s',
                     source, symbol, period, bar_end, len(rows), written, missing)
            if rows:
                completed[key] = bar_end


def refresh_due_effectiveness(completed, now, periods, *, startup):
    source = get_primary_source()
    symbols = load_watchlist(source)
    if not symbols:
        return
    repository = MarketDataRepository(source=source)
    # Alpha-X uses a daily UTC 01:00 boundary rather than each chart interval.
    effective_day = (now - 3600) // 86400
    cutoff = int(datetime.now(timezone.utc).timestamp())
    for period in periods:
        for symbol in symbols:
            key = source, symbol, period
            if completed.get(key) == effective_day:
                continue
            try:
                result = refresh_effectiveness(repository, symbol, period, cutoff, force=startup)
            except (ClickHouseError, SQLAlchemyError, ValueError) as error:
                log.warning('Factor effectiveness unavailable for %s/%s/%s (%s)',
                            source, symbol, period, type(error).__name__)
                continue
            completed[key] = effective_day
            log.info('Factor effectiveness %s/%s/%s %s', source, symbol, period, result)


def main():
    logging.basicConfig(level=logging.INFO)
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise SystemExit('The factor writer database is not configured')
    periods = ('3m', '15m', '1h', '4h')
    if os.getenv('ADAPTIVE_ENGINE_ENABLED', '').lower() in {'1', 'true', 'yes', 'on'}:
        periods += ('1d',)
    completed = {}
    effectiveness_completed = {}
    startup = True
    while True:
        started = time.monotonic()
        try:
            now = int(time.time())
            tick(completed, now, periods)
            refresh_due_effectiveness(effectiveness_completed, now, periods, startup=startup)
            write_cache('quant:worker:factor', {'observed_at': now}, 180)
        except (ClickHouseError, SQLAlchemyError, ValueError) as error:
            log.warning('Factor cycle unavailable (%s)', type(error).__name__)
            write_cache('quant:worker:factor', {'observed_at': int(time.time()), 'error': type(error).__name__}, 180)
        startup = False
        time.sleep(max(1, 60 - (time.monotonic() - started)))


if __name__ == '__main__':
    main()
