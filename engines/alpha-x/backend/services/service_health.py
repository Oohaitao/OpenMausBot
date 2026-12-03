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

    async def worker(service,key,owner=None,mode=None):
        if owner and os.getenv(owner)!='openmausbot':
            return {'id':service,'status':'notConfigured'}
        if mode=='live' and os.getenv('QUANT_LIVE_EXECUTION_ENABLED')!='true':
            return {'id':service,'status':'notConfigured'}
        heartbeat=await asyncio.to_thread(read_cache,key)
        if not heartbeat:
            return {'id':service,'status':'unknown'}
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

    return await asyncio.gather(*(observe(*service) for service in services),
        worker('worker',COLLECTION_WORKER_KEY),
        worker('researchWorker',RESEARCH_WORKER_KEY),
        worker('matchingWorker','quant:worker:matching','QUANT_MATCHING_DISPATCH_OWNER'),
        worker('shadowCycleWorker','quant:worker:shadow-cycle','QUANT_SHADOW_DISPATCH_OWNER','shadow'),
        worker('liveCycleWorker','quant:worker:shadow-cycle','QUANT_LIVE_EXECUTION_OWNER','live'),
        worker('shadowRiskWorker','quant:worker:shadow-risk','QUANT_SHADOW_RISK_DISPATCH_OWNER'),
        worker('liveReconciliationWorker','quant:worker:live-reconciliation','QUANT_LIVE_RECONCILIATION_OWNER'),
        worker('liveRiskObservationWorker','quant:worker:live-risk-observation','QUANT_LIVE_RISK_OBSERVATION_OWNER'),
        worker('newsWorker','quant:worker:news'),worker('signalWorker','quant:worker:signal'),
        worker('factorWorker','quant:worker:factor'),worker('memoryWorker','quant:worker:memory'))

def quant_runtime_configuration():
    from services.canonical_market.source import get_primary_source
    # Deployment environment is authoritative. Never return connection strings or secrets.
    groups={'storage':('DATABASE_URL','CLICKHOUSE_HOST','REDIS_URL'),
        'writers':('QUANT_COLLECTION_WRITE_DATABASE_URL','QUANT_FACTOR_WRITE_DATABASE_URL',
            'QUANT_STRATEGY_WRITE_DATABASE_URL','QUANT_TRADING_WRITE_DATABASE_URL','QUANT_MEMORY_WRITE_DATABASE_URL',
            'QUANT_NEWS_WRITE_DATABASE_URL','QUANT_SIGNAL_WRITE_DATABASE_URL'),
        'memory':('GBRAIN_MCP_URL','GBRAIN_OAUTH_TOKEN_URL','GBRAIN_CLIENT_ID','GBRAIN_CLIENT_SECRET'),
        'roles':('QUANT_PROFESSIONAL_BINDINGS',)}
    flags=('GBRAIN_ENABLED','ADAPTIVE_MEMORY_ENABLED','QUANT_LIVE_EXECUTION_ENABLED','QUANT_OFFLINE_EXPERIENCE_EVALUATION_ENABLED')
    owners=('QUANT_MATCHING_DISPATCH_OWNER','QUANT_SHADOW_DISPATCH_OWNER','QUANT_SHADOW_RISK_DISPATCH_OWNER',
        'QUANT_LIVE_EXECUTION_OWNER','QUANT_LIVE_CAPITAL_OWNER','QUANT_LIVE_RECONCILIATION_OWNER',
        'QUANT_LIVE_RISK_OBSERVATION_OWNER','QUANT_CLASSIC_REFLECTION_OWNER')
    return {'environment':'mainnet','market_source':get_primary_source(),'configuration_owner':'deployment',
        'memory_source':'default','groups':{group:{key:bool((os.getenv(key) or (os.getenv('GBRAIN_TOKEN_URL') if key=='GBRAIN_OAUTH_TOKEN_URL' else '') or '').strip()) for key in keys} for group,keys in groups.items()},
        'features':{key:os.getenv(key,'').lower() in ('true','1','yes','on') for key in flags},
        'owners':{key:'openmausbot' if os.getenv(key)=='openmausbot' else 'external' if os.getenv(key) else 'not_configured' for key in owners}}
