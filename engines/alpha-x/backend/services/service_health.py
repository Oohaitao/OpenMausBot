"""Read-only service probes for the Bot project monitor."""
import asyncio
import os
import time
from clickhouse_connect.driver.exceptions import ClickHouseError
from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.realtime_cache import COLLECTION_WORKER_KEY, RESEARCH_WORKER_KEY, read_cache


def postgres_ready():
    with read_engine().connect() as connection:
        return connection.execute(text('SELECT 1')).scalar_one() == 1


def clickhouse_ready():
    return get_clickhouse_client().query('SELECT 1').result_rows[0][0] == 1


def redis_ready():
    with Redis.from_url(os.environ['REDIS_URL'], socket_connect_timeout=3, socket_timeout=3) as client:
        return bool(client.ping())


async def store_health():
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

    async def worker(service, key):
        heartbeat = await asyncio.to_thread(read_cache, key)
        if not heartbeat:
            return {'id': service, 'status': 'unknown'}
        return {'id': service, 'status': 'unavailable' if heartbeat.get('error') else 'available',
                'observedAt': heartbeat.get('observed_at') or heartbeat.get('timestamp')}

    return await asyncio.gather(*(observe(*service) for service in services),
                                worker('worker', COLLECTION_WORKER_KEY), worker('researchWorker', RESEARCH_WORKER_KEY), worker('matchingWorker', 'quant:worker:matching'),
                                worker('shadowCycleWorker', 'quant:worker:shadow-cycle'), worker('shadowRiskWorker', 'quant:worker:shadow-risk'),
                                worker('liveReconciliationWorker', 'quant:worker:live-reconciliation'),
                                worker('liveRiskObservationWorker', 'quant:worker:live-risk-observation'),
                                worker('newsWorker', 'quant:worker:news'), worker('signalWorker', 'quant:worker:signal'),
                                worker('factorWorker', 'quant:worker:factor'), worker('memoryWorker', 'quant:worker:memory'))
