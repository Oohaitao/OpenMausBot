"""Deliver native, versioned macro facts through the existing GBrain client."""
import os
import time
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json
from services.gbrain_client import SOURCE, MemoryUnavailable, call_memory_tool
from services.news_collection import write_engine
from services.news_publication import owns_ecosystem_dispatch


def deliver_macro_memory():
    if (not owns_ecosystem_dispatch() or not os.getenv('GBRAIN_MCP_URL')
            or 'write' not in os.getenv('GBRAIN_OAUTH_SCOPE', '').split()):
        return
    now = int(time.time())
    with write_engine().begin() as connection:
        row = connection.execute(text('''
            SELECT o.id, o.owner_id, o.account_id, o.fact_key, o.attempts, o.payload
            FROM ecosystem_memory_outbox o
            JOIN macro_digest_versions d ON d.id = o.payload ->> 'digest_id' AND d.owner_id = o.owner_id
            JOIN ecosystem_agent_jobs j ON j.id = d.news_agent_run_id AND j.owner_id = o.owner_id
                AND j.account_id = o.account_id AND j.state = 'COMPLETED'
            WHERE o.state = 'PENDING' AND o.next_attempt_at <= :now AND o.payload ->> 'type' = 'macro_digest'
                AND j.agent_key = 'news' AND j.idempotency_key LIKE 'openmausbot:news:%'
            ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
        '''), {'now': now}).mappings().one_or_none()
        if row is None:
            return
        state, due = 'PENDING', now + min(3600, 15 * 2 ** min(row['attempts'] + 1, 8))
        try:
            require_owned_account(row['account_id'], row['owner_id'], connection=connection)
            entity = f'alpha-x-openmausbot-owner-{row["owner_id"]}'
            key = f'openmausbot:macro:{row["owner_id"]}:{row["account_id"]}:{row["fact_key"]}'
            result = call_memory_tool('remember', {
                'entity': entity, 'infer_entity': False,
                'kind': 'belief', 'visibility': 'private', 'content_origin': 'inferred',
                'provenance': row['fact_key'], 'fact': canonical_json(row['payload']),
                'request_id': str(uuid5(NAMESPACE_URL, key)),
            })
            remote_id = result.get('id')
            remote_source = result.get('source_id') or result.get('sourceId')
            if (remote_source not in (None, SOURCE) or result.get('state') not in (None, 'committed')
                    or result.get('status') not in ('inserted', 'duplicate', 'superseded')
                    or type(remote_id) not in (str, int) or not 0 < len(str(remote_id)) <= 100):
                raise MemoryUnavailable('GBRAIN_MACRO_WRITE_NOT_COMMITTED')
            state = 'DELIVERED'
            receipt = {'memory_id': str(remote_id), 'source_id': SOURCE, 'entity': entity, 'producer': 'OpenMausBot'}
        except MemoryUnavailable as error:
            receipt = {'error_code': str(error)}
        except HTTPException as error:
            if error.status_code != 404:
                raise
            state, receipt = 'CANCELLED', {'error_code': 'MACRO_ACCOUNT_UNAVAILABLE'}
        connection.execute(text('''
            UPDATE ecosystem_memory_outbox SET state = :state, attempts = attempts + 1,
                next_attempt_at = :due, receipt = CAST(:receipt AS json) WHERE id = :id
        '''), {'state': state, 'due': due, 'receipt': canonical_json(receipt), 'id': row['id']})
