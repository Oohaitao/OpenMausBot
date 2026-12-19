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
from services.canonical_market.realtime_cache import write_cache,read_cache,market_redis
from services.canonical_market.source import get_primary_source
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_effectiveness import refresh_effectiveness
from services.factor_materialization import calculate_latest, persist_latest,calculate_history,persist_history
from services.factor_reads import active_custom_factors, lock_factor_catalog
from services.factor_registry import FACTOR_REGISTRY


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
        raise ValueError('FACTOR_WATCHLIST_EMPTY')
    repository = MarketDataRepository(source=source)
    processed = failures = 0
    for period in periods:
        width = interval_minutes(period) * 60
        bar_end = now // width * width
        for symbol in symbols:
            key = source, symbol, period
            if completed.get(key) == bar_end or completed.get(('retry', *key), 0) > now:
                continue
            try:
                # Aggregation and full-history indicators can be slow. Do not hold the catalog lock
                # while reading ClickHouse. Only publish when the definitions still match.
                with read_engine().connect() as connection:
                    definitions = active_custom_factors(connection)
                rows, missing = calculate_latest(repository, symbol, period, bar_end, definitions)
                with factor_write_engine().begin() as connection:
                    lock_factor_catalog(connection)
                    if active_custom_factors(connection) != definitions:
                        completed[('retry', *key)] = now + 15
                        continue
                    written = persist_latest(connection, rows)
            except (ClickHouseError, SQLAlchemyError, ValueError) as error:
                failures += 1
                completed[('retry', *key)] = now + 15
                log.warning('Factor computation failed for %s/%s/%s (%s)', source, symbol, period, type(error).__name__)
                continue
            processed += int(bool(rows))
            gaps = {item['reason'] for item in missing}
            log.info('Factor observation %s/%s/%s closed_at=%d computed=%d stored=%d missing=%d reasons=%s',
                     source, symbol, period, bar_end, len(rows), written, len(missing), sorted(gaps))
            if rows and not missing:
                completed[key] = bar_end
                completed.pop(('retry', *key), None)
            else:
                # The same closed bar may gain complete evidence after a repair. Never overwrite a known value.
                completed[('retry', *key)] = min(bar_end + width, now + (300 if rows else 15))

    return {'processed': processed, 'failures': failures,
            'incomplete_families': sum(key[0] == 'retry' for key in completed),
            'error': 'FACTOR_COMPUTATION_FAILED' if failures else None}


def refresh_due_effectiveness(completed, now, periods):
    if now < completed.get('retry_at', 0):
        return
    source = get_primary_source()
    symbols = load_watchlist(source)
    if not symbols:
        return
    repository = MarketDataRepository(source=source)
    # Alpha-X uses a daily UTC 01:00 boundary rather than each chart interval.
    effective_day = (now - 3600) // 86400
    if all(completed.get((source, symbol, period)) == effective_day for period in periods for symbol in symbols):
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
            key = source, symbol, period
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


BATCH_REQUEST='quant:factor:batch:request'
BATCH_PROGRESS='quant:factor:batch:progress'


def batch_progress(owner):
    pending=read_cache(BATCH_REQUEST)
    progress=read_cache(BATCH_PROGRESS)
    current=progress if not pending or pending.get('id')==progress.get('id') else pending
    return {key:value for key,value in current.items() if key!='owner'} if current.get('owner')==owner else {'status':'busy' if pending else 'idle'}


def batch_estimate(source,period):
    symbols=load_watchlist(source)
    repository=MarketDataRepository(source=source)
    width=interval_minutes(period)*60
    cutoff=int(time.time())//width*width
    coverage={symbol:len(repository.aggregate_range(symbol,period,0,cutoff)) for symbol in symbols}
    with read_engine().connect() as connection:
        count=len(FACTOR_REGISTRY)+len(active_custom_factors(connection))
    return {'source':source,'period':period,'symbols':symbols,'factor_count':count,
            'coverage':coverage,'total_bars':sum(coverage.values())}


def enqueue_batch(owner,source,period):
    client=market_redis()
    if client is None or not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL','').strip():
        raise ValueError('FACTOR_WORKER_NOT_CONFIGURED')
    symbols=load_watchlist(source)
    if not symbols:
        raise ValueError('FACTOR_WATCHLIST_EMPTY')
    job={'id':str(uuid4()),'owner':owner,'source':source,'period':period,'symbols':symbols,
         'status':'queued','phase':'values','completed':0,'total':len(symbols),'results':[]}
    if not client.set(BATCH_REQUEST,json.dumps(job),nx=True,ex=86400):
        return batch_progress(owner)
    return {key:value for key,value in job.items() if key!="owner"}


def process_batch():
    job=read_cache(BATCH_REQUEST)
    if not job:
        return
    client=market_redis()
    repository=MarketDataRepository(source=job['source'])
    period=job['period']
    width=interval_minutes(period)*60
    cutoff=int(time.time())//width*width
    job.update(status='running',cutoff=cutoff,results=[])
    def publish():
        client.setex(BATCH_PROGRESS,86400,json.dumps(job,allow_nan=False))
        client.setex('quant:worker:factor',180,json.dumps({'observed_at':int(time.time()),'batch_id':job['id']}))
    for phase in ('values','effectiveness'):
        for index,symbol in enumerate(job['symbols']):
            job.update(phase=phase,completed=index,current_symbol=symbol)
            publish()
            item={'symbol':symbol,'phase':phase}
            try:
                if phase=='values':
                    latest=repository.latest_closed_end(symbol,cutoff)
                    if latest is None:
                        item.update(state='UNAVAILABLE',written=0,reason='NO_CLOSED_BARS')
                    else:
                        end=latest//width*width
                        with factor_write_engine().begin() as connection:
                            lock_factor_catalog(connection)
                            rows,missing=calculate_latest(repository,symbol,period,end,active_custom_factors(connection))
                            written=persist_latest(connection,rows)
                            # Original explicit recompute repairs builtin technical/derived history.
                            start=max(width,end-min(180*86400,10000*width))
                            names=[d['name'] for d in FACTOR_REGISTRY if d['compute_type'] in ('technical','derived')]
                            history=persist_history(connection,calculate_history(job['source'],symbol,period,names,start,end)) if rows and start<end else {'changed_rows':0,'computed_rows':0}
                        item.update(state='RECORDED' if rows else 'UNAVAILABLE',written=written,computed=len(rows),history=history,missing=missing)
                else:
                    item.update(refresh_effectiveness(repository,symbol,period,cutoff,force=True))
            except (SQLAlchemyError,ClickHouseError,ValueError) as error:
                item.update(state='ERROR',reason=type(error).__name__)
            job['results'].append(item)
            job['completed']=index+1
            publish()
    errors=sum(item['state']=='ERROR' for item in job['results'])
    changed=sum(item.get('written',0)+item.get('changed',0)+item.get('history',{}).get('changed_rows',0) for item in job['results'])
    job.update(status='partial' if errors and changed else 'error' if errors else 'done' if changed else 'skipped',changed=changed)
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
    periods = ('4h', '1h', '3m', '15m', '5m', '1m')
    if os.getenv('ADAPTIVE_ENGINE_ENABLED', '').lower() in {'1', 'true', 'yes', 'on'}:
        periods += ('1d',)
    completed = {}
    effectiveness_completed = {}
    # Daily IC/ICIR can take several minutes. Never queue another pass while one is running.
    statistics = ThreadPoolExecutor(max_workers=1)
    pending = None
    while not stopped.is_set():
        now = int(time.time())
        try:
            report = tick(completed, now, periods)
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
        # Give the venue collector time to commit the just-closed candle. A late bar retries
        # before the next boundary instead of missing every 1m observation.
        pause = 60 - (time.time() - 8) % 60
        if int(time.time() - 8) // 60 > now // 60:
            pause = 1
        incomplete = any(key[0] == 'retry' and due <= now + 60 for key, due in completed.items())
        stopped.wait(max(1, min(20, pause) if incomplete else pause))
    statistics.shutdown()


if __name__ == '__main__':
    main()
