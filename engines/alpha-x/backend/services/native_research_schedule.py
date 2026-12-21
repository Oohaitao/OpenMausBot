"""Admit scheduled research from the original account plans and queue."""
import json
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.native_initialization import saved_submissions
from services.research_jobs import (
    ACTIVE_INITIALIZATION, DISPATCHER, insert_job, prepare_job, python_dispatch_configured,
    require_research_dispatch_owner,
)
from services.professional_quant import binding
from services.strategy_schema import Strict
from services.research_topics import TOPIC_KEYS
from services.research_configuration import topic_factors
from services.research_window import ResearchSubmission


def read_schedule(owner, account):
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection)
        schedule = connection.execute(text('''
            SELECT account_id,enabled,revision,values,next_run_at,last_job_id FROM adaptive_research_schedules
            WHERE account_id=:account AND owner_id=:owner
        '''), {'account': account, 'owner': owner}).mappings().one_or_none()
    return {'items': [dict(schedule)] if schedule else []}



class ResearchScheduleWrite(Strict):
    account_id: int = Field(gt=0, le=2147483647)
    expected_revision: int = Field(ge=0)
    enabled: bool
    interval_hours: int = Field(ge=1, le=168)
    research_topic_count: int = Field(ge=1, le=8)


def save_schedule(owner, request):
    require_research_dispatch_owner()
    account = request.account_id
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        engine = connection.execute(text("""
            SELECT engine_type FROM accounts WHERE id=:account AND user_id=:owner FOR UPDATE
        """), {'account': account, 'owner': owner}).scalar_one()
        if engine != 'FACTOR_DRIVEN':
            raise HTTPException(422, 'FACTOR_DRIVEN_ACCOUNT_REQUIRED')
        previous = connection.execute(text("""
            SELECT account_id,owner_id,enabled,revision,values,next_run_at,last_job_id
            FROM adaptive_research_schedules WHERE account_id=:account FOR UPDATE
        """), {'account': account}).mappings().one_or_none()
        if previous and previous['owner_id'] != owner:
            raise HTTPException(404, 'RESEARCH_SCHEDULE_NOT_FOUND')
        revision = previous['revision'] if previous else 0
        if revision != request.expected_revision:
            raise HTTPException(409, 'RESEARCH_SCHEDULE_REVISION_CONFLICT')
        values = dict(previous['values']) if previous else {}
        preset = _saved_setting(connection, f'adaptive.research.preset.{account}')
        config = _saved_setting(connection, f'adaptive.research.v25.{account}')
        options = _saved_setting(connection, f'adaptive.research.topics.{account}')
        factor_pool = _saved_setting(connection, f'adaptive.research.factors.{account}')
        if not preset and (request.enabled or not previous):
            raise HTTPException(422, 'RESEARCH_PRESET_REQUIRED')
        if request.enabled:
            if not config.get('enabled'):
                raise HTTPException(409, 'RESEARCH_CONFIGURATION_DISABLED')
            if config.get('python_enabled') and not python_dispatch_configured():
                raise HTTPException(409, 'RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
            binding('research')
        interval = request.interval_hours * 3600
        if preset:
            requests = [item.model_dump() for item in saved_submissions(account, preset, options, factor_pool=factor_pool, config=config)]
            if not requests:
                raise HTTPException(422, 'RESEARCH_PRESET_REQUIRED')
            changed = (values.get('preset') != preset or values.get('increment_seconds') != interval
                       or values.get('research_topic_count') != request.research_topic_count)
            values.update(autonomous=True, preset=preset, requests=requests, request=requests[0],
                          end_mode=preset.get('end_mode'), migration_source='UNIFIED_CONFIGURATION_V1')
            if changed:
                for key in ('pending_requests', 'topic_queue', 'topic_selection', 'selected_topic_keys'):
                    values.pop(key, None)
        values.update(increment_seconds=interval, research_topic_count=request.research_topic_count,
                      status='SCHEDULED' if request.enabled else 'PAUSED')
        row = connection.execute(text("""
            INSERT INTO adaptive_research_schedules
                (account_id,owner_id,enabled,revision,values,next_run_at)
            VALUES (:account,:owner,:enabled,:revision,CAST(:values AS json),:due)
            ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled,revision=EXCLUDED.revision,
                values=EXCLUDED.values,next_run_at=EXCLUDED.next_run_at
            RETURNING account_id,enabled,revision,values,next_run_at,last_job_id
        """), {'account': account, 'owner': owner, 'enabled': request.enabled, 'revision': revision + 1,
                'values': canonical_json(values), 'due': int(time.time()) if request.enabled else None}).mappings().one()
    return {'items': [dict(row)]}


def _save_position(connection, row, values, due, job=None):
    connection.execute(text('''
        UPDATE adaptive_research_schedules
        SET values=CAST(:values AS json),next_run_at=:due,last_job_id=COALESCE(:job,last_job_id)
        WHERE account_id=:account AND owner_id=:owner
    '''), {'values': canonical_json(values), 'due': due, 'job': job,
           'account': row['account_id'], 'owner': row['owner_id']})


def _saved_setting(connection, key):
    value = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'), {'key': key}).scalar_one_or_none()
    return json.loads(value) if value else {}


def _topic_requests(connection, row, values, current):
    account = row['account_id']
    preset = _saved_setting(connection, f'adaptive.research.preset.{account}')
    options = _saved_setting(connection, f'adaptive.research.topics.{account}')
    config = _saved_setting(connection, f'adaptive.research.v25.{account}')
    factor_pool = _saved_setting(connection, f'adaptive.research.factors.{account}')
    if not preset:
        raise ValueError('RESEARCH_PRESET_REQUIRED')
    latest = dict(connection.execute(text('''
        SELECT factor_name,MAX(timestamp) FROM (
          SELECT DISTINCT timestamp,factor_name,symbol,period FROM factor_values WHERE exchange IN ('binance','hyperliquid')
            AND symbol=ANY(:symbols) AND COALESCE(available_at,CAST(EXTRACT(EPOCH FROM created_at) AS bigint)) <= :now
            AND timestamp <= :now ORDER BY timestamp DESC LIMIT 2000
        ) AS recent GROUP BY factor_name
    '''), {'source': preset['source'], 'symbols': preset['symbols'], 'now': current}).tuples().all())
    configured = {name for combination in preset.get('factorCombinations', []) for name in combination.get('factors', [])}
    if preset.get('selection') == 'MANUAL':
        configured.update(name.strip() for name in preset.get('factors','').split(',') if name.strip())
    scored = []
    for topic in TOPIC_KEYS:
        policy = options.get(topic, {})
        allowed = set(topic_factors(topic,options,factor_pool))
        outside = configured - allowed
        timestamps = [latest[name] for name in allowed if name in latest]
        newest = max(timestamps, default=None)
        age = (current - newest) / 3600 if newest is not None else 10000
        scored.append({'topic_key': topic, 'eligible': bool(allowed) and policy.get('enabled', True) and not outside,
                       'score': round(len(timestamps) * 100 - age, 6), 'latest_factor_at': newest,
                       'available_factor_count': len(timestamps), 'allowlist_count': len(allowed),
                       'reason': 'CONFIGURED_FACTOR_OUTSIDE_TOPIC_ALLOWLIST' if outside else
                       'RECENT_FACTOR_COVERAGE' if timestamps else 'NO_RECENT_FACTOR_EVIDENCE',
                       'invalid_factors': sorted(outside)})
    ranked = sorted(scored, key=lambda item: -item['score'])
    selected = [item['topic_key'] for item in ranked if item['eligible']][:values.get('research_topic_count', 1)]
    audit = {'selector': 'AUTONOMOUS_QUANT_RESEARCHER_CONTEXT_V1', 'as_of': current,
             'selected_topic_keys': selected, 'candidates': ranked, 'context_hash': digest(ranked)}
    requests = [request.model_dump() for topic in selected
                for request in saved_submissions(account, preset, options, topic_override=topic, factor_pool=factor_pool, config=config)]
    return requests, audit


def _advance(connection, row, account, current):
    values = dict(row['values'])
    interval = values['increment_seconds']
    params = {'account': row['account_id'], 'owner': row['owner_id'], 'job': row['last_job_id']}
    previous = connection.execute(text('''
        SELECT state, error_code, result ->> 'conclusion' AS conclusion
        FROM adaptive_strategy_research_jobs WHERE id=:job AND owner_id=:owner AND account_id=:account
    '''), params).mappings().one_or_none()
    if previous and previous['state'] in {'COMPLETED', 'FAILED', 'CANCELLED'}:
        values['last_completed_job'] = {'id': row['last_job_id'], **dict(previous)}
    busy = connection.execute(text(f'''
        SELECT EXISTS (SELECT 1 FROM adaptive_strategy_initializations WHERE account_id=:account
            AND status IN ({ACTIVE_INITIALIZATION})) OR EXISTS (
          SELECT 1 FROM adaptive_strategy_research_jobs WHERE account_id=:account AND state IN ('REQUESTED','RUNNING'))
    '''), params).scalar_one()
    if busy:
        _save_position(connection, row, {**values, 'status': 'RUNNING'}, current + 15)
        return
    pending = values.get('pending_requests') or []
    if pending:
        bases, audit = pending, values.get('topic_selection')
    elif values.get('preset'):
        bases, audit = _topic_requests(connection, row, values, current)
    else:
        bases = [base for base in values.get('requests', [values.get('request')]) if base]
        audit = None
    if not bases:
        _save_position(connection, row, {**values, 'status': 'NO_ELIGIBLE_RESEARCH_TOPIC', 'topic_selection': audit,
                       'selected_topic_keys': []},
                       current + interval)
        return
    base = bases[0]
    if base.get('use_ai') or base.get('research_mode') in ('AI_DSL', 'AI_PYTHON'):
        enabled_role = connection.execute(text('''
            SELECT EXISTS (SELECT 1 FROM account_agent_configs
                WHERE account_id=:account AND agent_key='research' AND enabled IS TRUE)
        '''), {'account': row['account_id']}).scalar_one()
        if not enabled_role:
            _save_position(connection, row, {**values, 'status': 'RESEARCH_AGENT_DISABLED'}, current + 60)
            return
        binding('research')
    if not values.get('preset') and values.get('end_mode') != 'FIXED_DATE':
        base = {**base, 'end': current // 60 * 60}
    submission = ResearchSubmission.model_validate(base)
    if submission.account_id != row['account_id']:
        raise ValueError('SCHEDULE_RESEARCH_ACCOUNT_MISMATCH')
    try:
        request, window, snapshot = prepare_job(connection, row['owner_id'], account, submission)
    except ValueError as error:
        code = str(error)
        if code == 'RESEARCH_WINDOW_BUDGET_EXCEEDED_180_DAYS':
            _save_position(connection, row, {**values, 'status': 'WAITING_FOR_RANGE_UPDATE'}, current + interval)
        elif code in {'RESEARCH_CLOSED_HISTORY_UNAVAILABLE', 'RESEARCH_DATA_BEFORE_START', 'INCOMPLETE_MINUTE_HISTORY'}:
            _save_position(connection, row, {**values, 'status': 'WAITING_FOR_DATA', 'pending_requests': bases,
                'topic_queue': [item.get('topic_key') or item.get('family') for item in bases], 'topic_selection': audit,
                'selected_topic_keys': audit['selected_topic_keys'] if audit else []}, current + 60)
        else:
            raise
        return
    identity = digest({'request': request.model_dump(), 'configuration_revision': snapshot['revision'],
                       'factor_definitions': snapshot['factor_definitions']})
    key = f'autonomous:{row["account_id"]}:{identity}'
    job = connection.execute(text('''
        SELECT id FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND idempotency_key=:key
    '''), {'owner': row['owner_id'], 'key': key}).scalar_one_or_none()
    status = 'WAITING_FOR_NEW_DATA'
    if job is None:
        from services.review_followup import next_reflection_input
        question = next_reflection_input(connection, row['owner_id'], request, snapshot)
        job = insert_job(connection, row['owner_id'], row['account_id'], 'RESEARCH', request.model_dump(), {
            'dispatcher': DISPATCHER, 'operation': 'CANDIDATE_RESEARCH', 'phase': 'QUEUED',
            **({'reflection_input':question} if question else {}),
            'trigger': 'AUTONOMOUS_PLAN', 'knowledge_asof': current, 'configuration_snapshot': snapshot,
            'window_resolution': window, 'topic_selection': audit, 'schedule_revision': row['revision'],
        }, key)
        status = 'RUNNING'
    remaining = bases[1:]
    _save_position(connection, row, {**values, 'status': 'QUEUED_NEXT_TOPIC' if remaining else status,
        'pending_requests': remaining, 'topic_queue': [item.get('topic_key') or item.get('family') for item in remaining],
        'last_job_ids': [job] if status == 'RUNNING' else values.get('last_job_ids', []), 'selected_topic_keys': audit['selected_topic_keys'] if audit else [],
        'topic_selection': audit}, current + (1 if remaining else interval if status == 'RUNNING' else 60),
        job if status == 'RUNNING' else None)


def dispatch_due_research():
    current = int(time.time())
    with read_engine().connect() as connection:
        due = connection.execute(text('''
            SELECT account_id,owner_id FROM adaptive_research_schedules
            WHERE enabled IS TRUE AND next_run_at <= :now ORDER BY next_run_at,account_id LIMIT 8
        '''), {'now': current}).mappings().all()
    for candidate in due:
        arguments = {**dict(candidate), 'now': current}
        with strategy_write_engine().begin() as connection:
            account = connection.execute(text('''
                SELECT id,max_leverage FROM accounts WHERE id=:account_id AND user_id=:owner_id
                  AND engine_type='FACTOR_DRIVEN' AND is_deleted IS FALSE FOR UPDATE SKIP LOCKED
            '''), arguments).one_or_none()
            if account is None:
                continue
            schedule = connection.execute(text('''
                SELECT * FROM adaptive_research_schedules WHERE account_id=:account_id AND owner_id=:owner_id
                  AND enabled IS TRUE AND next_run_at <= :now FOR UPDATE
            '''), arguments).mappings().one_or_none()
            if schedule is None:
                continue
            try:
                _advance(connection, schedule, account, current)
            except (ValueError, ClickHouseError, HTTPException) as error:
                code = error.detail if isinstance(error, HTTPException) else str(error) if isinstance(error, ValueError) and str(error).replace('_', '').isalnum() else type(error).__name__
                _save_position(connection, schedule, {**schedule['values'], 'status': code}, current + 60)
