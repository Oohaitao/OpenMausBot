"""Admit scheduled research from the original account plans and queue."""
import json
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.native_initialization import saved_submissions
from services.research_jobs import ACTIVE_INITIALIZATION, DISPATCHER, insert_job, prepare_job
from services.research_topics import TOPIC_DEFAULT_FACTORS, TOPIC_KEYS
from services.research_window import ResearchSubmission


def read_schedule(owner, account):
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection)
        schedule = connection.execute(text('''
            SELECT account_id,enabled,revision,values,next_run_at,last_job_id FROM adaptive_research_schedules
            WHERE account_id=:account AND owner_id=:owner
        '''), {'account': account, 'owner': owner}).mappings().one_or_none()
    return {'items': [dict(schedule)] if schedule else []}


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
    if not preset:
        raise ValueError('RESEARCH_PRESET_REQUIRED')
    if config.get('python_enabled'):
        raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
    latest = dict(connection.execute(text('''
        SELECT factor_name,MAX(timestamp) FROM (
          SELECT factor_name,timestamp FROM factor_values WHERE exchange=:source
            AND symbol=ANY(:symbols) AND COALESCE(available_at,CAST(EXTRACT(EPOCH FROM created_at) AS bigint)) <= :now
            AND timestamp <= :now ORDER BY timestamp DESC LIMIT 2000
        ) AS recent GROUP BY factor_name
    '''), {'source': preset['source'], 'symbols': preset['symbols'], 'now': current}).tuples().all())
    configured = {name for combination in preset.get('factorCombinations', []) for name in combination.get('factors', [])}
    scored = []
    for topic in TOPIC_KEYS:
        policy = options.get(topic, {})
        allowed = set(policy.get('allowed_factor_names', TOPIC_DEFAULT_FACTORS[topic]))
        outside = configured - allowed
        timestamps = [latest[name] for name in allowed if name in latest]
        newest = max(timestamps, default=None)
        age = (current - newest) / 3600 if newest is not None else 10000
        scored.append({'topic_key': topic, 'eligible': bool(allowed) and policy.get('enabled', True) and not outside,
                       'score': round(len(timestamps) * 100 - age, 6), 'latest_factor_at': newest,
                       'available_factor_count': len(timestamps), 'allowlist_count': len(allowed),
                       'invalid_factors': sorted(outside)})
    ranked = sorted(scored, key=lambda item: -item['score'])
    selected = [item['topic_key'] for item in ranked if item['eligible']][:values.get('research_topic_count', 1)]
    audit = {'selector': 'AUTONOMOUS_QUANT_RESEARCHER_CONTEXT_V1', 'as_of': current,
             'selected_topic_keys': selected, 'candidates': ranked, 'context_hash': digest(ranked)}
    requests = [request.model_dump() for topic in selected
                for request in saved_submissions(account, preset, options, topic_override=topic)]
    return requests, audit


def _advance(connection, row, account, current):
    values = dict(row['values'])
    interval = values['increment_seconds']
    params = {'account': row['account_id']}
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
        _save_position(connection, row, {**values, 'status': 'NO_ELIGIBLE_RESEARCH_TOPIC', 'topic_selection': audit},
                       current + interval)
        return
    base = bases[0]
    if not values.get('preset') and values.get('end_mode') != 'FIXED_DATE':
        base = {**base, 'end': current // 60 * 60}
    submission = ResearchSubmission.model_validate(base)
    if submission.account_id != row['account_id']:
        raise ValueError('SCHEDULE_RESEARCH_ACCOUNT_MISMATCH')
    if submission.research_mode == 'AI_PYTHON':
        raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
    request, window, snapshot = prepare_job(connection, row['owner_id'], account, submission)
    identity = digest({'request': request.model_dump(), 'effective_budget': snapshot['effective_budget'],
                       'risk': snapshot['trader_risk_constraints'], 'factor_definitions': snapshot['factor_definitions']})
    key = f'autonomous:{row["account_id"]}:{identity}'
    job = connection.execute(text('''
        SELECT id FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND idempotency_key=:key
    '''), {'owner': row['owner_id'], 'key': key}).scalar_one_or_none()
    status = 'WAITING_FOR_NEW_DATA'
    if job is None:
        job = insert_job(connection, row['owner_id'], row['account_id'], 'RESEARCH', request.model_dump(), {
            'dispatcher': DISPATCHER, 'operation': 'CANDIDATE_RESEARCH', 'phase': 'QUEUED',
            'trigger': 'AUTONOMOUS_PLAN', 'knowledge_asof': current, 'configuration_snapshot': snapshot,
            'window_resolution': window, 'topic_selection': audit, 'schedule_revision': row['revision'],
        }, key)
        status = 'RUNNING'
    remaining = bases[1:]
    _save_position(connection, row, {**values, 'status': 'QUEUED_NEXT_TOPIC' if remaining else status,
        'pending_requests': remaining, 'topic_queue': [item['topic_key'] for item in remaining],
        'last_job_ids': [job], 'selected_topic_keys': audit['selected_topic_keys'] if audit else [],
        'topic_selection': audit}, current + (1 if remaining else interval if status == 'RUNNING' else 60), job)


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
            except (ValueError, ClickHouseError) as error:
                code = str(error) if isinstance(error, ValueError) and str(error).replace('_', '').isalnum() else type(error).__name__
                _save_position(connection, schedule, {**schedule['values'], 'status': code}, current + 60)
