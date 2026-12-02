"""Durable native research jobs in the existing Alpha-X job and step tables."""
import json
import logging
import os
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid4, uuid5

from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.factor_reads import factor_catalog, lock_factor_catalog
from services.research_backtest import backtest, configuration, prepare_factor_history
from services.research_candidates import build_candidates
from services.research_budget import cancel_check, deadline
from services.research_request import ResearchRequest
from services.research_configuration import topic_factors
from services.research_window import resolve
from services.validation_exposure import register as register_validation_exposure
from services.quant_memory import publish_research_memory


log = logging.getLogger(__name__)
DISPATCHER = 'openmausbot'
ACTIVE_INITIALIZATION = "'REQUESTED','RUNNING','WAITING_NEXT_BATCH','CANCELLING'"


def require_research_dispatch_owner():
    if os.getenv('QUANT_RESEARCH_DISPATCH_OWNER') != DISPATCHER:
        raise ValueError('NATIVE_RESEARCH_DISPATCH_DISABLED')


def _utc():
    return datetime.now(timezone.utc).isoformat()


def submit_replay(owner, submission, version_id, request_key, *, origin=None, validate=False):
    return submit_job(owner, submission, request_key, version_id=version_id, origin=origin, validate=validate)


def submit_job(owner, submission, request_key, *, version_id=None, origin=None, validate=False):
    require_research_dispatch_owner()
    operation = 'CONFIGURED_REPLAY' if version_id else 'CANDIDATE_RESEARCH'
    if not version_id and submission.research_mode == 'AI_PYTHON':
        raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
    intent = digest({'request': submission.model_dump(), 'version_id': version_id})
    key = 'omb:' + ('validate:' if validate else 'replay:' if version_id else 'research:') + request_key
    with strategy_write_engine().begin() as connection:
        require_owned_account(submission.account_id, owner, connection=connection)
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))'),
                           {'key': f'{owner}:{key}'})
        account = connection.execute(text('''
            SELECT id, engine_type, max_leverage FROM accounts
            WHERE id = :account AND user_id = :owner AND is_deleted IS FALSE FOR UPDATE
        '''), {'account': submission.account_id, 'owner': owner}).one()
        existing = connection.execute(text('''
            SELECT id, account_id, state, result FROM adaptive_strategy_research_jobs
            WHERE owner_id = :owner AND idempotency_key = :key
        '''), {'owner': owner, 'key': key}).mappings().one_or_none()
        if existing is not None:
            if (existing['account_id'] != account.id or existing['result'].get('intent_hash') != intent
                    or existing['result'].get('bot_origin') != origin):
                raise ValueError('RESEARCH_REQUEST_CONFLICT')
            return {'state': existing['state'], 'job_id': existing['id']}
        if account.engine_type != 'FACTOR_DRIVEN':
            raise ValueError('FACTOR_DRIVEN_ACCOUNT_REQUIRED')
        if connection.execute(text(f'''
            SELECT EXISTS (SELECT 1 FROM adaptive_strategy_initializations
            WHERE account_id = :account AND status IN ({ACTIVE_INITIALIZATION}))
        '''), {'account': account.id}).scalar_one():
            raise ValueError('STRATEGY_INITIALIZATION_IN_PROGRESS')
        version = connection.execute(text('''
            SELECT id, definition, definition_hash, state, evaluation_id FROM adaptive_strategy_versions
            WHERE id = :version AND owner_id = :owner AND deleted_at IS NULL
        '''), {'version': version_id, 'owner': owner}).mappings().one_or_none() if version_id else None
        if version_id and version is None:
            raise ValueError('STRATEGY_VERSION_NOT_FOUND')
        if validate and version['state'] not in {'DRAFT', 'BACKTESTED'}:
            raise ValueError('REVIEW_VALIDATION_REQUIRES_DRAFT')
        request, window, snapshot = prepare_job(connection, owner, account, submission, version)
        result = {'dispatcher': DISPATCHER, 'operation': operation, 'phase': 'QUEUED',
                  'intent_hash': intent, 'window_resolution': window, 'configuration_snapshot': snapshot,
                  'strategy': dict(version) if version else None, 'formal_validation': validate}
        if origin:
            result['bot_origin'] = origin
        job_id = insert_job(connection, owner, account.id, 'VALIDATION' if version else 'RESEARCH',
                            request.model_dump(), result, key)
    return {'state': 'REQUESTED', 'job_id': job_id}


def prepare_job(connection, owner, account, submission, version=None):
    if account_research_fenced(connection, account.id):
        raise ValueError('RESEARCH_ACCOUNT_FENCED')
    request, window = resolve(submission)
    if not window['coverage_complete']:
        raise ValueError('INCOMPLETE_MINUTE_HISTORY')
    request, snapshot = configuration(connection, account, request.execution_exchange or request.market_source, request)
    if version:
        names = {rule['name'] for rule in version['definition']['factor_requirements']}
    else:
        names = {name for combo in request.factor_combinations for name in combo.factors}
        preference = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
            {'key': f'adaptive.research.topics.{account.id}'}).scalar_one_or_none()
        options = json.loads(preference) if preference else {}
        factor_pool = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
            {'key':f'adaptive.research.factors.{account.id}'}).scalar_one_or_none()
        allowlist = set(topic_factors(request.topic_key,options,json.loads(factor_pool) if factor_pool else {}))
        if names.difference(allowlist) or not allowlist:
            raise ValueError('RESEARCH_TOPIC_FACTOR_NOT_ALLOWED')
        if request.factor_selection=='MANUAL' and (not request.factors or set(request.factors)-allowlist):
            raise ValueError('MANUAL_FACTOR_DISABLED_OR_UNAVAILABLE')
        if request.research_mode=='AI_PYTHON':
            raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
    lock_factor_catalog(connection)
    definitions = {row['name']: row for row in factor_catalog(owner, connection=connection)['factors'] if row['name'] in names}
    if names.difference(definitions):
        raise ValueError('FACTOR_NOT_REGISTERED')
    snapshot['factor_definitions'] = definitions
    return request, window, snapshot


def account_research_fenced(connection, account):
    return connection.execute(text('''
        SELECT CAST(value AS json) ->> 'state' FROM system_configs WHERE key=:key
    '''), {'key': f'adaptive.research.reset.{account}'}).scalar_one_or_none() in {
        'QUIESCING', 'FORGETTING', 'ERASING', 'BLOCKED'}


def insert_job(connection, owner, account, kind, request, result, key):
    job_id = str(uuid4())
    connection.execute(text('''
        INSERT INTO adaptive_strategy_research_jobs
          (id, owner_id, account_id, kind, state, request, result, idempotency_key, created_at)
        VALUES (:id, :owner, :account, :kind, 'REQUESTED', CAST(:request AS json),
                CAST(:result AS json), :key, :created)
    '''), {'id': job_id, 'owner': owner, 'account': account, 'kind': kind, 'request': canonical_json(request),
           'result': canonical_json(result), 'key': key, 'created': _utc()})
    return job_id


def cancel_job(owner, account, job_id):
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        row = connection.execute(text('''
            SELECT state, result FROM adaptive_strategy_research_jobs
            WHERE id = :id AND owner_id = :owner AND account_id = :account FOR UPDATE
        '''), {'id': job_id, 'owner': owner, 'account': account}).mappings().one_or_none()
        if row is None or row['result'].get('dispatcher') != DISPATCHER:
            raise ValueError('RESEARCH_NATIVE_JOB_NOT_FOUND')
        state = row['state']
        if state in ('REQUESTED', 'RUNNING'):
            result = {**row['result'], 'cancel_requested': True}
            if state == 'REQUESTED':
                state = 'CANCELLED'
                result['phase'] = state
            _update(connection, job_id, state, result, None if state == 'RUNNING' else 'RESEARCH_CANCELLED')
    return {'state': state, 'job_id': job_id}


def _update(connection, job_id, state, result, error=None):
    connection.execute(text('''
        UPDATE adaptive_strategy_research_jobs
        SET state = :state, result = CAST(:result AS json), error_code = :error, finished_at = :finished
        WHERE id = :id
    '''), {'id': job_id, 'state': state, 'result': canonical_json(result), 'error': error,
           'finished': _utc() if state in ('COMPLETED', 'FAILED', 'CANCELLED') else None})


def _recover_and_claim(connection):
    abandoned = connection.execute(text('''
        SELECT id, result FROM adaptive_strategy_research_jobs WHERE state = 'RUNNING'
          AND result ->> 'dispatcher' = :dispatcher
          AND CAST(result ->> 'lease_expires_at' AS double precision) <= :now
        FOR UPDATE SKIP LOCKED
    '''), {'dispatcher': DISPATCHER, 'now': time.time()}).mappings().all()
    for row in abandoned:
        cancelled = row['result'].get('cancel_requested')
        state = 'CANCELLED' if cancelled else 'FAILED'
        phase = 'CANCELLED' if cancelled else 'INTERRUPTED'
        error = 'RESEARCH_CANCELLED' if cancelled else 'RESEARCH_LEASE_LOST'
        _update(connection, row['id'], state, {**row['result'], 'phase': phase, 'lease_token': None}, error)
        if row['result'].get('step_id'):
            _finish_step(connection, row['result']['step_id'], state, error)
    row = connection.execute(text('''
        SELECT id, owner_id, account_id, request, result FROM adaptive_strategy_research_jobs
        WHERE state = 'REQUESTED' AND result ->> 'dispatcher' = :dispatcher
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    '''), {'dispatcher': DISPATCHER}).mappings().one_or_none()
    if row is None:
        return None
    result = row['result']
    if account_research_fenced(connection, row['account_id']):
        _update(connection, row['id'], 'FAILED', {**result, 'phase': 'FAILED'}, 'RESEARCH_ACCOUNT_FENCED')
        return None
    seconds = result['configuration_snapshot']['effective_budget']['max_runtime_seconds']
    step_id, lease = str(uuid4()), str(uuid4())
    started = time.time()
    phase = 'REPLAY' if result.get('operation') == 'CONFIGURED_REPLAY' else 'GENERATE_CANDIDATES'
    result = {**result, 'phase': phase, 'step_id': step_id, 'started_at': started,
              'lease_token': lease, 'lease_expires_at': started + seconds + 30}
    _update(connection, row['id'], 'RUNNING', result)
    connection.execute(text('''
        INSERT INTO adaptive_research_steps
          (id, job_id, account_id, seq, step_type, status, input_hash, output_ref, started_at, usage_json)
        VALUES (:id, :job, :account, 1, :phase, 'RUNNING', :input, '{}', :started, '{}')
    '''), {'id': step_id, 'job': row['id'], 'account': row['account_id'],
           'phase': phase, 'input': digest(row['request']), 'started': _utc()})
    return {**dict(row), 'result': result, 'deadline': time.monotonic() + seconds}


def _finish_step(connection, step_id, state, error, output=None):
    connection.execute(text('''
        UPDATE adaptive_research_steps
        SET status = :state, error_code = :error, output_ref = CAST(:output AS json), finished_at = :finished
        WHERE id = :id AND status = 'RUNNING'
    '''), {'id': step_id, 'state': state, 'error': error, 'output': canonical_json(output or {}), 'finished': _utc()})


def _cooperative_check(job):
    recent_check = 0.
    def check():
        nonlocal recent_check
        current = time.monotonic()
        if current - recent_check < 1:
            return
        recent_check = current
        with strategy_write_engine().connect() as connection:
            row = connection.execute(text('''
                SELECT state, result ->> 'lease_token', result ->> 'cancel_requested'
                FROM adaptive_strategy_research_jobs WHERE id = :id
            '''), {'id': job['id']}).one_or_none()
        if row is None or row[0] != 'RUNNING' or row[1] != job['result']['lease_token']:
            raise ValueError('RESEARCH_LEASE_LOST')
        if row[2] == 'true':
            raise ValueError('RESEARCH_CANCELLED')
    return check


def run_once():
    with strategy_write_engine().begin() as connection:
        job = _recover_and_claim(connection)
    if job is None:
        return False
    budget_token = deadline.set(job['deadline'])
    cancel_token = cancel_check.set(_cooperative_check(job))
    report, candidates, receipt, error = None, None, None, None
    try:
        request = ResearchRequest.model_validate(job['request'])
        saved = job['result']
        require_owned_account(job['account_id'], job['owner_id'])
        exposure = register_validation_exposure(job, request, saved['strategy']) if saved.get('formal_validation') else None
        prepare_factor_history(request, saved['configuration_snapshot'], saved['strategy'])
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            require_owned_account(job['account_id'], job['owner_id'], connection=connection)
            if saved.get('operation') == 'CONFIGURED_REPLAY':
                report = backtest(connection, request, saved['configuration_snapshot'], saved['strategy'], owner_id=job['owner_id'])
                if exposure is not None:
                    report['validation_independence'] = exposure
            else:
                candidates, receipt = build_candidates(connection, request, saved['configuration_snapshot'], job,
                    lambda dispatch: _record_professional(job, 'professional_dispatch', dispatch),
                    lambda receipt: _record_professional(job, 'professional_receipt', receipt),
                    lambda field,evidence: _record_professional(job,field,evidence))
    except (ValueError, TypeError, KeyError, HTTPException, ClickHouseError, SQLAlchemyError) as exc:
        error = str(exc) if isinstance(exc, ValueError) and str(exc).replace('_', '').replace(':', '').isalnum() else type(exc).__name__
        log.warning('Quant research job %s interrupted (%s)', job['id'], error)
    finally:
        cancel_check.reset(cancel_token)
        deadline.reset(budget_token)
    with strategy_write_engine().begin() as connection:
        latest = connection.execute(text('''
            SELECT state, result FROM adaptive_strategy_research_jobs WHERE id = :id FOR UPDATE
        '''), {'id': job['id']}).mappings().one_or_none()
        if latest is None or latest['state'] != 'RUNNING' or latest['result'].get('lease_token') != job['result']['lease_token']:
            return True
        result = {**latest['result'], 'lease_token': None}
        if result.get('cancel_requested'):
            error, report, candidates = 'RESEARCH_CANCELLED', None, None
        state = 'CANCELLED' if error == 'RESEARCH_CANCELLED' else 'FAILED' if error else 'COMPLETED'
        if report is not None and result.get('formal_validation'):
            try:
                report = _persist_validation(connection, job, report)
            except ValueError as exc:
                state, error, report = 'FAILED', str(exc), None
        if report is not None:
            result.update(report=report, conclusion=report['state'],
                          dataset={'data_hash': report['dataset_hash'], 'training_cutoff': job['request']['end']})
        if candidates is not None:
            candidates = _persist_candidates(connection, job, candidates)
            supported = [row for row in candidates if row['state'] == 'SUPPORTED']
            conclusion = 'CANDIDATES_READY' if supported else 'NO_SUPPORTED_CANDIDATES'
            reports = [row['report']['dataset_hash'] for row in candidates if 'report' in row]
            result.update(candidates=candidates, professional_receipt=receipt, conclusion=conclusion,
                          qualified_count=len(supported))
            if reports:
                result['dataset'] = {'data_hash': digest(reports), 'training_cutoff': job['request']['end']}
        _update(connection, job['id'], state, {**result, 'phase': state}, error)
        _finish_step(connection, result['step_id'], state, error, {'replay_hash': report['replay_hash']} if report else None)
    if 'dataset' in result and state == 'COMPLETED':
        try:
            publish_research_memory(job['owner_id'], job['account_id'], job['id'])
        except (SQLAlchemyError, HTTPException) as exc:
            log.warning('Research memory staging failed for %s (%s)', job['id'], type(exc).__name__)
    return True


def _persist_validation(connection, job, report):
    account = job['account_id']
    owner = job['owner_id']
    frozen = job['result']['strategy']
    values = {'owner': owner, 'account': account, 'version': frozen['id'], 'hash': frozen['definition_hash']}
    if account_research_fenced(connection, account):
        raise ValueError('RESEARCH_ACCOUNT_FENCED')
    version = connection.execute(text('''
        SELECT state,definition_hash,evaluation_id FROM adaptive_strategy_versions
        WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL FOR UPDATE
    '''), values).mappings().one_or_none()
    if not version or any(version[field] != frozen[field] for field in ('state', 'definition_hash', 'evaluation_id')):
        raise ValueError('CURRENT_EVALUATION_CHANGED')
    evaluation = str(uuid4())
    result = {**report, 'research_job_id': job['id'], 'evaluation_id': evaluation}
    values.update(evaluation=evaluation, dataset=report['dataset_hash'], costs=report['cost_model_hash'],
                  evaluator=report['evaluator_version'], state=report['state'], report=canonical_json(result), created=_utc())
    connection.execute(text('''
        INSERT INTO adaptive_strategy_validation_runs (id,owner_id,strategy_version_id,strategy_hash,dataset_hash,
             cost_model_hash,evaluator_version,state,report,created_at)
        VALUES (:evaluation,:owner,:version,:hash,:dataset,:costs,:evaluator,:state,CAST(:report AS json),:created)
    '''), values)
    connection.execute(text('''
        UPDATE adaptive_strategy_versions SET evaluation_id=:evaluation,
            state=CASE WHEN :state='SUPPORTED' THEN 'SHADOW_VALIDATED' ELSE 'BACKTESTED' END
        WHERE id=:version AND owner_id=:owner
    '''), values)
    now = int(time.time())
    connection.execute(text('''
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
             event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,'STRATEGY_VALIDATION_COMPLETED','research_job',:job,
             :key,:now,:now,CAST(:payload AS json))
    '''), {**values, 'id': str(uuid4()), 'job': job['id'], 'symbol': job['request']['symbol'],
           'key': f"research:{job['id']}:{frozen['id']}", 'now': now,
           'payload': canonical_json({'strategy_version_id': frozen['id'], 'evaluation_id': evaluation,
              'state': 'SHADOW_VALIDATED' if report['state'] == 'SUPPORTED' else 'BACKTESTED'})})
    return result


def _persist_candidates(connection, job, candidates):
    lock_factor_catalog(connection)
    recorded = []
    for index, candidate in enumerate(candidates):
        if candidate['state'] != 'SUPPORTED':
            recorded.append(candidate)
            continue
        version = str(uuid5(NAMESPACE_URL, f'openmausbot:research:{job["id"]}:{index}'))
        template = str(uuid5(NAMESPACE_URL, f'openmausbot:research-template:{version}'))
        evaluation = str(uuid5(NAMESPACE_URL, f'openmausbot:evaluation:{version}'))
        definition = candidate['definition']
        report = {**candidate['report'], 'research_job_id': job['id']}
        values = {'id': version, 'template': template, 'owner': job['owner_id'], 'code': f'omb_{version}',
                  'name': definition['name'], 'family': definition['family'], 'created': _utc(),
                  'definition': canonical_json(definition), 'strategy_hash': candidate['definition_hash'],
                  'evaluation': evaluation, 'dataset_hash': report['dataset_hash'], 'cost_hash': report['cost_model_hash'],
                  'evaluator': report['evaluator_version'], 'report': canonical_json(report)}
        connection.execute(text('''
            INSERT INTO adaptive_strategy_templates (id, owner_id, code, name, family, source_type, created_at)
            VALUES (:template, :owner, :code, :name, :family, 'research', :created)
        '''), values)
        connection.execute(text('''
            INSERT INTO adaptive_strategy_versions (id, template_id, owner_id, version, definition,
                definition_hash, state, evaluation_id, created_at)
            VALUES (:id, :template, :owner, 1, CAST(:definition AS json), :strategy_hash, 'DRAFT', :evaluation, :created)
        '''), values)
        connection.execute(text('''
            INSERT INTO adaptive_strategy_validation_runs (id, owner_id, strategy_version_id, strategy_hash, dataset_hash,
                cost_model_hash, evaluator_version, state, report, created_at)
            VALUES (:evaluation, :owner, :id, :strategy_hash, :dataset_hash, :cost_hash, :evaluator,
                'SUPPORTED', CAST(:report AS json), :created)
        '''), values)
        recorded.append({**candidate, 'report': report, 'strategy_version_id': version, 'evaluation_id': evaluation})
    return recorded


def _record_professional(job, field, evidence):
    with strategy_write_engine().begin() as connection:
        changed = connection.execute(text('''
            UPDATE adaptive_strategy_research_jobs
            SET result = CAST(jsonb_set(CAST(result AS jsonb), ARRAY[:field], CAST(:evidence AS jsonb)) AS json)
            WHERE id = :id AND state = 'RUNNING' AND result ->> 'lease_token' = :lease
              AND (:field = 'professional_receipt' OR COALESCE(result ->> 'cancel_requested', 'false') = 'false')
        '''), {'id': job['id'], 'lease': job['result']['lease_token'], 'field': field,
               'evidence': canonical_json(evidence)}).rowcount
        if not changed:
            raise ValueError('RESEARCH_CANCELLED')
