"""Read-only service probes for the Bot project monitor."""
import asyncio
import os
import signal
import time
from threading import Event
from clickhouse_connect.driver.exceptions import ClickHouseError
from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.realtime_cache import COLLECTION_WORKER_KEY, RESEARCH_WORKER_KEY, read_cache


def worker_stop_event():
    stopped = Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stopped.set())
    return stopped


def postgres_ready():
    with read_engine().connect() as connection:
        return connection.execute(text('SELECT 1')).scalar_one() == 1


def clickhouse_ready():
    return get_clickhouse_client().query('SELECT 1').result_rows[0][0] == 1


def redis_ready():
    with Redis.from_url(os.environ['REDIS_URL'], socket_connect_timeout=3, socket_timeout=3) as client:
        return bool(client.ping())


def news_worker_health(heartbeat, now):
    """Keep the existing wire status and publish only aggregate counts from this pass."""
    observed = heartbeat.get("timestamp")
    if type(observed) is not int or observed <= 0:
        return dict(status="unknown")
    if not 0 <= now - observed <= 300:
        return dict(status="unknown", observedAt=observed)
    metrics = heartbeat.get("counts")
    counters = {key: value for key, value in metrics.items()
                if key in ("sources", "failed_sources", "failed_steps")
                and type(value) is int and value >= 0} if isinstance(metrics, dict) else {}
    failed = heartbeat.get("error") is not False or counters.get("failed_sources") or counters.get("failed_steps")
    return dict(status="unavailable" if failed else "available", observedAt=observed, counters=counters)


async def store_health(include_stores=True):
    services = (
        ('postgres', 'DATABASE_URL', postgres_ready),
        ('clickhouse', 'CLICKHOUSE_HOST', clickhouse_ready),
        ('redis', 'REDIS_URL', redis_ready),
    )

    async def observe(service, config, probe):
        if not os.getenv(config):
            return {'id': service, 'status': 'notConfigured'}
        started = time.monotonic()
        try:
            ready = await asyncio.to_thread(probe)
        except (ClickHouseError, RedisError, SQLAlchemyError, OSError, ValueError):
            ready = False
        return {'id': service, 'status': 'available' if ready else 'unavailable',
                'latencyMs': round((time.monotonic() - started) * 1000)}

    async def worker(service,key,owner=None,mode=None):
        if owner and os.getenv(owner)!='openmausbot':
            return {'id':service,'status':'notConfigured'}
        if mode=='live' and os.getenv('QUANT_LIVE_EXECUTION_ENABLED')!='true':
            return {'id':service,'status':'notConfigured'}
        heartbeat=await asyncio.to_thread(read_cache,key)
        if not heartbeat:
            return {'id':service,'status':'unknown'}
        if service == 'newsWorker':
            return {'id': service, **news_worker_health(heartbeat, int(time.time()))}
        report=(heartbeat.get('modes') or {}).get(mode) if mode else heartbeat
        if report is None:
            return {'id':service,'status':'unknown','observedAt':heartbeat.get('observed_at')}
        # Only actual worker-produced counters; no inference of trading permissions.
        counters={name:value for name,value in report.items()
            if name in ('accounts','processed','failures','observed_accounts','passed_accounts','eligible_families',
                        'observed_families','failed_families','incomplete_families')
            and type(value) is int}
        return {'id':service,'status':'unavailable' if report.get('error') or report.get('failures',0) else 'available',
                'observedAt':heartbeat.get('observed_at') or heartbeat.get('timestamp'),
                'counters':counters,'errorCode':report.get('error') if isinstance(report.get('error'),str) else None}

    return await asyncio.gather(*(observe(*service) for service in services if include_stores),
        worker('worker',COLLECTION_WORKER_KEY),
        worker('researchWorker',RESEARCH_WORKER_KEY,'QUANT_RESEARCH_DISPATCH_OWNER'),
        worker('matchingWorker','quant:worker:matching','QUANT_MATCHING_DISPATCH_OWNER'),
        worker('shadowCycleWorker','quant:worker:shadow-cycle','QUANT_SHADOW_DISPATCH_OWNER','shadow'),
        worker('liveCycleWorker','quant:worker:shadow-cycle','QUANT_LIVE_EXECUTION_OWNER','live'),
        worker('shadowRiskWorker','quant:worker:shadow-risk','QUANT_SHADOW_RISK_DISPATCH_OWNER'),
        worker('liveReconciliationWorker','quant:worker:live-reconciliation','QUANT_LIVE_RECONCILIATION_OWNER'),
        worker('liveRiskObservationWorker','quant:worker:live-risk-observation','QUANT_LIVE_RISK_OBSERVATION_OWNER'),
        worker('newsWorker','quant:worker:news'),worker('signalWorker','quant:worker:signal'),
        worker('factorWorker','quant:worker:factor'),worker('memoryWorker','quant:worker:memory'))

async def runtime_service_details():
    def postgres():
        with read_engine().connect() as connection:
            value = connection.execute(text("SELECT current_setting('server_version'), pg_database_size(current_database())")).one()
            return {'version': value[0], 'bytes': value[1]}

    def clickhouse():
        client = get_clickhouse_client()
        version = client.query('SELECT version()').result_rows[0][0]
        size = client.query('SELECT sum(bytes_on_disk) FROM system.parts WHERE active AND database = currentDatabase()').result_rows[0][0]
        return {'version': version, 'bytes': int(size or 0)}

    def redis():
        with Redis.from_url(os.environ['REDIS_URL'], socket_connect_timeout=3, socket_timeout=3) as client:
            server = client.info('server')
            memory = client.info('memory')
            return {'version': server['redis_version'], 'bytes': memory['used_memory']}

    async def inspect(service, key, read):
        if not os.getenv(key):
            return {'id': service, 'status': 'notConfigured'}
        try:
            return {'id': service, 'status': 'available', **await asyncio.to_thread(read)}
        except (ClickHouseError, RedisError, SQLAlchemyError, OSError, ValueError, KeyError):
            return {'id': service, 'status': 'unavailable'}

    return await asyncio.gather(inspect('postgres', 'DATABASE_URL', postgres),
        inspect('clickhouse', 'CLICKHOUSE_HOST', clickhouse), inspect('redis', 'REDIS_URL', redis))


def quant_runtime_configuration():
    from services.canonical_market.source import get_primary_source
    # Deployment environment is authoritative. Never return connection strings or secrets.
    groups={'storage':('DATABASE_URL','SNAPSHOT_DATABASE_URL','CLICKHOUSE_HOST','CLICKHOUSE_PORT','CLICKHOUSE_DATABASE','REDIS_URL'),
        'writers':('QUANT_COLLECTION_WRITE_DATABASE_URL','QUANT_FACTOR_WRITE_DATABASE_URL',
            'QUANT_STRATEGY_WRITE_DATABASE_URL','QUANT_TRADING_WRITE_DATABASE_URL','QUANT_MEMORY_WRITE_DATABASE_URL',
            'QUANT_NEWS_WRITE_DATABASE_URL','QUANT_SIGNAL_WRITE_DATABASE_URL'),
        'memory':('GBRAIN_INTERNAL_URL','GBRAIN_INTERNAL_SOCKET'),
        'roles':('QUANT_PROFESSIONAL_BINDINGS',)}
    flags=('GBRAIN_ENABLED','ADAPTIVE_MEMORY_ENABLED','QUANT_LIVE_EXECUTION_ENABLED','QUANT_OFFLINE_EXPERIENCE_EVALUATION_ENABLED')
    owners=('QUANT_RESEARCH_DISPATCH_OWNER','QUANT_ECOSYSTEM_DISPATCH_OWNER','QUANT_MATCHING_DISPATCH_OWNER','QUANT_SHADOW_DISPATCH_OWNER','QUANT_SHADOW_RISK_DISPATCH_OWNER',
        'QUANT_LIVE_EXECUTION_OWNER','QUANT_LIVE_CAPITAL_OWNER','QUANT_LIVE_RECONCILIATION_OWNER',
        'QUANT_LIVE_RISK_OBSERVATION_OWNER','QUANT_CLASSIC_REFLECTION_OWNER')
    return {'environment':'mainnet','market_source':get_primary_source(),'configuration_owner':'deployment',
        'memory_source':'default','groups':{group:{key:bool((os.getenv(key) or '').strip()) for key in keys} for group,keys in groups.items()},
        'features':{key:os.getenv(key,'').lower() in ('true','1','yes','on') for key in flags},
        'owners':{key:'openmausbot' if os.getenv(key)=='openmausbot' else 'external' if os.getenv(key) else 'not_configured' for key in owners}}
