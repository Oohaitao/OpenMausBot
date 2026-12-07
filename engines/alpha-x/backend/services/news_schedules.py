"""Owner-scoped settings and durable dispatch for the native macro news worker."""
import time
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json
from services.news_collection import write_engine
from services.news_publication import enqueue_digest, macro_dispatch_account, owns_ecosystem_dispatch, require_ecosystem_dispatch


Domain = Annotated[str, Field(min_length=1, max_length=253, pattern=r'^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$')]
SCHEDULE_FIELDS = 'account_id, enabled, interval_hours, next_run_at, revision, values'


class MacroScheduleWrite(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int | None = Field(default=None, gt=0, le=2147483647)
    expected_revision: int = Field(ge=0, le=2147483647)
    enabled: bool
    interval_hours: int = Field(ge=1, le=168)
    source_domains: list[Domain] = Field(default_factory=list, max_length=30)


def _presentation(row):
    if row is None:
        return None
    return {key: row[key] for key in ('account_id', 'enabled', 'interval_hours', 'next_run_at', 'revision')} | {
        'source_domains': (row['values'] or {}).get('source_domains', [])
    }


def read_macro_schedule(owner, account=None):
    with read_engine().connect() as connection:
        if account is not None:
            require_owned_account(account, owner, connection=connection, market_type=None)
        row = connection.execute(text(f'''
            SELECT {SCHEDULE_FIELDS} FROM macro_agent_schedules WHERE owner_id = :owner
        '''), {'owner': owner}).mappings().one_or_none()
    return {'schedule': _presentation(row)}


def save_macro_schedule(owner, request):
    require_ecosystem_dispatch()
    with write_engine().begin() as connection:
        if request.account_id is not None:
            require_owned_account(request.account_id, owner, connection=connection, market_type=None)
        connection.execute(text("SELECT pg_advisory_xact_lock(hashtext('openmausbot.macro_schedule'), :owner)"),
                           {'owner': owner})
        previous = connection.execute(text(f'''
            SELECT {SCHEDULE_FIELDS} FROM macro_agent_schedules WHERE owner_id = :owner FOR UPDATE
        '''), {'owner': owner}).mappings().one_or_none()
        revision = previous['revision'] if previous else 0
        if revision != request.expected_revision:
            raise HTTPException(409, 'MACRO_CONFIG_REVISION_CONFLICT')
        account = macro_dispatch_account(connection, owner)
        values = dict(previous['values'] or {}) if previous else {}
        values['source_domains'] = sorted({domain.lower() for domain in request.source_domains})
        row = connection.execute(text(f'''
            INSERT INTO macro_agent_schedules (owner_id, account_id, enabled, interval_hours, next_run_at, revision, values)
            VALUES (:owner, :account, :enabled, :interval, :due, :revision, CAST(:values AS json))
            ON CONFLICT (owner_id) DO UPDATE SET account_id = EXCLUDED.account_id, enabled = EXCLUDED.enabled,
                interval_hours = EXCLUDED.interval_hours, next_run_at = EXCLUDED.next_run_at,
                revision = EXCLUDED.revision, values = EXCLUDED.values
            RETURNING {SCHEDULE_FIELDS}
        '''), {'owner': owner, 'account': account, 'enabled': request.enabled,
               'interval': request.interval_hours, 'revision': revision + 1,
               'due': int(time.time()) if request.enabled else None,
               'values': canonical_json(values)}).mappings().one()
    return {'schedule': _presentation(row)}


def dispatch_due_macro_schedules():
    if not owns_ecosystem_dispatch():
        return
    now = int(time.time())
    with write_engine().begin() as connection:
        due = connection.execute(text('''
            SELECT owner_id, account_id, interval_hours FROM macro_agent_schedules
            WHERE enabled AND (next_run_at IS NULL OR next_run_at <= :now)
            ORDER BY next_run_at NULLS FIRST, owner_id LIMIT 20 FOR UPDATE SKIP LOCKED
        '''), {'now': now}).all()
        for record in due:
            hours = max(1, min(168, record.interval_hours))
            try:
                enqueue_digest(connection, record.owner_id, None, hours, now)
            except HTTPException as error:
                if error.status_code not in (404, 409):
                    raise
                connection.execute(text('''
                    UPDATE macro_agent_schedules SET enabled = false, next_run_at = NULL, revision = revision + 1
                    WHERE owner_id = :owner
                '''), {'owner': record.owner_id})
                continue
            connection.execute(text('''
                UPDATE macro_agent_schedules SET next_run_at = :due WHERE owner_id = :owner
            '''), {'due': now + hours * 3600, 'owner': record.owner_id})
