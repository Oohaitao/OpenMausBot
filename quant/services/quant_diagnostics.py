"""Original business log sources, projected into the Bot's owned-account diagnostics."""
import json
import logging
from copy import copy
from logging.handlers import QueueHandler,QueueListener
from queue import Queue,Full
from uuid import uuid4
from redis.exceptions import RedisError
from sqlalchemy import text
from services.canonical_market.realtime_cache import market_redis

from database.connection import read_engine
from services.account_scope import require_owned_account


SOURCES=('engine','research','professional','agent','execution','memory','matching','legacy_execution')
LEVELS=('INFO','WARNING','ERROR','SUCCESS')


def diagnostics(owner,account,since,limit,*,until=None,source=None,level=None,keyword=None,offset=0):
    values={'owner':owner,'account':account,'since':since,'until':until,'limit':limit,'offset':offset,
        'source':source,'level':level,'keyword':keyword.casefold() if keyword else None}
    with read_engine().connect().execution_options(isolation_level="REPEATABLE READ") as connection:
        require_owned_account(account,owner,connection=connection,market_type=None)
        # Preserve original timestamps and references. Never export raw request, response, prompt or credentials.
        base="""
        WITH diagnostic AS (
            SELECT id,'engine' AS source,event_type AS state,target_type,target_id,
                occurred_at::bigint AS observed_at,payload->>'error_code' AS error_code,
                payload->>'reason' AS reason,NULL::text AS snapshot_id,NULL::integer AS latency_ms
            FROM adaptive_engine_events WHERE account_id=:account AND owner_id=:owner
            UNION ALL
            SELECT id,'research',state,'research_job',id,
                EXTRACT(EPOCH FROM CAST(COALESCE(finished_at,created_at) AS timestamptz))::bigint,error_code,NULL,NULL,NULL
            FROM adaptive_strategy_research_jobs WHERE account_id=:account AND owner_id=:owner
            UNION ALL
            SELECT id,'professional',state,agent_key,id,
                EXTRACT(EPOCH FROM CAST(COALESCE(finished_at,created_at) AS timestamptz))::bigint,error_code,result->'failure'->>'error_code',NULL,NULL
            FROM ecosystem_agent_jobs WHERE account_id=:account AND owner_id=:owner
            UNION ALL
            SELECT run_id,'agent',status,agent_key,run_id,
                EXTRACT(EPOCH FROM COALESCE(finished_at,started_at,created_at) AT TIME ZONE 'UTC')::bigint,
                error_code,NULL,snapshot_id,latency_ms FROM agent_runs WHERE account_id=:account
            UNION ALL
            SELECT id,'execution',state,'execution_journal',id,
                EXTRACT(EPOCH FROM CAST(updated_at AS timestamptz))::bigint,
                payload->>'error_code',payload->>'reason',payload->'intent'->>'snapshot_id',NULL
            FROM adaptive_execution_journal WHERE account_id=:account
            UNION ALL
            SELECT id,'memory',status,operation,id,
                EXTRACT(EPOCH FROM updated_at AT TIME ZONE 'UTC')::bigint,error_code,NULL,
                payload->'provenance'->>'snapshot_id',NULL
            FROM pending_memory_receipts WHERE account_id=:account
            UNION ALL
            SELECT id,'matching',state,'strategy_match',id,available_at::bigint,NULL,NULL,NULL,NULL
            FROM adaptive_strategy_match_runs WHERE account_id=:account
            UNION ALL
            SELECT id::text,'legacy_execution',status,action_type,id::text,
                EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC')::bigint,NULL,symbol,NULL,NULL
            FROM hyperliquid_exchange_actions WHERE account_id=:account AND environment='mainnet'
        ), classified AS (
            SELECT *,CASE WHEN error_code IS NOT NULL OR upper(state) IN ('FAILED','ERROR','EXHAUSTED','REJECTED','UNKNOWN') OR upper(state) LIKE '%UNAVAILABLE' THEN 'ERROR'
                WHEN upper(state) IN ('BLOCKED','SKIPPED','CANCELLED','WAIT','INTENT_READY') OR upper(state) LIKE '%BLOCKED' THEN 'WARNING'
                WHEN upper(state) IN ('COMPLETED','SUCCEEDED','SUCCESS','FILLED','PROTECTED','CLOSED','MATURED') OR upper(state) LIKE '%COMPLETED' THEN 'SUCCESS'
                ELSE 'INFO' END AS level
            FROM diagnostic WHERE observed_at>=:since
                AND (CAST(:until AS bigint) IS NULL OR observed_at<=:until)
        ), scoped AS (
            SELECT * FROM classified WHERE (CAST(:source AS text) IS NULL OR source=:source)
                AND (CAST(:keyword AS text) IS NULL OR strpos(lower(concat_ws(' ',id,source,state,target_type,target_id,snapshot_id,error_code,reason)),:keyword)>0)
        ), filtered AS (
            SELECT * FROM scoped WHERE CAST(:level AS text) IS NULL OR level=:level
        )
        """
        records=connection.execute(text(base+"""
            SELECT * FROM filtered ORDER BY observed_at DESC,source,id LIMIT :limit OFFSET :offset
        """),values).mappings().all()
        stats=connection.execute(text(base+"""
            SELECT source,level,count(*) AS count FROM scoped GROUP BY source,level ORDER BY source,level
        """),values).mappings().all()
    total=sum(row['count'] for row in stats if level is None or row['level']==level)
    return {'items':[dict(row) for row in records],'total':total,'groups':[dict(row) for row in stats],
        'offset':offset,'limit':limit,'basis':'PERSISTED_BUSINESS_LOGS'}

# Shared bounded current-process log window. No new service or durable log table.
SYSTEM_LOG_KEY='quant:system-logs'
SYSTEM_LOG_LIMIT=500


class QuantLogHandler(logging.Handler):
    def __init__(self,component):
        super().__init__(logging.INFO)
        self.component=component

    def emit(self,record):
        if not (record.name.startswith('services.') or record.name in ('root','__main__','quant_api')):
            return
        if record.name.endswith('realtime_cache'):
            return  # Never recursively log cache failures into that cache.
        client=market_redis()
        if client is None:
            return
        # Preserve application-authored templates; omit arbitrary raw response bodies,
        # exception messages, request arguments, URLs and formatted credentials.
        message=record.msg if isinstance(record.msg,str) and record.args else None
        safe_message=message if message and len(message)<=300 and not any(
            marker in message.lower() for marker in ('http://','https://','bearer ','password','secret','token=','api_key')) else None
        error_type=record.exc_info[0].__name__ if record.exc_info and record.exc_info[0] else None
        if not error_type and isinstance(record.args,tuple) and record.args:
            last=record.args[-1]
            if isinstance(last,str) and len(last)<=64 and last.isidentifier() and last.endswith(('Error','Exception')):
                error_type=last
        entry={'id':str(uuid4()),'observed_at':int(record.created),
            'level':'ERROR' if record.levelno>=logging.ERROR else 'WARNING' if record.levelno>=logging.WARNING else 'INFO',
            'source':self.component,'module':record.name,
            'category':'system_error' if record.levelno>=logging.WARNING else 'price_update' if 'market' in record.name or self.component=='market_worker' else 'system_event',
            'message':safe_message or record.name,
            'error_type':error_type}
        try:
            with client.pipeline(transaction=True) as pipe:
                pipe.lpush(SYSTEM_LOG_KEY,json.dumps(entry,ensure_ascii=False))
                pipe.ltrim(SYSTEM_LOG_KEY,0,SYSTEM_LOG_LIMIT-1)
                pipe.expire(SYSTEM_LOG_KEY,86400)
                pipe.execute()
        except RedisError:
            pass  # Logging must not affect the trading/collection process.


class QuantLogQueue(QueueHandler):
    def prepare(self,record):
        # Preserve template/argument separation for the sink; never format a raw request.
        return copy(record)

    def enqueue(self,record):
        try:
            self.queue.put_nowait(record)
        except Full:
            pass  # Current log window is best effort, never stall business threads.

    def filter(self,record):
        return (record.name.startswith('services.') or record.name in ('root','__main__','quant_api')) and not record.name.endswith('realtime_cache')


def install_system_logging(component):
    root=logging.getLogger()
    if any(isinstance(handler,QuantLogQueue) for handler in root.handlers):
        return
    queue=Queue(maxsize=SYSTEM_LOG_LIMIT)
    handler=QuantLogQueue(queue)
    handler.setLevel(logging.INFO)
    listener=QueueListener(queue,QuantLogHandler(component),respect_handler_level=True)
    listener.start()
    root.addHandler(handler)
    # The listener belongs to the existing process; no additional worker service.
    handler.listener=listener


def current_system_logs(*,level=None,category=None,keyword=None,limit=100):
    client=market_redis()
    if client is None:
        return {'items':[],'groups':[],'total':0,'status':'notConfigured'}
    try:
        rows=[json.loads(raw) for raw in client.lrange(SYSTEM_LOG_KEY,0,SYSTEM_LOG_LIMIT-1)]
    except (RedisError,ValueError):
        return {'items':[],'groups':[],'total':0,'status':'unavailable'}
    scoped=[row for row in rows if (category is None or row['category']==category) and
        (not keyword or keyword.casefold() in ' '.join(str(row.get(key) or '') for key in ('source','module','message','id')).casefold())]
    groups=[{'level':value,'count':sum(row['level']==value for row in scoped)} for value in ('INFO','WARNING','ERROR')]
    filtered=[row for row in scoped if level is None or row['level']==level]
    return {'items':filtered[:limit],'groups':groups,'total':len(filtered),'status':'available','basis':'CURRENT_PROCESS_WINDOW'}

def diagnostic_detail(owner,account,source,identifier):
    from fastapi import HTTPException
    from services.market_evidence import run_evidence,_safe_evidence
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection,market_type=None)
        if source=='agent':
            return run_evidence(account,identifier)
        # Use only original persisted records. A diagnostic read must not probe a live venue.
        queries={
            'engine':"""SELECT id,event_type,target_type,target_id,symbol,occurred_at,available_at,payload
                FROM adaptive_engine_events WHERE owner_id=:owner AND account_id=:account AND id=:id""",
            'research':"""SELECT id,kind,state,error_code,created_at,finished_at,
                result->'dataset' AS dataset,result->'conclusion' AS conclusion,result->'professional_receipt' AS professional_receipt
                FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND account_id=:account AND id=:id""",
            'professional':"""SELECT id,agent_key,state,error_code,created_at,finished_at,
                result->'professional_receipt' AS professional_receipt,result->'failure' AS failure
                FROM ecosystem_agent_jobs WHERE owner_id=:owner AND account_id=:account AND id=:id""",
            'execution':"""SELECT id,strategy_version_id,intent_id,client_order_id,state,updated_at,
                payload->>'exchange' AS exchange,payload->>'position_action' AS action,
                payload->'intent'->>'symbol' AS symbol,payload->'intent'->>'snapshot_id' AS snapshot_id,
                payload->'exchange_result' AS exchange_result,payload->'reconciliation' AS reconciliation,
                payload->>'error_code' AS error_code
                FROM adaptive_execution_journal WHERE account_id=:account AND id=:id""",
            'memory':"""SELECT p.id,p.operation,p.status,p.attempts,p.max_attempts,p.error_code,p.updated_at,p.next_attempt_at,
                p.payload->>'adaptive_memory_id' AS local_memory_id,p.payload->>'source_id' AS source_id,
                p.payload->>'index_source' AS index_source,p.payload->'delivery_receipt' AS delivery_receipt,
                m.evidence_ref,m.verification_status,m.revoked_at,m.expires_at
                FROM pending_memory_receipts p LEFT JOIN adaptive_memory_records m
                  ON m.id=p.payload->>'adaptive_memory_id' AND m.account_id=p.account_id
                WHERE p.account_id=:account AND p.id=:id""",
            'matching':"""SELECT id,symbol,market_source,matching_timeframe,bar_closed_at,settings_revision,policy_version,
                pool_digest,factor_snapshot_id,selected_version_id,state,candidates,available_at
                FROM adaptive_strategy_match_runs WHERE account_id=:account AND id=:id""",
            'legacy_execution':"""SELECT id,action_type,status,symbol,side,leverage,size,price,notional,created_at
                FROM hyperliquid_exchange_actions WHERE account_id=:account AND environment='mainnet' AND id::text=:id"""
        }
        query=queries.get(source)
        if query is None:
            raise HTTPException(404,'Diagnostic source not found')
        row=connection.execute(text(query),{'owner':owner,'account':account,'id':identifier}).mappings().one_or_none()
        if row is None:
            raise HTTPException(404,'Diagnostic record not found')
        return {'source':source,'record':_safe_evidence(dict(row)),'basis':'PERSISTED_BUSINESS_RECORD'}
