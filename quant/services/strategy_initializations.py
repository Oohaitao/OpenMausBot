"""Read durable OpenMausBot Quant initialization and child research receipts."""
from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account


RECEIPT_FIELDS = '''id, account_id, status, target_template_count, completed_template_count,
    batch_size_limit, total_batch_count, current_batch_number, configuration_revision,
    failure_code, created_at, updated_at, finished_at, cancel_requested_at'''


def list_initializations(owner_id, account_id, limit=20, offset=0):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        rows = connection.execute(text(f'''
                SELECT {RECEIPT_FIELDS}, frozen_configuration ->> 'dispatcher' = 'openmausbot' AS native
                FROM adaptive_strategy_initializations
            WHERE owner_id = :owner AND account_id = :account
            ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset
        '''), {'owner': owner_id, 'account': account_id, 'limit':limit+1, 'offset':offset}).mappings().all()
    return {'items': [dict(row) for row in rows[:limit]],'has_more':len(rows)>limit}


def initialization_detail(owner_id, account_id, initialization_id):
    parameters = {'owner': owner_id, 'account': account_id, 'initialization': initialization_id}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        row = connection.execute(text(f'''
            SELECT {RECEIPT_FIELDS}, frozen_configuration -> 'groups' -> 'initialization' AS stop_policy,
                   frozen_configuration ->> 'dispatcher' = 'openmausbot' AS native
            FROM adaptive_strategy_initializations
            WHERE id = :initialization AND owner_id = :owner AND account_id = :account
        '''), parameters).mappings().one_or_none()
        if row is None:
            raise HTTPException(404, 'Initialization not found')
        batches = connection.execute(text('''
            SELECT id, batch_number, status, requested_count, completed_count, metrics, started_at, finished_at
            FROM adaptive_strategy_initialization_batches
            WHERE initialization_id = :initialization ORDER BY batch_number
        '''), parameters).mappings().all()
        jobs = connection.execute(text('''
            SELECT batch.id AS batch_id, job.id, job.request ->> 'symbol' AS symbol,
                   job.request ->> 'research_mode' AS research_mode, job.state, job.error_code,
                   job.result ->> 'phase' AS phase, job.result ->> 'conclusion' AS conclusion
            FROM adaptive_strategy_initialization_batches AS batch
            JOIN adaptive_strategy_initialization_jobs AS link
              ON link.batch_id = batch.id AND link.initialization_id = batch.initialization_id
            JOIN adaptive_strategy_research_jobs AS job ON job.id = link.job_id
            WHERE batch.initialization_id = :initialization AND job.owner_id = :owner AND job.account_id = :account
            ORDER BY batch.batch_number, link.slot
        '''), parameters).mappings().all()
    by_batch = {batch.id: {**dict(batch), 'jobs': []} for batch in batches}
    for job in jobs:
        by_batch[job.batch_id]['jobs'].append({key: value for key, value in job.items() if key != 'batch_id'})
    return {**dict(row), 'batches': list(by_batch.values())}
