"""Original business log sources, projected into the Bot's owned-account diagnostics."""
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account


SOURCES=('engine','research','professional','agent','execution','memory','matching','legacy_execution')
LEVELS=('INFO','WARNING','ERROR','SUCCESS')


def diagnostics(owner,account,since,limit,*,until=None,source=None,level=None,keyword=None,offset=0):
    values={'owner':owner,'account':account,'since':since,'until':until,'limit':limit,'offset':offset,
        'source':source,'level':level,'keyword':keyword.casefold() if keyword else None}
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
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
