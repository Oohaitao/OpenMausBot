"""Serial research batches in the original initialization, batch and job tables."""
import json
import time
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import text

from database.connection import strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.research_jobs import (
    ACTIVE_INITIALIZATION, DISPATCHER, account_research_fenced, insert_job, prepare_job, require_research_dispatch_owner,
)
from services.research_configuration import topic_factors
from services.research_configuration_contract import InitializationPolicy
from services.research_window import ResearchSubmission


ACTIVE_JOBS = ('REQUESTED', 'RUNNING')


def _now():
    return datetime.now(timezone.utc).isoformat()


def _setting(connection, key):
    value = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'), {'key': key}).scalar_one_or_none()
    return json.loads(value) if value else {}


def _presets(connection, account_id):
    preset = _setting(connection, f'adaptive.research.preset.{account_id}')
    config = _setting(connection, f'adaptive.research.v25.{account_id}')
    policy = _setting(connection, f'adaptive.initialization.{account_id}')
    options = _setting(connection, f'adaptive.research.topics.{account_id}')
    factor_pool = _setting(connection, f'adaptive.research.factors.{account_id}')
    return preset, config, policy, options, factor_pool


def saved_submissions(account_id, preset, options, *, max_candidates=None, topic_override=None, factor_pool=None, config=None):
    keys = {'FIXED_DATE': 'EXPLICIT', 'LAST_N_DAYS': 'LAST_N_DAYS', 'LAST_N_HOURS': 'LAST_N_HOURS'}
    mode = keys[preset.get('windowMode', 'FIXED_DATE')]
    topic = topic_override or preset.get('topicKey', 'MULTI_FACTOR')
    factors = topic_factors(topic,options,factor_pool or {})
    if not factors:
        raise ValueError('RESEARCH_TOPIC_FACTOR_NOT_ALLOWED')
    selection = preset.get('selection','AUTO')
    manual = [name.strip() for name in preset.get('factors','').split(',') if name.strip()] if selection == 'MANUAL' else []
    if selection == 'MANUAL' and (not manual or set(manual)-set(factors)):
        raise ValueError('MANUAL_FACTOR_DISABLED_OR_UNAVAILABLE')
    combinations = preset.get('factorCombinations') or [{'period': period} for period in preset.get('factorPeriods', [])]
    for symbol in dict.fromkeys(preset['symbols']):
        values = {'account_id': account_id, 'symbol': symbol, 'market_source': preset['source'],
                  'execution_exchange': preset.get('executionExchange'), 'matching_timeframe': preset['period'],
                  'factor_combinations': [{'period': row['period'], 'factors': list(factors)} for row in combinations],
                  'topic_key': topic, 'family': topic, 'factor_selection':selection,'factors':manual,
                  'research_mode': 'AI_PYTHON' if (config or {}).get('python_enabled',preset.get('python',False)) else 'AI_DSL',
                  'use_ai': True, 'max_candidates': max_candidates,
                  'research_goal': f"研究风险偏好：{preset.get('risk', '')}。{preset.get('goal', '')}",
                  'window_mode': mode, 'recent_days': preset.get('recentDays') if mode == 'LAST_N_DAYS' else None,
                  'recent_hours': preset.get('recentHours') if mode == 'LAST_N_HOURS' else None,
                  'start_date': preset.get('startDate', '') if mode == 'EXPLICIT' else None,
                  'end_date': preset.get('endDate') if mode == 'EXPLICIT' else None}
        yield ResearchSubmission.model_validate(values)


def _account(connection, account, owner):
    require_owned_account(account, owner, connection=connection)
    row = connection.execute(text('''
        SELECT id, engine_type, max_leverage FROM accounts
        WHERE id = :account AND user_id = :owner AND is_deleted IS FALSE FOR UPDATE
    '''), {'account': account, 'owner': owner}).one()
    if row.engine_type != 'FACTOR_DRIVEN':
        raise ValueError('FACTOR_DRIVEN_ACCOUNT_REQUIRED')
    return row


def initialize(owner, account, target, key):
    require_research_dispatch_owner()
    key = 'omb:' + key
    with strategy_write_engine().begin() as connection:
        account_row = _account(connection, account, owner)
        args = {'account': account, 'owner': owner, 'key': key}
        previous = connection.execute(text('''
            SELECT id, status, target_template_count FROM adaptive_strategy_initializations
            WHERE account_id=:account AND owner_id=:owner AND idempotency_key=:key
        '''), args).mappings().one_or_none()
        if previous:
            if previous['target_template_count'] != target:
                raise ValueError('INITIALIZATION_IDEMPOTENCY_MISMATCH')
            return {'state': previous['status'], 'initialization_id': previous['id']}
        occupied = connection.execute(text(f'''
            SELECT EXISTS (SELECT 1 FROM adaptive_strategy_initializations WHERE account_id=:account
                AND status IN ({ACTIVE_INITIALIZATION})) OR EXISTS (
                SELECT 1 FROM adaptive_strategy_research_jobs WHERE account_id=:account AND state IN ('REQUESTED','RUNNING'))
        '''), args).scalar_one()
        if occupied:
            raise ValueError('RESEARCH_ALREADY_RUNNING')
        preset, config, policy, options, factor_pool = _presets(connection, account)
        if not preset or not policy:
            raise ValueError('INITIALIZATION_POLICY_AND_PRESET_REQUIRED')
        policy_revision = digest([preset, config, policy, options])
        policy = InitializationPolicy.model_validate(policy).model_dump()
        inputs = list(saved_submissions(account, preset, options, max_candidates=1, factor_pool=factor_pool, config=config))
        if not inputs:
            raise ValueError('RESEARCH_PRESET_REQUIRED')
        frozen = []
        for submission in inputs:
            request, window, snapshot = prepare_job(connection, owner, account_row, submission)
            budget = snapshot['effective_budget']
            if policy['max_total_tokens'] < budget['token_budget'] or policy['max_total_duration'] < budget['max_runtime_seconds']:
                raise ValueError('INITIALIZATION_TOTAL_BUDGET_BELOW_SINGLE_JOB')
            frozen.append({'request': request.model_dump(), 'window': window, 'snapshot': snapshot})
        identifier = str(uuid4())
        args.update(id=identifier, target=target, maximum=policy['max_attempts'], now=_now(),
                    revision=policy_revision, inputs=canonical_json(frozen),
                    frozen=canonical_json({'dispatcher': DISPATCHER, 'groups': {'initialization': policy},
                        'factor_pool_hash': digest(factor_pool)}))
        connection.execute(text('''
            INSERT INTO adaptive_strategy_initializations
                (id, owner_id, account_id, status, target_template_count, completed_template_count,
                 batch_size_limit, total_batch_count, current_batch_number, configuration_revision,
                 frozen_configuration, base_requests, idempotency_key, created_at, updated_at)
            VALUES (:id, :owner, :account, 'REQUESTED', :target, 0, 1, :maximum, 0, :revision,
                    CAST(:frozen AS json), CAST(:inputs AS json), :key, :now, :now)
        '''), args)
    return {'state': 'REQUESTED', 'initialization_id': identifier}


def cancel(owner, account, identifier):
    with strategy_write_engine().begin() as connection:
        _account(connection, account, owner)
        row = connection.execute(text('''
            SELECT * FROM adaptive_strategy_initializations WHERE id=:id AND owner_id=:owner AND account_id=:account
            AND frozen_configuration ->> 'dispatcher'=:dispatcher FOR UPDATE
        '''), {'id': identifier, 'owner': owner, 'account': account, 'dispatcher': DISPATCHER}).mappings().one_or_none()
        if row is None:
            raise ValueError('INITIALIZATION_NOT_FOUND')
        if row['status'] in ('REQUESTED', 'WAITING_NEXT_BATCH', 'RUNNING'):
            state = 'CANCELLING' if row['status'] == 'RUNNING' else 'CANCELLED'
            connection.execute(text('''
                UPDATE adaptive_strategy_initializations SET status=:state,cancel_requested_at=:now,
                    updated_at=:now,finished_at=CASE WHEN :state='CANCELLED' THEN :now ELSE NULL END WHERE id=:id
            '''), {'id': identifier, 'state': state, 'now': _now()})
            _cancel_children(connection, identifier)
        else:
            state = row['status']
    return {'state': state, 'initialization_id': identifier}


def _cancel_children(connection, identifier):
    connection.execute(text('''
        UPDATE adaptive_strategy_research_jobs AS job
        SET result=CAST(CAST(job.result AS jsonb) || '{"cancel_requested":true}' AS json),
            state=CASE WHEN job.state='REQUESTED' THEN 'CANCELLED' ELSE job.state END,
            finished_at=CASE WHEN job.state='REQUESTED' THEN :now ELSE job.finished_at END
        FROM adaptive_strategy_initialization_jobs AS link
        WHERE link.initialization_id=:id AND link.job_id=job.id AND job.state IN ('REQUESTED','RUNNING')
          AND job.result ->> 'dispatcher'=:dispatcher
    '''), {'id': identifier, 'now': _now(), 'dispatcher': DISPATCHER})


def _finish(connection, row, status, reason=None):
    connection.execute(text('''
        UPDATE adaptive_strategy_initializations SET status=:status,failure_code=:reason,updated_at=:now,finished_at=:now
        WHERE id=:id
    '''), {'id': row['id'], 'status': status, 'reason': reason, 'now': _now()})


def _semantic_hash(definition):
    value = {name: item for name, item in definition.items() if name != 'name'}
    for name in ('symbols', 'market_sources', 'factor_timeframes', 'compatible_matching_timeframes'):
        if name in value:
            value[name] = sorted(value[name])
    value['factor_requirements'] = sorted(value['factor_requirements'], key=digest)
    return digest(value)


def _qualify(connection, row, candidates):
    prior = connection.execute(text('''
        SELECT metrics FROM adaptive_strategy_initialization_batches
        WHERE initialization_id=:id AND completed_count > 0
    '''), {'id': row['id']}).scalars()
    seen = {item['semantic_hash'] for metrics in prior for item in metrics.get('accepted', [])
            if 'semantic_hash' in item}
    earlier = connection.execute(text('''
        SELECT definition FROM adaptive_strategy_versions WHERE owner_id=:owner AND created_at<:created
    '''), {'owner': row['owner_id'], 'created': row['created_at']}).scalars()
    seen.update(_semantic_hash(definition) for definition in earlier)
    accepted, rejected = [], []
    for candidate in candidates:
        version, evaluation = candidate.get('strategy_version_id'), candidate.get('evaluation_id')
        evidence = connection.execute(text('''
            SELECT version.definition, version.definition_hash, evaluation.report
            FROM adaptive_strategy_versions AS version
            JOIN adaptive_strategy_validation_runs AS evaluation
              ON evaluation.id=version.evaluation_id AND evaluation.strategy_version_id=version.id
             AND evaluation.owner_id=version.owner_id AND evaluation.strategy_hash=version.definition_hash
            WHERE version.id=:version AND evaluation.id=:evaluation AND version.owner_id=:owner
              AND version.deleted_at IS NULL AND evaluation.state='SUPPORTED'
        '''), {'version': version, 'evaluation': evaluation, 'owner': row['owner_id']}).mappings().one_or_none() if version and evaluation else None
        reason = None
        if not evidence:
            reason = candidate.get('error_code') or 'MISSING_OWNED_EVIDENCE'
        else:
            definition, definition_hash, report = evidence['definition'], evidence['definition_hash'], evidence['report']
            semantic_hash = _semantic_hash(definition)
            gate = report['train_gate']
            if (digest(definition) != definition_hash or candidate['definition_hash'] != definition_hash
                    or report['strategy_hash'] != definition_hash):
                reason = 'EVIDENCE_MISMATCH'
            elif (report['state'] != 'SUPPORTED' or gate['state'] != 'PASSED'
                  or gate['definition_hash'] != definition_hash or gate.get('reasons')):
                reason = 'TRAIN_EVIDENCE_MISSING'
            elif semantic_hash in seen:
                reason = 'DUPLICATE_DSL'
        if reason:
            rejected.append({'strategy_version_id': version, 'reason': reason})
        else:
            seen.add(semantic_hash)
            accepted.append({'strategy_version_id': version, 'evaluation_id': evaluation,
                             'definition_hash': definition_hash, 'semantic_hash': semantic_hash})
    return {'accepted': accepted, 'rejected': rejected}


def advance():
    with strategy_write_engine().begin() as connection:
        rows = connection.execute(text(f'''
            SELECT * FROM adaptive_strategy_initializations WHERE status IN ({ACTIVE_INITIALIZATION})
              AND frozen_configuration ->> 'dispatcher'=:dispatcher ORDER BY updated_at, id LIMIT 20
              FOR UPDATE SKIP LOCKED
        '''), {'dispatcher': DISPATCHER}).mappings().all()
        for row in rows:
            _advance_one(connection, row)


def _advance_one(connection, row):
    policy = row['frozen_configuration']['groups']['initialization']
    elapsed = time.time() - datetime.fromisoformat(row['created_at']).timestamp()
    exhausted = elapsed >= policy['max_total_duration']
    args = {'id': row['id'], 'now': _now()}
    batch = connection.execute(text('''
        SELECT batch.id,batch.status,job.id AS job_id,job.state,job.result,job.error_code
        FROM adaptive_strategy_initialization_batches AS batch
        JOIN adaptive_strategy_initialization_jobs AS link ON link.batch_id=batch.id
        JOIN adaptive_strategy_research_jobs AS job ON job.id=link.job_id
        WHERE batch.initialization_id=:id ORDER BY batch.batch_number DESC LIMIT 1
    '''), args).mappings().one_or_none()
    stopped = row['status'] == 'CANCELLING' or exhausted
    if batch and batch['state'] in ACTIVE_JOBS:
        if stopped:
            _cancel_children(connection, row['id'])
        return
    completed = row['completed_template_count']
    if batch and batch['status'] == 'REQUESTED':
        metrics = {'accepted': [], 'rejected': [], 'job_state': batch['state'], 'error_code': batch['error_code'],
                   'jobs': [{'id': batch['job_id'], 'state': batch['state'], 'error_code': batch['error_code']}]}
        if connection.execute(text('''
            SELECT EXISTS (SELECT 1 FROM adaptive_research_experiments
            WHERE job_id=:job AND account_id=:account AND state IN ('QUEUED','RUNNING'))
        '''), {'job': batch['job_id'], 'account': row['account_id']}).scalar_one():
            return
        if not stopped and batch['state'] == 'COMPLETED':
            metrics.update(_qualify(connection, row, batch['result'].get('candidates', [])))
        limit = min(1, row['target_template_count'] - completed)
        metrics['not_counted_over_target'] = metrics['accepted'][limit:]
        metrics['accepted'] = metrics['accepted'][:limit]
        qualified = len(metrics['accepted'])
        completed += qualified
        connection.execute(text('''
            UPDATE adaptive_strategy_initialization_batches SET status=:status,completed_count=:qualified,
                metrics=CAST(:metrics AS json),finished_at=:now WHERE id=:batch
        '''), {**args, 'batch': batch['id'], 'status': 'CANCELLED' if row['status'] == 'CANCELLING' else 'COMPLETED' if qualified else 'REJECTED',
               'qualified': qualified, 'metrics': canonical_json(metrics)})
        connection.execute(text('''
            UPDATE adaptive_strategy_initializations SET completed_template_count=:completed WHERE id=:id
        '''), {**args, 'completed': completed})
    if stopped:
        _finish(connection, row, 'PARTIAL' if exhausted and completed else 'FAILED' if exhausted else 'CANCELLED',
                'INITIALIZATION_DURATION_LIMIT' if exhausted else None)
        return
    if completed >= row['target_template_count']:
        _finish(connection, row, 'COMPLETED')
        return
    if account_research_fenced(connection, row['account_id']):
        _finish(connection, row, 'FAILED', 'RESEARCH_ACCOUNT_FENCED')
        return
    preset, config, current_policy, options, factor_pool = _presets(connection, row['account_id'])
    frozen_factor_pool = row['frozen_configuration'].get('factor_pool_hash')
    if (digest([preset, config, current_policy, options]) != row['configuration_revision']
            or frozen_factor_pool is not None and digest(factor_pool) != frozen_factor_pool):
        _finish(connection, row, 'FAILED', 'LAB_CONFIGURATION_REVISION_CONFLICT')
        return
    previous_batches = connection.execute(text('''
        SELECT batch.completed_count, job.id, job.request, job.result, job.state, job.error_code
        FROM adaptive_strategy_initialization_batches AS batch
        JOIN adaptive_strategy_initialization_jobs AS link ON link.batch_id=batch.id
        JOIN adaptive_strategy_research_jobs AS job ON job.id=link.job_id
        WHERE batch.initialization_id=:id ORDER BY batch.batch_number DESC
    '''), args).mappings().all()
    usage = [previous['result'].get('usage') for previous in previous_batches]
    if any((meter.get('unconfirmed') or meter.get('calls', 0) and 'budget_tokens_charged' not in meter)
           if meter is not None else
           previous['result'].get('professional_dispatch') and not previous['result'].get('professional_receipt')
           for previous, meter in zip(previous_batches, usage)):
        _finish(connection, row, 'PARTIAL' if completed else 'FAILED', 'INITIALIZATION_USAGE_UNCONFIRMED')
        return
    charged = sum(meter.get('budget_tokens_charged', 0) if meter is not None else
                  (previous['result'].get('professional_receipt') or {}).get('charged_tokens', 0)
                  for previous, meter in zip(previous_batches, usage))
    attempts = row['current_batch_number']
    base = row['base_requests'][attempts % len(row['base_requests'])]
    failures = 0
    for previous in previous_batches:
        if previous['completed_count']:
            break
        failures += 1
    next_budget = base['snapshot']['effective_budget']
    if (attempts >= policy['max_attempts'] or failures >= policy['max_consecutive_failures']
            or charged + next_budget['token_budget'] > policy['max_total_tokens']
            or elapsed + next_budget['max_runtime_seconds'] > policy['max_total_duration']
            or (previous_batches and previous_batches[0]['state'] != 'COMPLETED'
                and policy.get('retry_policy') != 'CONTINUE_WITH_NEW_DIRECTION')):
        _finish(connection, row, 'PARTIAL' if completed else 'FAILED', 'INITIALIZATION_QUALIFIED_COUNT_BELOW_TARGET')
        return
    batch_id = str(uuid4())
    job = insert_job(connection, row['owner_id'], row['account_id'], 'RESEARCH', base['request'],
        {'dispatcher': DISPATCHER, 'operation': 'CANDIDATE_RESEARCH', 'phase': 'QUEUED',
         'configuration_snapshot': base['snapshot'], 'window_resolution': base['window'], 'initialization_id': row['id'],
         'initialization_batch_id': batch_id, 'initialization_batch_number': attempts + 1,
         'trigger': 'STRATEGY_INITIALIZATION', 'research_only': True, 'knowledge_asof': int(time.time()),
         'initialization_exploration': {'policy': policy, 'independence': 'ADAPTIVE_SEQUENCE_WITH_PRIOR_EXPOSURE',
             'prior_topics': [{'job_id': previous['id'], 'goal': previous['request'].get('research_goal'),
                               'conclusion': previous['result'].get('conclusion'), 'error_code': previous['error_code']}
                              for previous in reversed(previous_batches)]}},
        f'omb:initialize:{row["id"]}:{attempts + 1}')
    values = {**args, 'batch': batch_id, 'number': attempts + 1, 'job': job}
    connection.execute(text('''
        INSERT INTO adaptive_strategy_initialization_batches
            (id,initialization_id,batch_number,requested_count,completed_count,status,metrics,started_at)
        VALUES (:batch,:id,:number,1,0,'REQUESTED','{}',:now)
    '''), values)
    connection.execute(text('''
        INSERT INTO adaptive_strategy_initialization_jobs (job_id,initialization_id,batch_id,slot)
        VALUES (:job,:id,:batch,0)
    '''), values)
    connection.execute(text('''
        UPDATE adaptive_strategy_initializations SET status='RUNNING',current_batch_number=:number,updated_at=:now WHERE id=:id
    '''), values)
