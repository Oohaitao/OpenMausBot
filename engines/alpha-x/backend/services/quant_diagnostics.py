"""Account-scoped diagnostics from the existing quant business stores."""
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account


def diagnostics(owner, account, since, limit):
    values = {'owner': owner, 'account': account, 'since': since, 'limit': limit}
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection)
        records = connection.execute(text('''
            WITH diagnostic AS (
              SELECT id, 'engine' AS source, event_type AS state, target_type,
                target_id, occurred_at AS observed_at, payload ->> 'error_code' AS error_code,
                payload ->> 'reason' AS reason
              FROM adaptive_engine_events WHERE account_id=:account AND owner_id=:owner AND occurred_at >= :since
              UNION ALL
              SELECT id, 'research', state, 'research_job', id,
                CAST(EXTRACT(EPOCH FROM CAST(COALESCE(finished_at,created_at) AS timestamptz)) AS bigint),
                error_code,result ->> 'conclusion'
              FROM adaptive_strategy_research_jobs WHERE account_id=:account AND owner_id=:owner
              UNION ALL
              SELECT id, 'professional', state, agent_key, id,
                CAST(EXTRACT(EPOCH FROM CAST(COALESCE(finished_at,created_at) AS timestamptz)) AS bigint),
                error_code,result -> 'failure' ->> 'error_code'
              FROM ecosystem_agent_jobs WHERE account_id=:account AND owner_id=:owner
            )
            SELECT * FROM diagnostic WHERE observed_at >= :since
            ORDER BY observed_at DESC,source,id LIMIT :limit
        '''), values).mappings()
        return {'items': [dict(row) for row in records]}
