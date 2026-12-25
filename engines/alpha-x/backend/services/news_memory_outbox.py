"""Deliver native, versioned macro facts through the existing GBrain client."""
import os
import time
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json
from services.gbrain_client import MemoryRateLimited, MemoryUnavailable, call_memory_tool, committed_fact_receipt, is_internal_configured
from services.memory_epoch import MEMORY_SINCE
from services.news_collection import write_engine
from services.news_publication import owns_ecosystem_dispatch


def _shared_subject():
    slug = f"openmausbot/memory/medium-term/macro-{MEMORY_SINCE}"
    try:
        current = call_memory_tool("get_page", {"slug": slug})
        if current.get("page", current).get("slug") != slug:
            raise MemoryUnavailable("GBRAIN_ENTITY_UNCONFIRMED")
    except MemoryUnavailable as exc:
        if str(exc) != "GBRAIN_NOT_FOUND":
            raise
        result = call_memory_tool("put_page", {
            "slug": slug, "request_id": str(uuid5(NAMESPACE_URL, "entity:" + slug)),
            "content": "---\ntype: entity\ntitle: OpenMausBot 宏观情报\n---\n\n# 宏观情报\n",
            "content_origin": "inferred", "wait_ms": 30000,
        })
        if result.get("state") != "committed":
            raise MemoryUnavailable("GBRAIN_ENTITY_UNCONFIRMED")
    return slug


def _macro_fact(payload):
    # Older deliveries and account-specific envelopes must never become shared material.
    summary = payload["summary"]
    if not summary.get("lesson") or payload.get("domain") != "shared":
        return None
    return canonical_json({k: summary.get(k) for k in ("lesson", "invalidation", "source_ids", "available_at")})


def deliver_macro_memory():
    if not owns_ecosystem_dispatch() or not is_internal_configured() or os.getenv('GBRAIN_INTERNAL_READ_ONLY', '').strip().lower() == 'true':
        return
    now = int(time.time())
    with write_engine().begin() as connection:
        row = connection.execute(text('''
            SELECT o.id, o.owner_id, o.account_id, o.fact_key, o.attempts, o.payload
            FROM ecosystem_memory_outbox o
            JOIN macro_digest_versions d ON d.id = o.payload ->> 'digest_id' AND d.owner_id = o.owner_id
            JOIN ecosystem_agent_jobs j ON j.id = d.news_agent_run_id AND j.owner_id = o.owner_id
                AND j.account_id = o.account_id AND j.state = 'COMPLETED'
            WHERE d.available_at >= :since AND o.state = 'PENDING' AND o.next_attempt_at <= :now AND o.payload ->> 'type' = 'macro_digest'
                AND j.agent_key = 'news' AND j.idempotency_key LIKE 'openmausbot:news:%'
            ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
        '''), {'now': now, 'since': MEMORY_SINCE}).mappings().one_or_none()
        if row is None:
            return
        state, due = 'PENDING', now + min(3600, 15 * 2 ** min(row['attempts'] + 1, 8))
        try:
            require_owned_account(row['account_id'], row['owner_id'], connection=connection, market_type=None)
            shared = _macro_fact(row["payload"])
            entity = _shared_subject() if shared else f'alpha-x-openmausbot-owner-{row["owner_id"]}'
            key = f'openmausbot:macro:{row["owner_id"]}:{row["account_id"]}:{row["fact_key"]}'
            result = call_memory_tool('remember', {
                'entity': entity, 'infer_entity': False,
                'kind': 'belief', 'visibility': 'world' if shared else 'private', 'content_origin': 'inferred',
                'provenance': row['fact_key'], 'fact': shared or canonical_json(row['payload']),
                'request_id': str(uuid5(NAMESPACE_URL, key)),
            })
            receipt = {**committed_fact_receipt(result), 'entity': entity, 'producer': 'OpenMausBot', 'memory_epoch': MEMORY_SINCE}
            state = 'DELIVERED'
        except MemoryRateLimited as error:
            connection.execute(text("""
                UPDATE ecosystem_memory_outbox SET next_attempt_at=:due, receipt=CAST(:receipt AS json)
                WHERE id=:id
            """), {'due': int(time.time()) + error.retry_after, 'receipt': canonical_json({'error_code': str(error)}), 'id': row['id']})
            return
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
