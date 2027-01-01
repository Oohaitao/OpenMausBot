"""Durable native research jobs in the OpenMausBot Quant job and step tables."""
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
from services.canonical_market.source import require_market_instrument
from services.equity_factors import equity_research_baselines
from services.evidence_hash import canonical_json, digest
from services.factor_reads import factor_catalog, lock_factor_catalog
from services.research_backtest import backtest, configuration, prepare_factor_history
from services.research_candidates import build_candidates, run_equity_research
from services.research_budget import cancel_check, deadline, python_token_budget
from services.research_request import EquityResearchRequest, ResearchRequest
from services.research_topics import equity_topic_catalog
from services.trading_risk_policy import configured_limits
from services.research_configuration import topic_factors, shared_research_resources
from services.research_configuration_contract import ResearchConfig
from services.research_python_contract import deployment_enabled
from services.research_window import resolve
from services.validation_exposure import register as register_validation_exposure
from services.validation_exposure import (equity_holdout_overlaps, read_equity_holdout, REFLECTION_RESERVATION,
                                          reserve_reflection_holdout, reflection_holdout_report)
from services.quant_memory import publish_research_memory
from services.research_capabilities import step_receipts_for_job


log = logging.getLogger(__name__)
DISPATCHER = 'openmausbot'
ACTIVE_INITIALIZATION = "'REQUESTED','RUNNING','WAITING_NEXT_BATCH','CANCELLING'"


def require_research_dispatch_owner():
    if os.getenv('QUANT_RESEARCH_DISPATCH_OWNER') != DISPATCHER:
        raise ValueError('NATIVE_RESEARCH_DISPATCH_DISABLED')


def python_dispatch_configured():
    return (deployment_enabled('RESEARCH_PYTHON_ENABLED') and bool(os.getenv('RESEARCH_PYTHON_UID'))
            and bool(os.getenv('RESEARCH_PYTHON_GID')))


def _utc():
    return datetime.now(timezone.utc).isoformat()


def submit_replay(owner, submission, version_id, request_key, *, origin=None, validate=False):
    return submit_job(owner, submission, request_key, version_id=version_id, origin=origin, validate=validate)


def submit_revalidation(owner, account_id, version_id, request_key, *, submission=None,
                        expected_evaluation_id=None, expected_risk_policy_version=None, origin=None):
    from services.native_initialization import _presets, saved_submissions

    require_research_dispatch_owner()
    intent = digest({'account_id': account_id, 'version_id': version_id,
                     'expected_evaluation_id': expected_evaluation_id,
                     'expected_risk_policy_version': expected_risk_policy_version,
                     'request': submission.model_dump() if submission else None})
    key = 'omb:revalidate:' + request_key
    with strategy_write_engine().begin() as connection:
        require_owned_account(account_id, owner, connection=connection)
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))'),
                           {'key': f'{owner}:{key}'})
        account = connection.execute(text('''
            SELECT id, engine_type, max_leverage FROM accounts
            WHERE id = :account AND user_id = :owner AND is_deleted IS FALSE FOR UPDATE
        '''), {'account': account_id, 'owner': owner}).one()
        existing = connection.execute(text('''
            SELECT id, account_id, state, result FROM adaptive_strategy_research_jobs
            WHERE owner_id = :owner AND idempotency_key = :key
        '''), {'owner': owner, 'key': key}).mappings().one_or_none()
        if existing is not None:
            if (existing['account_id'] != account.id or existing['result'].get('intent_hash') != intent
                    or existing['result'].get('bot_origin') != origin):
                raise ValueError('RESEARCH_REQUEST_CONFLICT')
            return {'state': existing['state'], 'job_id': existing['id'], 'strategy_version_id': version_id,
                    'expected_evaluation_id': existing['result'].get('expected_evaluation_id'),
                    'risk_policy_version': existing['result'].get('risk_policy_version')}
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
              AND COALESCE(definition->>'market_type', 'CRYPTO') = 'CRYPTO' FOR SHARE
        '''), {'version': version_id, 'owner': owner}).mappings().one_or_none()
        if version is None:
            raise ValueError('STRATEGY_VERSION_NOT_FOUND')
        if version['state'] not in {'APPROVED', 'SUSPENDED'}:
            raise ValueError('REVALIDATION_REQUIRES_APPROVED_OR_SUSPENDED')
        if expected_evaluation_id is not None and version['evaluation_id'] != expected_evaluation_id:
            raise ValueError('CURRENT_EVALUATION_CHANGED')
        if submission is None:
            preset, config, _, options, factor_pool = _presets(connection, account.id)
            if not preset:
                raise ValueError('RESEARCH_PRESET_REQUIRED')
            matches = [item for item in saved_submissions(account.id, preset, options,
                         topic_override=version['definition']['family'], factor_pool=factor_pool, config=config)
                       if item.symbol in version['definition']['symbols']
                       and item.market_source in version['definition']['market_sources']]
            if not matches:
                raise ValueError('REVALIDATION_PRESET_SCOPE_MISMATCH')
            submission = matches[0]
            if expected_risk_policy_version is not None:
                venue = connection.execute(text("""
                    SELECT CASE WHEN a.execution_mode='LIVE' AND m.exchange IS NOT NULL
                                THEN m.exchange ELSE s.values->>'market_source' END
                    FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
                    LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
                    WHERE a.id=:account
                """), {'account': account.id}).scalar_one_or_none()
                if venue:
                    submission = submission.model_copy(update={'execution_exchange': venue})
        elif submission.account_id != account.id:
            raise ValueError('RESEARCH_REQUEST_CONFLICT')
        request, window, snapshot = prepare_job(connection, owner, account, submission, version)
        risk_version = digest(snapshot['trader_risk_constraints'])
        if expected_risk_policy_version is not None and risk_version != expected_risk_policy_version:
            raise ValueError('REVALIDATION_RISK_POLICY_CHANGED')
        result = {'dispatcher': DISPATCHER, 'operation': 'CONFIGURED_REPLAY', 'phase': 'QUEUED',
                  'intent_hash': intent, 'window_resolution': window, 'configuration_snapshot': snapshot,
                  'strategy': dict(version), 'formal_validation': True, 'revalidation': True,
                  'expected_evaluation_id': version['evaluation_id'], 'risk_policy_version': risk_version,
                  'trigger': 'STRATEGY_REVALIDATION'}
        if origin:
            result['bot_origin'] = origin
        job_id = insert_job(connection, owner, account.id, 'REVALIDATE', request.model_dump(), result, key)
    return {'state': 'REQUESTED', 'job_id': job_id, 'strategy_version_id': version_id,
            'expected_evaluation_id': version['evaluation_id'], 'risk_policy_version': risk_version}


def revalidation_status(owner, account_id, version_id):
    params = {'owner': owner, 'account': account_id, 'version': version_id}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account_id, owner, connection=connection)
        version = connection.execute(text('''
            SELECT id, state, definition_hash, evaluation_id FROM adaptive_strategy_versions
            WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL
          AND COALESCE(definition->>'market_type', 'CRYPTO') = 'CRYPTO'
        '''), params).mappings().one_or_none()
        if version is None:
            raise HTTPException(404, 'Strategy version not found')
        job = connection.execute(text('''
            SELECT id, state, error_code, created_at, finished_at, result
            FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND kind='REVALIDATE'
              AND result -> 'strategy' ->> 'id' = :version
            ORDER BY created_at DESC, id DESC LIMIT 1
        '''), params).mappings().one_or_none()
        review = connection.execute(text('''
            SELECT id, evaluation_id, definition_hash FROM strategy_review_sessions
            WHERE owner_id=:owner AND account_id=:account AND strategy_version_id=:version AND state='APPROVED'
            ORDER BY closed_at DESC, id DESC LIMIT 1
        '''), params).mappings().one_or_none() if version['evaluation_id'] else None
    report = (job['result'].get('report') or {}) if job else {}
    approval_current = bool(version['state'] == 'APPROVED' and review
                            and review['evaluation_id'] == version['evaluation_id']
                            and review['definition_hash'] == version['definition_hash'])
    return {
        'strategy_version_id': version_id,
        'version_state': version['state'],
        'evaluation_id': version['evaluation_id'],
        'approval_current': approval_current,
        'review_id': review['id'] if approval_current else None,
        'job': {
            'job_id': job['id'],
            'state': job['state'],
            'error_code': job['error_code'],
            'conclusion': job['result'].get('conclusion'),
            'expected_evaluation_id': job['result'].get('expected_evaluation_id'),
            'risk_policy_version': report.get('risk_policy_version') or job['result'].get('risk_policy_version'),
            'evaluation_id': report.get('evaluation_id'),
            'evaluation_state': report.get('state'),
            'out_of_sample': False,
            'created_at': job['created_at'],
            'finished_at': job['finished_at'],
        } if job else None,
    }


def submit_job(owner, submission, request_key, *, version_id=None, origin=None, validate=False):
    require_research_dispatch_owner()
    if submission.capability_experiment_id and (version_id or submission.research_mode != 'AI_PYTHON'):
        raise ValueError('RESEARCH_CAPABILITY_REQUIRES_PYTHON')
    operation = 'CONFIGURED_REPLAY' if version_id else 'CANDIDATE_RESEARCH'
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
              AND COALESCE(definition->>'market_type', 'CRYPTO') = 'CRYPTO'
        '''), {'version': version_id, 'owner': owner}).mappings().one_or_none() if version_id else None
        if version_id and version is None:
            raise ValueError('STRATEGY_VERSION_NOT_FOUND')
        if version:
            from services.research_campaign import require_public_replay

            require_public_replay(connection, owner, version_id)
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


def submit_equity_job(owner, submission, request_key, *, autonomous=False):
    require_research_dispatch_owner()
    if submission.capability_experiment_id and (submission.strategy is not None or submission.research_mode != 'AI_PYTHON'):
        raise ValueError('RESEARCH_CAPABILITY_REQUIRES_PYTHON')
    request = submission.model_dump()
    intent = digest(request)
    key = 'omb:equity-research:' + request_key
    with strategy_write_engine().begin() as connection:
        require_owned_account(submission.account_id, owner, connection=connection, market_type='US_EQUITY')
        connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), {'owner': owner})
        product = require_market_instrument('US_EQUITY', submission.instrument_id, connection=connection)
        account = connection.execute(text("""
            SELECT id, engine_type, max_leverage
            FROM accounts WHERE id=:account AND user_id=:owner AND NOT is_deleted FOR UPDATE
        """), {'owner': owner, 'account': submission.account_id}).mappings().one()
        if account.engine_type != 'FACTOR_DRIVEN' or account_research_fenced(connection, account.id):
            raise ValueError('EQUITY_RESEARCH_ACCOUNT_UNAVAILABLE')
        existing = connection.execute(text("""
            SELECT id, state, result FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND idempotency_key=:key
        """), {'owner': owner, 'key': key}).mappings().one_or_none()
        if existing is not None:
            if existing.result.get('intent_hash') != intent:
                raise ValueError('RESEARCH_REQUEST_CONFLICT')
            return {'state': existing.state, 'job_id': existing.id, 'market_type': 'US_EQUITY'}
        if autonomous:
            active = connection.execute(text("""
                SELECT id, state FROM adaptive_strategy_research_jobs
                WHERE owner_id=:owner AND account_id=:account AND state IN ('REQUESTED','RUNNING')
                  AND request->>'market_type'='US_EQUITY'
                ORDER BY created_at DESC LIMIT 1
            """), {'owner': owner, 'account': account.id}).mappings().one_or_none()
            if active:
                return {'state': active.state, 'job_id': active.id, 'market_type': 'US_EQUITY'}
        baselines = equity_research_baselines(connection, product, submission.benchmark_instrument_id)
        if baselines['baseline'] is None:
            raise ValueError('EQUITY_BASELINE_MAPPING_UNAVAILABLE')
        topic = next(item for item in equity_topic_catalog(product, has_baseline=True)
                     if item['key'] == submission.topic_key)
        if topic['status'] == 'unavailable':
            raise ValueError(topic['reason'])
        if equity_holdout_overlaps(connection, owner, product, submission.start, submission.end):
            raise ValueError('EQUITY_RESEARCH_OVERLAPS_RESERVED_HOLDOUT')
        limits = configured_limits(connection, account.id, product['venue'], account.max_leverage).model_dump()
        settings = shared_research_resources(connection, owner, account.id)
        config = ResearchConfig.model_validate({key: settings[key] for key in ResearchConfig.model_fields if key in settings})
        if not config.enabled or config.training_initial_equity is None:
            raise ValueError('LAB_CONFIGURATION_REQUIRED')
        if config.research_fee_rate is None or config.research_slippage is None:
            raise ValueError('RESEARCH_COST_CONFIGURATION_REQUIRED')
        request.update(fee_rate=config.research_fee_rate, slippage=config.research_slippage,
                       cost_source='saved_account_research_costs')
        if submission.research_mode == 'AI_PYTHON' and (not config.python_enabled or not python_dispatch_configured()):
            raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
        study_hash = None
        if submission.strategy is None:
            study = {key: request[key] for key in ('topic_key', 'start', 'end', 'roster_id', 'reference_instrument_id',
                                                    'crypto_reference_source', 'crypto_reference_symbol',
                                                    'research_goal', 'research_mode')}
            study_hash = digest({**study, **baselines, 'names': sorted(set(submission.names))})
            duplicate = connection.execute(text("""
                SELECT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs
                    WHERE owner_id=:owner AND account_id=:account AND result->>'baseline_study_hash'=:study
                      AND request->>'instrument_id'<>:instrument
                      AND (state IN ('REQUESTED','RUNNING')
                           OR (state='COMPLETED' AND result->'report'->>'state'='REPLAYED')))
            """), {'owner': owner, 'account': account.id, 'study': study_hash,
                   'instrument': submission.instrument_id}).scalar_one()
            if duplicate:
                raise ValueError('EQUITY_BASELINE_STUDY_ALREADY_EXISTS')
        result = {'dispatcher': DISPATCHER, 'operation': 'EQUITY_RESEARCH', 'phase': 'QUEUED', 'intent_hash': intent,
                  'baseline_study_hash': study_hash,
                  **({'trigger':'AUTONOMOUS_PLAN'} if autonomous else {}),
                  'configuration_snapshot': {'risk': limits, 'initial_equity': config.training_initial_equity,
                                             'effective_budget': {'max_runtime_seconds': config.max_runtime_seconds,
                                                                  'token_budget': python_token_budget(config.token_budget, submission.token_budget)
                                                                  if submission.research_mode == 'AI_PYTHON' else config.token_budget,
                                                                  'compact_phase_budget': submission.research_mode == 'AI_PYTHON',
                                                                  'python_enabled': config.python_enabled,
                                                                  'python_timeout_seconds': config.python_timeout_seconds,
                                                                  'minimum_total_trades': config.minimum_total_trades,
                                                                  'minimum_final_net_return_percent': config.minimum_final_net_return_percent},
                                             'product': product, 'topic': topic, **baselines}}
        request.update(market_type='US_EQUITY', market_source=product['venue'], symbol=product['venue_symbol'])
        job_id = insert_job(connection, owner, account.id, 'RESEARCH', request, result, key)
    return {'state': 'REQUESTED', 'job_id': job_id, 'market_type': 'US_EQUITY'}


def submit_equity_autonomous(owner, account, request_key):
    """Choose a covered research candidate from the existing pool and saved research configuration."""
    from services.canonical_market.source import catalog_with_equity_baselines
    from services.canonical_market.equity_market import EquityRepository

    require_research_dispatch_owner()
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type='US_EQUITY')
        settings = shared_research_resources(connection, owner, account)
        config = ResearchConfig.model_validate({k: settings[k] for k in ResearchConfig.model_fields if k in settings})
        if not config.enabled or config.training_initial_equity is None:
            raise ValueError('LAB_CONFIGURATION_REQUIRED')
        if config.research_fee_rate is None or config.research_slippage is None:
            raise ValueError('RESEARCH_COST_CONFIGURATION_REQUIRED')
        active = connection.execute(text("""
            SELECT id, state FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND state IN ('REQUESTED','RUNNING')
              AND request->>'market_type'='US_EQUITY'
            ORDER BY created_at DESC LIMIT 1
        """), {'owner': owner, 'account': account}).mappings().one_or_none()
        if active:
            return {'state': active.state, 'job_id': active.id, 'market_type': 'US_EQUITY'}
        history = connection.execute(text("""
            SELECT request->>'instrument_id', request->>'topic_key', COUNT(*)
            FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND request->>'market_type'='US_EQUITY'
            GROUP BY 1,2
        """), {'owner': owner, 'account': account}).all()
    counts = {(instrument, topic): count for instrument, topic, count in history}
    catalog = catalog_with_equity_baselines('US_EQUITY')
    pool = catalog.get('research_pool', {}).get('baselines', [])
    products = {item['instrument_id']: item for item in catalog['instruments']}
    if not pool:
        raise ValueError('EQUITY_RESEARCH_POOL_EMPTY')
    now = int(time.time())
    end = now // 60 * 60
    start = end - 5 * 86400
    repo = EquityRepository()
    choices = []
    # Other topics require issuer, cross-section, benchmark or settlement evidence.
    for baseline in pool:
        instrument = baseline['instrument_id']
        product = products.get(instrument)
        if not product:
            continue
        bars = repo.bars(instrument, start, end, limit=1000, known_at=now)
        if len(bars) < 60:
            continue
        sessions = {bar['session_status'] for bar in bars}
        for topic in equity_topic_catalog(product, has_baseline=True):
            key = topic['key']
            if key != 'ES10' and not (key == 'ES02' and 'OVERNIGHT' in sessions) and not (key == 'ES03' and 'REGULAR' in sessions):
                continue
            choices.append((counts.get((instrument, key), 0), -len(bars), instrument, key, topic))
    if not choices:
        raise ValueError('EQUITY_RESEARCH_DATA_UNAVAILABLE')
    _, _, instrument, key, topic = min(choices, key=lambda row: row[:4])
    mode = 'AI_PYTHON' if config.python_enabled else 'AI_DSL'
    submission = EquityResearchRequest(account_id=account, instrument_id=instrument,
        topic_key=key, start=start, end=end, names=topic['default_factors'],
        fee_rate=config.research_fee_rate, slippage=config.research_slippage,
        cost_source='saved_account_research_costs', research_goal=topic['objective'], research_mode=mode)
    return submit_equity_job(owner, submission, request_key, autonomous=True)


def equity_job(owner, account, job_id=None, **filters):
    if job_id is None:
        from services.strategy_research_history import list_research_jobs
        return list_research_jobs(owner, account, equity=True, **filters)
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type='US_EQUITY')
        job = connection.execute(text("""
            SELECT id, state, request, result, error_code, created_at, finished_at
            FROM adaptive_strategy_research_jobs
            WHERE id=:id AND owner_id=:owner AND account_id=:account AND request->>'market_type'='US_EQUITY'
        """), {'id': job_id, 'owner': owner, 'account': account}).mappings().one_or_none()
    if job is None:
        raise HTTPException(404, 'Equity research job not found')
    from services.research_math import summary
    from services.strategy_research_history import failure_hint
    return {**dict(job), 'next_action':failure_hint(job['error_code']),
            'math_evidence': summary((job['result'] or {}).get('report') or {})}


def _dispatch_reflection_holdout(owner, account, holdout_id):
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        if account_research_fenced(connection, account):
            return
        row = connection.execute(text("""
            SELECT e.payload, j.request, j.result->'configuration_snapshot' AS snapshot,
                   s.definition, s.definition_hash, s.state, s.evaluation_id
            FROM adaptive_validation_exposures e
            JOIN adaptive_strategy_research_jobs j ON j.owner_id=e.owner_id AND j.account_id=:account
                AND j.id=e.payload->>'training_job_id' AND j.state='COMPLETED'
            JOIN adaptive_strategy_versions s ON s.id=e.strategy_version_id AND s.owner_id=e.owner_id
                AND s.deleted_at IS NULL AND s.definition_hash=e.payload->>'definition_hash'
            JOIN adaptive_research_schedules a ON a.owner_id=e.owner_id AND a.account_id=:account AND a.enabled
            WHERE e.id=:id AND e.owner_id=:owner AND e.window_end<=EXTRACT(EPOCH FROM now())
                AND e.payload->>'exposure_reason'=:reason
            FOR UPDATE OF e
        """), {'account': account, 'id': holdout_id, 'owner': owner, 'reason': REFLECTION_RESERVATION}).mappings().one_or_none()
        if not row:
            return
        key = 'omb:reflection-holdout:' + holdout_id
        if connection.execute(text("""
            SELECT id FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND idempotency_key=:key
        """), {'owner': owner, 'key': key}).scalar():
            return
        proof = row.payload
        if digest([row.request, row.snapshot, row.definition_hash, proof['start'], proof['end']]) != proof['validation_plan_hash']:
            raise ValueError('REFLECTION_HOLDOUT_PLAN_CHANGED')
        request = ResearchRequest.model_validate({**row.request, 'start': proof['start'], 'end': proof['end'],
            'window_mode': 'EXPLICIT', 'recent_hours': None, 'recent_days': None})
        strategy = {k: row[k] for k in ('definition', 'definition_hash', 'state', 'evaluation_id')}
        result = {'dispatcher': DISPATCHER, 'operation': 'CONFIGURED_REPLAY', 'phase': 'QUEUED',
                  'holdout': proof, 'strategy': {**strategy, 'id': proof['strategy_version_id']},
                  'configuration_snapshot': row.snapshot, 'formal_validation': False}
        return insert_job(connection, owner, account, 'VALIDATION', request.model_dump(), result, key)


def dispatch_reserved_holdouts():
    """Only continue explicitly reserved windows with no existing attempt."""
    from services.validation_exposure import EQUITY_RESERVATION
    with read_engine().connect() as connection:
        due = connection.execute(text("""
            SELECT e.owner_id, e.payload->>'account_id' AS account, e.id, e.payload->>'exposure_reason' AS reason
            FROM adaptive_validation_exposures e
            WHERE e.payload->>'exposure_reason' IN (:reason,:reflection) AND e.window_end <= EXTRACT(EPOCH FROM now())
              AND NOT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs j
                  WHERE j.owner_id=e.owner_id AND j.result->'holdout'->>'holdout_id'=e.id)
            ORDER BY e.window_end
        """), {'reason': EQUITY_RESERVATION, 'reflection': REFLECTION_RESERVATION}).all()
    for owner, account, holdout, reason in due:
        try:
            dispatch = _dispatch_reflection_holdout if reason == REFLECTION_RESERVATION else submit_equity_holdout_run
            dispatch(owner, int(account), holdout)
        except (ValueError, HTTPException) as error:
            log.warning('Reserved research window %s unavailable: %s', holdout, error)


def submit_equity_holdout_run(owner, account, holdout_id, *, retry=False, retry_job_id=None):
    require_research_dispatch_owner()
    holdout = read_equity_holdout(owner, account, holdout_id)
    if holdout['state'] != 'DUE':
        raise ValueError('EQUITY_HOLDOUT_WINDOW_NOT_ENDED')
    key = 'omb:equity-holdout-run:' + holdout_id
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection, market_type='US_EQUITY')
        connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), {'owner': owner})
        existing = connection.execute(text("""
            SELECT id, state, result->'report'->>'state' AS report_state
            FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND result->>'operation'='EQUITY_HOLDOUT'
              AND result->'holdout'->>'holdout_id'=:holdout
            ORDER BY created_at DESC, id DESC LIMIT 1
        """), {'owner': owner, 'account': account, 'holdout': holdout_id}).mappings().one_or_none()
        if existing is not None:
            if not retry and retry_job_id != existing.id:
                return {'state': existing.state, 'job_id': existing.id, 'holdout_id': holdout_id}
            if existing.state not in ('FAILED', 'CANCELLED') and not (
                    existing.state == 'COMPLETED' and existing.report_state == 'UNAVAILABLE'):
                raise ValueError('EQUITY_HOLDOUT_ATTEMPT_NOT_RETRYABLE')
            key += ':' + existing.id
        elif retry_job_id is not None:
            raise ValueError('EQUITY_HOLDOUT_ATTEMPT_NOT_FOUND')
        training = connection.execute(text("""
            SELECT job.request, job.result->'configuration_snapshot' AS config, version.definition, version.definition_hash
            FROM adaptive_strategy_research_jobs job
            JOIN adaptive_strategy_versions version ON version.owner_id=job.owner_id
                AND version.id=job.result->'report'->>'strategy_version_id' AND version.deleted_at IS NULL
            WHERE job.id=:training AND job.owner_id=:owner AND job.account_id=:account AND job.state='COMPLETED'
                AND version.id=:version AND version.definition->>'account_id'=CAST(:account AS text)
        """), {'training': holdout['training_job_id'], 'owner': owner, 'account': account,
               'version': holdout['strategy_version_id']}).mappings().one_or_none()
        if training is None or digest(training.definition) != holdout['definition_hash']:
            raise ValueError('EQUITY_HOLDOUT_TRAINING_VERSION_MISMATCH')
        if not holdout.get('baseline') or training.config.get('baseline') != holdout['baseline']:
            raise ValueError('EQUITY_HOLDOUT_BASELINE_REVALIDATION_REQUIRED')
        plan = {'definition_hash': training.definition_hash, 'request': training.request,
                'training_configuration': training.config, 'window': [holdout['start'], holdout['end']]}
        if digest(plan) != holdout['validation_plan_hash']:
            raise ValueError('EQUITY_HOLDOUT_PLAN_CHANGED')
        request = {**training.request, 'start': holdout['start'], 'end': holdout['end'],
                   'strategy': training.definition, 'research_mode': 'AI_DSL'}
        request.pop('capability_experiment_id', None)
        result = {'dispatcher': DISPATCHER, 'operation': 'EQUITY_HOLDOUT', 'phase': 'QUEUED',
                  'configuration_snapshot': training.config, 'holdout': holdout}
        job_id = insert_job(connection, owner, account, 'VALIDATION', request, result, key)
    return {'state': 'REQUESTED', 'job_id': job_id, 'holdout_id': holdout_id}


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
        if request.research_mode == 'AI_PYTHON':
            resources = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                {'key': f'adaptive.research.v25.{account.id}'}).scalar_one_or_none()
            if not resources:
                raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
            saved = json.loads(resources)
            config = ResearchConfig.model_validate({key: value for key, value in saved.items()
                                                   if key in ResearchConfig.model_fields})
            if not config.python_enabled or not python_dispatch_configured():
                raise ValueError('RESEARCH_PYTHON_RUNTIME_UNAVAILABLE')
            snapshot['research_resources'] = config.model_dump()
            snapshot['effective_budget'] = {**snapshot['research_resources'], **snapshot['effective_budget']}
            # Only new AI_PYTHON jobs; the saved account settings and earlier frozen jobs remain intact.
            snapshot['effective_budget']['token_budget'] = python_token_budget(
                snapshot['effective_budget']['token_budget'], submission.token_budget)
            snapshot['effective_budget']['compact_phase_budget'] = True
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
        require_owned_account(account, owner, connection=connection, market_type=None)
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


def resume_job(owner, account, job_id):
    from services.research_python_workflow import resume_status

    require_research_dispatch_owner()
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        connection.execute(text('SELECT id FROM accounts WHERE id=:account FOR UPDATE'), {'account': account}).one()
        job = connection.execute(text('''
            SELECT id,owner_id,account_id,state,request,result,error_code,finished_at
            FROM adaptive_strategy_research_jobs
            WHERE id=:job AND owner_id=:owner AND account_id=:account FOR UPDATE
        '''), {'job': job_id, 'owner': owner, 'account': account}).mappings().one_or_none()
        if job is None or job['result'].get('dispatcher') != DISPATCHER:
            raise ValueError('RESEARCH_NATIVE_JOB_NOT_FOUND')
        if job['state'] in ('REQUESTED', 'RUNNING') and job['result'].get('resume_count'):
            return {'state': job['state'], 'job_id': job_id}
        if job['state'] != 'FAILED':
            raise ValueError('RESEARCH_CONTINUATION_NOT_CONFIRMED')
        if account_research_fenced(connection, account):
            raise ValueError('RESEARCH_ACCOUNT_FENCED')
        campaign = job['result'].get('campaign_id')
        if connection.execute(text('''
            SELECT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs
            WHERE account_id=:account AND state IN ('REQUESTED','RUNNING') AND id<>:job
              AND (:campaign IS NULL OR COALESCE(result ->> 'campaign_id', '') <> :campaign))
        '''), {'account': account, 'job': job_id, 'campaign': campaign}).scalar_one():
            raise ValueError('RESEARCH_ALREADY_RUNNING')
        status = resume_status(connection, job)
        if not status['available']:
            raise ValueError(status['reason'])
        result = job['result']
        _update(connection, job_id, 'REQUESTED', {**result, 'phase': 'QUEUED_RESUME',
                'continuation_available': False, 'resume_count': result.get('resume_count', 0) + 1,
                'lease_token': None, 'resume_remaining_runtime_seconds': status['remaining_runtime_seconds']})
    return {'state': 'REQUESTED', 'job_id': job_id}


def _update(connection, job_id, state, result, error=None):
    connection.execute(text('''
        UPDATE adaptive_strategy_research_jobs
        SET state = :state, result = CAST(:result AS json), error_code = :error, finished_at = :finished
        WHERE id = :id
    '''), {'id': job_id, 'state': state, 'result': canonical_json(result), 'error': error,
           'finished': _utc() if state in ('COMPLETED', 'FAILED', 'CANCELLED') else None})


def _recover_and_claim(connection):
    abandoned = connection.execute(text('''
        SELECT id, owner_id, account_id, kind, request, result FROM adaptive_strategy_research_jobs WHERE state = 'RUNNING'
          AND result ->> 'dispatcher' = :dispatcher
          AND CAST(result ->> 'lease_expires_at' AS double precision) <= :now
        FOR UPDATE SKIP LOCKED
    '''), {'dispatcher': DISPATCHER, 'now': time.time()}).mappings().all()
    for row in abandoned:
        cancelled = row['result'].get('cancel_requested')
        state = 'CANCELLED' if cancelled else 'FAILED'
        phase = 'CANCELLED' if cancelled else 'INTERRUPTED'
        error = 'RESEARCH_CANCELLED' if cancelled else 'RESEARCH_LEASE_LOST'
        result = {**row['result'], 'phase': phase, 'lease_token': None}
        if not cancelled:
            _record_continuation(connection, row, result, error)
        _update(connection, row['id'], state, result, error)
        if row['result'].get('step_id'):
            _finish_step(connection, row['result']['step_id'], state, error)
    row = connection.execute(text('''
        SELECT id, owner_id, account_id, kind, request, result FROM adaptive_strategy_research_jobs
        WHERE state = 'REQUESTED' AND result ->> 'dispatcher' = :dispatcher
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    '''), {'dispatcher': DISPATCHER}).mappings().one_or_none()
    if row is None:
        return None
    result = row['result']
    if account_research_fenced(connection, row['account_id']):
        _update(connection, row['id'], 'FAILED', {**result, 'phase': 'FAILED'}, 'RESEARCH_ACCOUNT_FENCED')
        return None
    seconds = (result['resume_remaining_runtime_seconds'] if result.get('resume_count') else
               result['configuration_snapshot']['effective_budget']['max_runtime_seconds'])
    step_id, lease = str(uuid4()), str(uuid4())
    started = time.time()
    phase = ('CLASSIC_BACKTEST' if result.get('operation') == 'CLASSIC_PROGRAM_REPLAY' else
             'REPLAY' if result.get('operation') in {'CONFIGURED_REPLAY', 'EQUITY_RESEARCH', 'EQUITY_HOLDOUT'} else
             'PYTHON_RESEARCH' if row['request'].get('research_mode') == 'AI_PYTHON' else 'GENERATE_CANDIDATES')
    result = {**result, 'phase': phase, 'step_id': step_id, 'started_at': result.get('started_at', started),
              'lease_token': lease, 'lease_expires_at': started + seconds + 30}
    _update(connection, row['id'], 'RUNNING', result)
    connection.execute(text('''
        INSERT INTO adaptive_research_steps
          (id, job_id, account_id, seq, step_type, status, input_hash, output_ref, started_at, usage_json)
        VALUES (:id, :job, :account,
            (SELECT COALESCE(MAX(seq),0)+1 FROM adaptive_research_steps WHERE job_id=:job),
            :phase, 'RUNNING', :input, '{}', :started, '{}')
    '''), {'id': step_id, 'job': row['id'], 'account': row['account_id'],
           'phase': phase, 'input': digest(row['request']), 'started': _utc()})
    return {**dict(row), 'result': result, 'deadline': time.monotonic() + seconds}


def _record_continuation(connection, job, result, error):
    if job['request'].get('research_mode') != 'AI_PYTHON' or 'python_workflow' not in result:
        return
    from services.research_workflow_journal import resume_status

    status = resume_status(connection, {**job, 'state': 'FAILED', 'result': result,
                            'error_code': error, 'finished_at': _utc()})
    result['continuation_available'] = status['available']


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


def _check_research_risk(job):
    """Reject stale queued work and changed policies without rewriting frozen evidence."""
    saved = job['result']
    snapshot = saved['configuration_snapshot']
    equity = saved.get('operation') in {'EQUITY_RESEARCH', 'EQUITY_HOLDOUT'}
    key = 'risk' if equity else 'trader_risk_constraints'
    account = job['account_id']
    with read_engine().connect() as connection:
        require_owned_account(account, job['owner_id'], connection=connection,
                              market_type='US_EQUITY' if equity else 'CRYPTO')
        limits = configured_limits(connection, account)
    if (job['request'].get('account_id') != account or not equity and snapshot.get('account_id') != account
            or digest(snapshot.get(key)) != digest(limits.model_dump())):
        raise ValueError('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')


def run_once():
    with strategy_write_engine().begin() as connection:
        job = _recover_and_claim(connection)
    if job is None:
        return False
    budget_token = deadline.set(job['deadline'])
    cancel_token = cancel_check.set(_cooperative_check(job))
    report, candidates, receipt, error = None, None, None, None
    try:
        saved = job['result']
        if saved.get('operation') == 'CLASSIC_PROGRAM_REPLAY':
            raise ValueError('CLASSIC_BACKTEST_RETIRED')
        _check_research_risk(job)
        if saved.get('operation') in {'EQUITY_RESEARCH', 'EQUITY_HOLDOUT'}:
            fields = EquityResearchRequest.model_fields
            request = EquityResearchRequest.model_validate({key: value for key, value in job['request'].items() if key in fields})
            with read_engine().connect() as connection:
                report, receipt = run_equity_research(connection, request, saved['configuration_snapshot'], job,
                    lambda field,evidence: _record_professional(job,field,evidence))
        else:
            request = ResearchRequest.model_validate(job['request'])
            exposure = register_validation_exposure(job, request, saved['strategy']) if saved.get('formal_validation') else None
            frozen = saved.get('frozen_dataset')
            if not saved.get('python_workflow') and not frozen:
                prepare_factor_history(request, saved['configuration_snapshot'], saved.get('strategy'))
            with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
                require_owned_account(job['account_id'], job['owner_id'], connection=connection)
                if saved.get('operation') == 'CONFIGURED_REPLAY':
                    if frozen:
                        from services.research_frozen_replay import replay_candidate

                        report = replay_candidate(request, saved['configuration_snapshot'], frozen, saved['strategy'])
                    else:
                        report = backtest(connection, request, saved['configuration_snapshot'], saved['strategy'], owner_id=job['owner_id'])
                    if saved.get('campaign_id'):
                        from services.research_math import selection_evidence
                        report['math_evidence'] = selection_evidence(report['segments']['rolling_replay'].get('math_evidence'),
                            saved.get('trial_family'), saved['strategy']['definition_hash'])
                        report.update(campaign_id=saved['campaign_id'], global_freeze_hash=saved['global_freeze_hash'])
                    if exposure is not None:
                        report['validation_independence'] = exposure
                elif request.research_mode == 'AI_PYTHON':
                    from services.research_python_workflow import run_python_workflow

                    candidates, receipt = run_python_workflow(connection, request, saved['configuration_snapshot'], job)
                else:
                    candidates, receipt = build_candidates(connection, request, saved['configuration_snapshot'], job,
                        lambda dispatch: _record_professional(job, 'professional_dispatch', dispatch),
                        lambda receipt: _record_professional(job, 'professional_receipt', receipt),
                        lambda field,evidence: _record_professional(job,field,evidence))
        _check_research_risk(job)
    except (ValueError, TypeError, KeyError, HTTPException, ClickHouseError, SQLAlchemyError) as exc:
        report, candidates = None, None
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
        if report and result.get('operation') == 'EQUITY_RESEARCH':
            experiment = report.get('experiment') or {}
            if experiment.get('state') in ('FAILED','TIMED_OUT','CANCELLED'):
                error = experiment.get('error_code') or report.get('reason') or 'EQUITY_PYTHON_EXPERIMENT_FAILED'
        state = 'CANCELLED' if error == 'RESEARCH_CANCELLED' else 'FAILED' if error else 'COMPLETED'
        holdout = (result.get('holdout') or {}).get('exposure_reason') == REFLECTION_RESERVATION
        if report is not None and (result.get('formal_validation') or holdout):
            try:
                if holdout:
                    report = reflection_holdout_report(connection, job, report)
                if not report.get('holdout_unavailable'):
                    report = _persist_validation(connection, job, report, evidence_only=holdout)
            except ValueError as exc:
                state, error, report = 'FAILED', str(exc), None
        if report is not None and result.get('operation') == 'EQUITY_RESEARCH' and report['state'] == 'REPLAYED':
            identifier = str(uuid5(NAMESPACE_URL, 'openmausbot:equity-research:' + job['id']))
            template = str(uuid5(NAMESPACE_URL, 'openmausbot:research-template:' + identifier))
            definition = report['strategy']['definition']
            evaluation = str(uuid5(NAMESPACE_URL, 'openmausbot:equity-evaluation:' + job['id']))
            ready = report['train_gate']['state'] == 'PASSED'
            report.update(strategy_version_id=identifier, research_job_id=job['id'],
                          replay_hash=digest(report['segments']['rolling_replay']))
            args = {'id': identifier, 'template': template, 'owner': job['owner_id'], 'code': f'omb_{identifier}',
                    'name': definition['name'], 'family': definition['family'], 'created': _utc(),
                    'definition': canonical_json(definition), 'hash': report['strategy']['definition_hash'],
                    'evaluation': evaluation, 'dataset_hash': report['dataset_hash'], 'cost_hash': report['cost_model_hash'],
                    'evaluator': report['evaluator_version'], 'report': canonical_json(report),
                    'version_state': 'BACKTESTED' if ready else 'DRAFT', 'evaluation_state': 'SUPPORTED' if ready else 'REJECTED'}
            connection.execute(text("""
                INSERT INTO adaptive_strategy_templates (id, owner_id, code, name, family, source_type, created_at)
                VALUES (:template, :owner, :code, :name, :family, 'research', :created)
            """), args)
            connection.execute(text("""
                INSERT INTO adaptive_strategy_versions (id, template_id, owner_id, version, definition,
                    definition_hash, state, evaluation_id, created_at)
                VALUES (:id, :template, :owner, 1, CAST(:definition AS json), :hash, :version_state, :evaluation, :created)
            """), args)
            connection.execute(text("""
                INSERT INTO adaptive_strategy_validation_runs (id, owner_id, strategy_version_id, strategy_hash, dataset_hash,
                    cost_model_hash, evaluator_version, state, report, created_at)
                VALUES (:evaluation, :owner, :id, :hash, :dataset_hash, :cost_hash, :evaluator,
                    :evaluation_state, CAST(:report AS json), :created)
            """), args)
            report['evaluation_id'] = evaluation
        if report is not None:
            result.update(report=report, conclusion=report['state'])
            if report.get('dataset_hash'):
                result['dataset'] = {'data_hash': report['dataset_hash'], 'training_cutoff': job['request']['end']}
                if report.get('instrument_id'):
                    result['dataset']['instrument_id'] = report['instrument_id']
            if receipt is not None:
                result['professional_receipt'] = receipt
        if candidates is not None:
            candidates = _persist_candidates(connection, job, candidates)
            supported = [row for row in candidates if row['state'] == 'SUPPORTED']
            conclusion = 'CANDIDATES_READY' if supported else 'NO_SUPPORTED_CANDIDATES'
            reports = [row['report']['dataset_hash'] for row in candidates if 'report' in row]
            result.update(candidates=candidates, conclusion=result.get('conclusion') or conclusion,
                          qualified_count=len(supported))
            if receipt is not None:
                result['professional_receipt'] = receipt
            if reports and 'dataset' not in result:
                result['dataset'] = {'data_hash': digest(reports), 'training_cutoff': job['request']['end']}
        if result.get('reflection_input'):
            result['reflection_result'] = {
                'question_id': result['reflection_input']['question_id'], 'job_id': job['id'],
                'state': state, 'conclusion': result.get('conclusion'), 'error_code': error,
                'dataset_hash': (result.get('dataset') or result.get('python_dataset') or {}).get('data_hash'),
                'independent_validation': False,
                'next': ('CHECK_INPUT_OR_RESUME' if state != 'COMPLETED' else
                         'AWAIT_INDEPENDENT_VALIDATION' if result.get('qualified_count') else 'KEEP_NEGATIVE_RESULT')}
            if state == 'COMPLETED' and result.get('qualified_count'):
                result['reflection_result']['holdout'] = reserve_reflection_holdout(connection, job, candidates)
        if state == 'FAILED':
            _record_continuation(connection, job, result, error)
        step_receipts = step_receipts_for_job(result, market_type=job['request'].get('market_type', 'CRYPTO'))
        if step_receipts:
            result['capability_execution_summary'] = {'schema_version': 'capability_execution_v1', 'step_receipts': step_receipts}
        _update(connection, job['id'], state, {**result, 'phase': state}, error)
        step_output = ({'replay_hash': report.get('replay_hash')} if report else
                       {'run_id': classic_summary['run_id']} if classic_summary else None)
        _finish_step(connection, result['step_id'], state, error, step_output)
    if (result.get('dataset') or result.get('python_dataset')) and state in ('COMPLETED','FAILED'):
        try:
            publish_research_memory(job['owner_id'], job['account_id'], job['id'], market_type=job['request'].get('market_type', 'CRYPTO'))
        except (SQLAlchemyError, HTTPException) as exc:
            log.warning('Research memory staging failed for %s (%s)', job['id'], type(exc).__name__)
    return True


def _persist_validation(connection, job, report, *, evidence_only=False):
    account = job['account_id']
    owner = job['owner_id']
    frozen = job['result']['strategy']
    values = {'owner': owner, 'account': account, 'version': frozen['id'], 'hash': frozen['definition_hash']}
    if account_research_fenced(connection, account):
        raise ValueError('RESEARCH_ACCOUNT_FENCED')
    version = connection.execute(text('''
        SELECT state,definition_hash,evaluation_id FROM adaptive_strategy_versions
        WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL
          AND COALESCE(definition->>'market_type', 'CRYPTO') = 'CRYPTO' FOR UPDATE
    '''), values).mappings().one_or_none()
    if not version or any(version[field] != frozen[field] for field in ('state', 'definition_hash', 'evaluation_id')):
        raise ValueError('CURRENT_EVALUATION_CHANGED')
    evaluation = str(uuid4())
    revalidate = job.get('kind') == 'REVALIDATE' or bool(job['result'].get('revalidation'))
    next_state = (
        ('APPROVED' if frozen['state'] == 'APPROVED' else 'SHADOW_VALIDATED') if report['state'] == 'SUPPORTED' else 'SUSPENDED'
    ) if revalidate else ('SHADOW_VALIDATED' if report['state'] == 'SUPPORTED' else 'BACKTESTED')
    if evidence_only:
        next_state = frozen['state']
    result = {**report, 'research_job_id': job['id'], 'evaluation_id': evaluation, 'version_state': next_state}
    values.update(evaluation=evaluation, dataset=report['dataset_hash'], costs=report['cost_model_hash'],
                  evaluator=report['evaluator_version'], state=report['state'], next_state=next_state,
                  report=canonical_json(result), created=_utc())
    connection.execute(text('''
        INSERT INTO adaptive_strategy_validation_runs (id,owner_id,strategy_version_id,strategy_hash,dataset_hash,
             cost_model_hash,evaluator_version,state,report,created_at)
        VALUES (:evaluation,:owner,:version,:hash,:dataset,:costs,:evaluator,:state,CAST(:report AS json),:created)
    '''), values)
    if evidence_only:
        return result
    connection.execute(text('''
        UPDATE adaptive_strategy_versions SET evaluation_id=:evaluation, state=:next_state
        WHERE id=:version AND owner_id=:owner
    '''), values)
    now = int(time.time())
    if revalidate and next_state == 'SUSPENDED':
        connection.execute(text('''
            INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
                 event_key,occurred_at,available_at,payload)
            VALUES (:id,:owner,:account,:symbol,'STRATEGY_SUSPENDED','strategy_version',:version,
                 :key,:now,:now,CAST(:payload AS json))
            ON CONFLICT (event_key) DO NOTHING
        '''), {**values, 'id': str(uuid4()), 'symbol': job['request']['symbol'],
               'key': f'revalidation:{evaluation}', 'now': now,
               'payload': canonical_json({'reason': 'PERIODIC_REVALIDATION_FAILED', 'evaluation_id': evaluation})})
        connection.execute(text('''
            UPDATE adaptive_memory_records SET revoked_at=:now
            WHERE account_id=:account AND strategy_version_id=:version
              AND verification_status='SUPPORTED' AND revoked_at IS NULL
        '''), {**values, 'now': now})
    connection.execute(text('''
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
             event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,'STRATEGY_VALIDATION_COMPLETED','research_job',:job,
             :key,:now,:now,CAST(:payload AS json))
    '''), {**values, 'id': str(uuid4()), 'job': job['id'], 'symbol': job['request']['symbol'],
           'key': f"research:{job['id']}:{frozen['id']}", 'now': now,
           'payload': canonical_json({'strategy_version_id': frozen['id'], 'evaluation_id': evaluation,
              'state': next_state})})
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
