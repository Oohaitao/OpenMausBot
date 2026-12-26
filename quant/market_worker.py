"""Independent canonical collection and durable backfill entry point."""
import json
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event

from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.flow import watch_binance, watch_hyperliquid
from services.canonical_market.realtime_cache import COLLECTION_WORKER_KEY, market_redis, read_cache, write_cache
from redis.exceptions import RedisError
from services.canonical_market.source import get_primary_source
from services.collection_jobs import (
    EXPECTED_COLLECTOR_ERRORS,
    collector_for,
    collection_controls,
    configured_symbols,
    process_backfill,
    repair_closed_minutes,
)


log = logging.getLogger(__name__)
MARKET_WORKER_ERRORS = (*EXPECTED_COLLECTOR_ERRORS, SQLAlchemyError, OSError)


def collect_recent(source, symbols, collector):
    closed_at = int(time.time()) // 60 * 60
    outcomes = []
    for symbol in symbols:
        try:
            result = collector.collect_recent(symbol)
            log.info('Canonical minute collection source=%s symbol=%s result=%s', source, symbol, result)
            written = result['kline_count'] if isinstance(result, dict) else result
            outcomes.append({'symbol': symbol, 'bars_observed': written})
        except MARKET_WORKER_ERRORS as error:
            log.warning('Canonical minute collection failed source=%s symbol=%s error=%s', source, symbol, type(error).__name__)
            outcomes.append({'symbol': symbol, 'error': type(error).__name__})
        if source == 'binance':
            for kind, collect in [('asset', collector.collect_metrics), ('orderbook', collector.collect_orderbook)]:
                try:
                    collect(symbol)
                except MARKET_WORKER_ERRORS as error:
                    log.warning('Canonical %s observation failed source=%s symbol=%s error=%s',
                                kind, source, symbol, type(error).__name__)
                    outcomes[-1][f'{kind}_error'] = type(error).__name__
    ready_at = time.time()
    payload = {'observed_at': int(ready_at), 'closed_at': closed_at, 'ready_at': ready_at, 'symbols': outcomes}
    write_cache(f'market:collector:mainnet:{source}', payload, 180)
    try:
        client = market_redis()
        if client is not None:
            client.publish(f'quant:market:ready:{source}', json.dumps({
                'source': source,
                'closed_at': closed_at,
                'ready_at': ready_at,
                'symbols': [item['symbol'] for item in outcomes if 'error' not in item],
            }))
    except RedisError as error:
        log.warning('Market ready notification unavailable: %s', type(error).__name__)


def process_collection_jobs(source, repair=False):
    process_backfill(source)
    if repair:
        repair_closed_minutes(source, int(time.time()))


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("market_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise SystemExit('The collection writer database is not configured')
    equity_enabled=os.getenv('QUANT_EQUITY_COLLECTION_ENABLED','false').lower()=='true'
    with ThreadPoolExecutor(max_workers=4 if equity_enabled else 2, thread_name_prefix='market-worker') as executor:
        active_backfill = None
        equity_job = None
        equity_job_automatic = False
        equity_minute = None
        equity_stream = None
        equity_stream_stop = Event()
        equity_symbols = {}
        stream = None
        stream_stop = Event()
        configuration = (None, ())
        collector = None
        last_minute = None
        last_book = None
        last_repair = None
        controls = {"CRYPTO": True, "US_EQUITY": True}
        try:
            while not stopped.is_set():
                try:
                    controls = collection_controls()
                except SQLAlchemyError as error:
                    log.warning('Collection controls unavailable: %s', type(error).__name__)
                crypto_automatic = controls['CRYPTO']
                equity_automatic = controls['US_EQUITY'] and equity_enabled
                if not crypto_automatic:
                    stream_stop.set()
                    configuration = (None, ())
                    last_minute = None
                if not equity_automatic:
                    equity_stream_stop.set()
                    equity_symbols = {}
                if equity_enabled:
                    minute=int(time.time())//60
                    if equity_job is not None and equity_job.done():
                        try:
                            equity_job.result()
                        except MARKET_WORKER_ERRORS as error:
                            log.warning('Equity collection unavailable: %s',type(error).__name__)
                        equity_job=None
                    if equity_job is None and minute!=equity_minute:
                        from services.canonical_market.equity_market import collect_equity_cycle, configured_equity_instruments
                        from services.canonical_market.source import instrument_catalog, equity_baseline_bindings
                        if equity_automatic:
                            try:
                                selected_ids,_=configured_equity_instruments()
                                selected_set=set(selected_ids)
                                items=instrument_catalog('US_EQUITY')['instruments']
                                bindings=equity_baseline_bindings()
                                baseline_ids={b['instrument_id'] for b in bindings.values()} & selected_set
                                selected={i['venue_symbol']:i['instrument_id'] for i in items
                                          if i['venue']=='hyperliquid' and i['instrument_id'] in baseline_ids}
                                if equity_automatic and (selected!=equity_symbols or (equity_stream is not None and equity_stream.done())) and not (
                                        equity_stream_stop.is_set() and equity_stream is not None and not equity_stream.done()):
                                    equity_stream_stop.set()
                                    equity_stream_stop=Event()
                                    equity_stream=executor.submit(watch_hyperliquid,None,selected,equity_stream_stop,equity=True) if selected else None
                                    equity_symbols=selected
                            except MARKET_WORKER_ERRORS as error:
                                log.warning('Equity stream catalog unavailable: %s',type(error).__name__)
                        equity_job=executor.submit(collect_equity_cycle, equity_automatic)
                        equity_job_automatic=equity_automatic
                        equity_minute=minute
                if active_backfill is not None and active_backfill.done():
                    try:
                        active_backfill.result()
                    except MARKET_WORKER_ERRORS as error:
                        log.warning('Canonical backfill worker failed: %s', type(error).__name__)
                    active_backfill = None
                source, cycle_error = None, None
                try:
                    source = get_primary_source()
                    if active_backfill is None:
                        window = (source, int(time.time()) // 900)
                        repair = crypto_automatic and window != last_repair
                        active_backfill = executor.submit(process_collection_jobs, source, repair)
                        if repair:
                            last_repair = window
                    minute = int(time.time()) // 60
                    if crypto_automatic and (source, minute) != last_minute and not (
                            stream_stop.is_set() and stream is not None and not stream.done()):
                        with read_engine().connect() as connection:
                            symbols = tuple(configured_symbols(connection, source))
                            stream_closed = stream is not None and stream.done()
                            if configuration != (source, symbols) or stream_closed:
                                stream_stop.set()
                                if stream is not None and not stream_closed:
                                    # Finish the old subscription before starting another writer.
                                    stopped.wait(1)
                                    continue
                                if stream_closed:
                                    try:
                                        stream.result()
                                    except MARKET_WORKER_ERRORS as error:
                                        log.warning('Canonical stream worker stopped: %s', type(error).__name__)
                                collector = collector_for(connection, source) if symbols else None
                                stream = None
                                if collector is not None:
                                    market_symbols = collector.client.available_symbols()
                                    selected = {market_symbols[symbol]: symbol for symbol in symbols if symbol in market_symbols}
                                    stream_stop = Event()
                                    if source == 'hyperliquid':
                                        collector.client.symbol_map.update(market_symbols)
                                    if selected and source == 'hyperliquid':
                                        stream = executor.submit(watch_hyperliquid, collector.repository, selected, stream_stop)
                                    elif selected:
                                        stream = executor.submit(watch_binance, selected, stream_stop)
                                configuration = source, symbols
                        collect_recent(source, symbols, collector)
                        last_minute = source, minute
                        last_book = int(time.time()) // 10
                    elif (crypto_automatic and source == 'binance' and configuration[0] == source
                          and last_book != int(time.time()) // 10):
                        # Decisions require L2 younger than 30 s. Keep the stored minute observation unchanged.
                        for symbol in configuration[1]:
                            try:
                                collector.collect_orderbook(symbol, cache_only=True)
                            except MARKET_WORKER_ERRORS as error:
                                log.warning('Binance orderbook refresh failed for %s (%s)', symbol, type(error).__name__)
                        last_book = int(time.time()) // 10
                except MARKET_WORKER_ERRORS as error:
                    cycle_error = type(error).__name__
                    log.warning('Canonical collection cycle unavailable: %s', cycle_error)
                stream_running = crypto_automatic and stream is not None and not stream.done()
                stream_observation = read_cache(f'market:stream:mainnet:{source}') if stream_running else {}
                stream_ready = bool(stream_observation.get('subscribed_symbols')) and time.time() - stream_observation.get('observed_at', 0) <= 30
                waiting_for_stream = bool(configuration[1]) and not stream_ready
                crypto_state = ('UNAVAILABLE' if cycle_error else 'STARTING' if last_minute is None or waiting_for_stream else 'RUNNING') if crypto_automatic else (
                    'PAUSING' if stream is not None and not stream.done() else 'PAUSED')
                equity_state = ('RUNNING' if equity_enabled else 'UNAVAILABLE') if controls['US_EQUITY'] else (
                    'PAUSING' if (equity_stream is not None and not equity_stream.done())
                    or (equity_job_automatic and equity_job is not None and not equity_job.done()) else 'PAUSED')
                write_cache(COLLECTION_WORKER_KEY, {
                    'observed_at': int(time.time()), 'source': source, 'error': cycle_error,
                    'stream_running': bool(stream_ready),
                    'collection_states': {'CRYPTO': crypto_state, 'US_EQUITY': equity_state},
                }, 180)
                stopped.wait(5)
        finally:
            stream_stop.set()
            equity_stream_stop.set()


if __name__ == '__main__':
    main()
