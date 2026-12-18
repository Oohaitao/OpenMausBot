"""Approval against the original immutable evaluation and account policy records."""
import json
import math
import time
from datetime import datetime, timezone
from typing import Literal
from uuid import uuid4

from pydantic import Field, model_validator
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.canonical_market.source import require_market_instrument
from services.equity_factors import equity_research_baselines
from services.evidence_hash import canonical_json, digest
from services.news_publication import owns_ecosystem_dispatch
from services.professional_quant import run_professional
from services.research_budget import deadline
from services.research_jobs import account_research_fenced
from services.research_topics import EQUITY_TOPICS, TOPIC_KEYS
from services.rolling_evaluation import verify_report
from services.strategy_backtester import VALIDATION_COST_POLICY
from services.strategy_schema import Strict
from services.trading_plans.position_kernel import evaluated_policy, policy_identity
from services.trading_risk_policy import configured_limits


class ApprovalPolicy(Strict):
    max_rounds: int = Field(default=3, ge=1, le=5)
    token_budget: int = Field(default=1_000_000, ge=500, le=1_000_000_000)
    timeout_seconds: int = Field(default=300, ge=30, le=1800)
    auto_review: bool = False
    shadow_required: bool = False
    minimum_shadow_seconds: int = Field(default=604800, ge=3600)
    minimum_shadow_trades: int = Field(default=5, ge=1)

    @model_validator(mode='after')
    def automatic_review(self):
        if self.auto_review:
            self.shadow_required = False
        return self


class ReviewOutput(Strict):
    decision: Literal['PASS_SHADOW', 'PASS_RESEARCH', 'PASS_LIVE_ELIGIBLE', 'REVISE', 'REJECT', 'INSUFFICIENT_EVIDENCE']
    rationale: str = Field(min_length=1, max_length=6000)
    objections: list[str] = Field(max_length=20)
    requested_checks: list[str] = Field(max_length=10)
    evidence_refs: list[str] = Field(max_length=50)
    limitations: list[str] = Field(default_factory=list, max_length=20)



class ReviewResponse(Strict):
    response: str = Field(min_length=1,max_length=6000)
    evidence_refs: list[str] = Field(max_length=50)
    new_experiment_required: bool
    proposed_research_goal: str = Field(max_length=2000)

def _clock():
    return datetime.now(timezone.utc).isoformat()


def _policy(connection, account):
    raw = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                             {'key': f'adaptive.ecosystem.{account}'}).scalar_one_or_none()
    policy = json.loads(raw) if raw else {}
    policy.pop('max_drawdown', None)
    return ApprovalPolicy.model_validate(policy)


def _evidence(connection, owner, account, version_id, *, lock=False, approved=False, market_type='CRYPTO'):
    if market_type == 'US_EQUITY':
        return _equity_evidence(connection, owner, account, version_id, lock=lock)
    require_owned_account(account, owner, connection=connection)
    params = {'owner': owner, 'account': account, 'version': version_id}
    if lock:
        account_state = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id=:account AND user_id=:owner AND is_deleted IS FALSE FOR UPDATE
        '''), params).scalar_one_or_none()
    else:
        account_state = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id=:account AND user_id=:owner AND is_deleted IS FALSE
        '''), params).scalar_one_or_none()
    suffix = ' FOR UPDATE OF version' if lock else ''
    evidence = connection.execute(text('''
        SELECT version.definition, version.definition_hash, version.state AS version_state, evaluation.id AS evaluation_id,
               evaluation.state AS evaluation_state, evaluation.strategy_hash, evaluation.report,
               evaluation.dataset_hash, evaluation.cost_model_hash, evaluation.evaluator_version
        FROM adaptive_strategy_versions AS version
        LEFT JOIN adaptive_strategy_validation_runs AS evaluation ON evaluation.id=version.evaluation_id
          AND evaluation.owner_id=version.owner_id AND evaluation.strategy_version_id=version.id
        WHERE version.id=:version AND version.owner_id=:owner AND version.deleted_at IS NULL
          AND COALESCE(version.definition->>'market_type', 'CRYPTO') = 'CRYPTO'
    ''' + suffix), params).mappings().one_or_none()
    if evidence is None:
        raise ValueError('STRATEGY_VERSION_NOT_FOUND')
    policy = _policy(connection, account)
    blockers, bundle = [], None
    if account_state != 'FACTOR_DRIVEN':
        blockers.append('FACTOR_DRIVEN_ACCOUNT_REQUIRED')
    if account_research_fenced(connection, account):
        blockers.append('RESEARCH_ACCOUNT_FENCED')
    allowed_states = {'APPROVED'} if approved else {'SHADOW_VALIDATED', 'APPROVED'}
    if evidence['version_state'] not in allowed_states or evidence['evaluation_state'] != 'SUPPORTED':
        blockers.append('REVIEW_VALIDATION_REQUIRED')
    definition, report = evidence['definition'], evidence['report']
    if digest(definition) != evidence['definition_hash']:
        blockers.append('STRATEGY_HASH_MISMATCH')
    topic = definition.get('topic_key') or definition.get('family')
    if topic not in TOPIC_KEYS:
        blockers.append('STRATEGY_TOPIC_INVALID')
    if report:
        if evidence['strategy_hash'] != evidence['definition_hash']:
            blockers.append('EVALUATION_HASH_MISMATCH')
        try:
            segment = verify_report(report)
        except (ValueError, KeyError, TypeError):
            blockers.append('CONFIGURED_REPLAY_GATE_FAILED')
            segment = {}
        gate = report.get('train_gate', {})
        if gate.get('state') != 'PASSED' or gate.get('reasons') or report.get('rejection_reasons'):
            blockers.append('CONFIGURED_REPLAY_GATE_FAILED')
        costs = digest(VALIDATION_COST_POLICY)
        if (report.get('validation_cost_policy') != VALIDATION_COST_POLICY
                or report.get('cost_model_hash') != costs or evidence['cost_model_hash'] != costs):
            blockers.append('COST_PROOF_REQUIRED')
        if (report.get('dataset_hash') != evidence['dataset_hash']
                or report.get('evaluator_version') != evidence['evaluator_version']):
            blockers.append('EVALUATION_DATASET_MISMATCH')
        linked = connection.execute(text('''
            SELECT result->>'campaign_id' AS campaign FROM adaptive_strategy_research_jobs
            WHERE id=:job AND owner_id=:owner AND account_id=:account AND state='COMPLETED'
        '''), {**params, 'job': report.get('research_job_id')}).mappings().one_or_none()
        if linked is None:
            blockers.append('ACCOUNT_RESEARCH_EVIDENCE_REQUIRED')
        elif linked['campaign']:
            from services.research_campaign import reviewable
            if not reviewable(connection, owner, account, linked['campaign'], version_id,
                              evidence['evaluation_id'], evidence['definition_hash'], report):
                blockers.append('CAMPAIGN_QUALIFIED_EVALUATION_REQUIRED')
        provenance = report.get('factor_provenance', [])
        if report.get('factor_provenance_hash') and digest(provenance) != report['factor_provenance_hash']:
            blockers.append('FACTOR_PROVENANCE_HASH_MISMATCH')
        for name in {rule['name'] for rule in definition.get('factor_requirements', []) if rule['name'].startswith('NEWS_')}:
            current = connection.execute(text('''
                SELECT definition_hash FROM news_factor_definitions WHERE owner_id=:owner AND name=:name AND active IS TRUE
            '''), {**params, 'name': name}).scalar_one_or_none()
            if not current or not any(item['name'] == name and item.get('snapshot_ids')
                                      and item.get('definition_hash') == current for item in provenance):
                blockers.append('NEWS_FACTOR_HISTORICAL_PROVENANCE_REQUIRED')
        held = report.get('holding_policy')
        try:
            if not held or not definition.get('holding_policy') or policy_identity(definition, held) != digest(evaluated_policy(definition)):
                raise ValueError('TRADER_HOLDING_POLICY_REQUIRED')
            identity = {'strategy_version_id': version_id, 'strategy_hash': evidence['definition_hash'],
                        'holding_policy_version': policy_identity(definition, held),
                        'evaluation_version': digest({'id': evidence['evaluation_id'], 'evaluator': evidence['evaluator_version'],
                            'report_hash': digest(report), 'dataset_hash': evidence['dataset_hash'],
                            'cost_model_hash': evidence['cost_model_hash']}),
                        'approval_policy_hash': digest(policy.model_dump())}
            bundle = digest(identity)
        except (TypeError, KeyError, ValueError):
            blockers.append('TRADER_HOLDING_POLICY_REQUIRED')
    else:
        blockers.append('REVIEW_VALIDATION_REQUIRED')
        segment = {}
    return {**dict(evidence), 'strategy_version_id': version_id, 'blockers': sorted(set(blockers)),
            'bundle_hash': bundle, 'policy': policy, 'metrics': segment.get('metrics'), 'topic': topic}


def readiness(owner, account, version_id):
    from services.research_math import summary
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        evidence = _evidence(connection, owner, account, version_id)
    return {
        'strategy_version_id': version_id, 'evaluation_id': evidence['evaluation_id'],
        'version_state': evidence['version_state'], 'gate_blockers': evidence['blockers'],
        'metrics': evidence['metrics'], 'math_evidence': summary(evidence['report'] or {}),
        'can_submit': not evidence['blockers'] and owns_ecosystem_dispatch(),
        'dispatcher_configured': owns_ecosystem_dispatch(),
    }


def _equity_evidence(connection, owner, account, version_id, *, lock=False):
    require_owned_account(account, owner, connection=connection, market_type='US_EQUITY')
    values = {'owner': owner, 'account': account, 'version': version_id}
    suffix = ' FOR UPDATE OF v' if lock else ''
    version = connection.execute(text("""
        SELECT v.definition, v.definition_hash, v.state AS version_state,
               e.id AS evaluation_id, e.report, e.state AS evaluation_state, e.strategy_hash, e.dataset_hash,
               e.cost_model_hash, e.evaluator_version, a.execution_mode, a.engine_type, a.is_active, a.max_leverage
        FROM adaptive_strategy_versions v
        JOIN accounts a ON a.id=:account AND a.user_id=:owner AND a.market_type='US_EQUITY'
        LEFT JOIN adaptive_strategy_validation_runs e ON e.id=v.evaluation_id
            AND e.strategy_version_id=v.id AND e.owner_id=v.owner_id
        WHERE v.id=:version AND v.owner_id=:owner AND v.deleted_at IS NULL
            AND v.definition->>'market_type'='US_EQUITY' AND v.definition->>'account_id'=CAST(:account AS text)
    """ + suffix), values).mappings().one_or_none()
    if version is None:
        raise HTTPException(404, 'Equity strategy version not found')
    policy = _policy(connection, account)
    report = version.report or {}
    segment = report.get('segments', {}).get('rolling_replay')
    blockers = []
    if version.engine_type != 'FACTOR_DRIVEN':
        blockers.append('EQUITY_RESEARCH_ACCOUNT_UNAVAILABLE')
    if account_research_fenced(connection, account):
        blockers.append('RESEARCH_ACCOUNT_FENCED')
    if version.version_state not in {'BACKTESTED', 'APPROVED'} or version.evaluation_state != 'SUPPORTED':
        blockers.append('REVIEW_VALIDATION_REQUIRED')
    if digest(version.definition) != version.definition_hash or version.strategy_hash != version.definition_hash:
        blockers.append('STRATEGY_HASH_MISMATCH')
    if (not segment or report.get('state') != 'REPLAYED' or report.get('replay_hash') != digest(segment)
            or report.get('strategy_hash') != version.definition_hash
            or report.get('instrument_id') != version.definition['instrument_id']
            or report.get('dataset_hash') != version.dataset_hash or report.get('cost_model_hash') != version.cost_model_hash
            or report.get('evaluator_version') != version.evaluator_version):
        blockers.append('EQUITY_REPLAY_EVIDENCE_UNAVAILABLE')
    baseline = report.get('baseline')
    benchmark = report.get('benchmark_baseline')
    current_baselines = None
    product = None
    if baseline:
        try:
            product = require_market_instrument('US_EQUITY', version.definition['instrument_id'], connection=connection)
            current_baselines = equity_research_baselines(connection, product, benchmark['instrument_id'] if benchmark else None)
        except ValueError:
            current_baselines = None
    if current_baselines is None or current_baselines != {'baseline': baseline, 'benchmark_baseline': benchmark}:
        blockers.append('EQUITY_REPLAY_BASELINE_REVALIDATION_REQUIRED')
    if report.get('train_gate', {}).get('state') != 'PASSED' or report.get('train_gate', {}).get('reasons'):
        blockers.append('CONFIGURED_REPLAY_GATE_FAILED')
    topic = report.get('topic_key')
    if topic not in {row[0] for row in EQUITY_TOPICS}:
        blockers.append('STRATEGY_TOPIC_INVALID')
    job = connection.execute(text("""
        SELECT result->'configuration_snapshot'->'risk' AS risk
        FROM adaptive_strategy_research_jobs
        WHERE id=:job AND owner_id=:owner AND account_id=:account AND state='COMPLETED'
          AND request->>'market_type'='US_EQUITY' AND result->'report'->>'strategy_version_id'=:version
    """), {**values, 'job': report.get('research_job_id')}).mappings().one_or_none()
    if job is None:
        blockers.append('ACCOUNT_RESEARCH_EVIDENCE_REQUIRED')
    bundle = digest({'definition_hash': version.definition_hash, 'evaluation_id': version.evaluation_id,
                     'report_hash': digest(report), 'approval_policy': policy.model_dump()})
    return {**dict(version), 'report': report, 'strategy_version_id': version_id, 'market_type': 'US_EQUITY',
            'topic': topic, 'policy': policy, 'bundle_hash': bundle, 'blockers': blockers,
            'execution_venue': product['venue'] if product else None, 'replay_risk': job['risk'] if job else None,
            'metrics': segment.get('metrics') if segment else None}


def _equity_oos_blockers(evidence, row, now):
    if row is None:
        return ['EQUITY_LIVE_OOS_REQUIRED']
    reservation = row['reservation']
    start, end, reserved_at, cutoff = (reservation.get(key) for key in
                                      ('start', 'end', 'reserved_at', 'training_cutoff'))
    if not all(type(value) is int for value in (start, end, reserved_at, cutoff)) or not 0 < cutoff <= reserved_at < start < end:
        return ['EQUITY_LIVE_OOS_BINDING_MISMATCH']
    if now < end:
        return ['EQUITY_LIVE_OOS_PENDING']
    report = row['report']
    if report is None:
        return ['EQUITY_LIVE_OOS_RUN_REQUIRED']
    training = evidence['report']
    instrument = evidence['definition']['instrument_id']
    identity = {'strategy_version_id': evidence['strategy_version_id'], 'definition_hash': evidence['definition_hash'],
                'instrument_id': instrument, 'training_job_id': training.get('research_job_id'),
                'training_dataset_hash': training.get('dataset_hash'), 'training_cost_model_hash': training.get('cost_model_hash'),
                'evaluator_version': training.get('evaluator_version'), 'baseline': training.get('baseline')}
    submitted = row['submitted_reservation'] or {}
    if (not identity['baseline'] or any(reservation.get(key) != value for key, value in identity.items())
            or not reservation.get('holdout_id')
            or any(submitted.get(key) != value for key, value in reservation.items())
            or not reservation.get('validation_plan_hash')
            or (training.get('windows', {}).get('rolling_replay') or [None])[-1] != cutoff):
        return ['EQUITY_LIVE_OOS_BINDING_MISMATCH']
    proof = {key: reservation[key] for key in ('holdout_id', 'reserved_at', 'training_cutoff',
                                              'training_dataset_hash', 'validation_plan_hash')}
    if (report.get('state') != 'REPLAYED' or report.get('qualified') is not True
            or report.get('out_of_sample') is not True or report.get('independent') is not True
            or report.get('evidence_kind') != 'FUTURE_HOLDOUT_REPLAY'
            or report.get('qualification_blockers') != []
            or report.get('validation_independence') != {**proof, 'independent': True, 'selection_consumed': False}):
        return ['EQUITY_LIVE_OOS_NOT_QUALIFIED']
    if (report.get('holdout') != proof or report.get('market_type') != 'US_EQUITY'
            or report.get('strategy_hash') != identity['definition_hash'] or report.get('instrument_id') != instrument
            or report.get('baseline') != identity['baseline'] or report.get('evaluator_version') != identity['evaluator_version']
            or report.get('benchmark_baseline') != training.get('benchmark_baseline')
            or report.get('windows', {}).get('oos') != [start, end]
            or not report.get('dataset_hash') or report['dataset_hash'] == identity['training_dataset_hash']
            or not report.get('cost_model_hash')):
        return ['EQUITY_LIVE_OOS_BINDING_MISMATCH']
    thresholds = training.get('train_gate', {}).get('thresholds', {})
    segment = report.get('segments', {}).get('oos') or {}
    ledger = segment.get('capital_ledger') or {}
    initial, ending = ledger.get('initial_equity'), ledger.get('ending_equity')
    count = (segment.get('metrics') or {}).get('trade_count')
    minimum = thresholds.get('minimum_total_trades')
    floor = thresholds.get('minimum_final_net_return_percent')
    if (type(count) is not int or type(minimum) is not int or minimum < 1 or count < minimum
            or not all(type(value) in (int, float) and math.isfinite(value) for value in (initial, ending, floor))
            or initial <= 0 or (ending / initial - 1) * 100 < floor):
        return ['EQUITY_LIVE_OOS_PERFORMANCE_INSUFFICIENT']
    return []


def equity_live_review_evidence(connection, owner, account, version_id, *, evidence=None):
    from services.validation_exposure import EQUITY_RESERVATION

    if evidence is None:
        evidence = _equity_evidence(connection, owner, account, version_id)
    training = evidence['report']
    values = {'owner': owner, 'account': account, 'version': version_id, 'reason': EQUITY_RESERVATION,
              'definition': evidence['definition_hash'], 'training_dataset': training.get('dataset_hash')}
    row = connection.execute(text("""
        SELECT exposure.payload AS reservation, job.id AS job_id, job.result->'report' AS report,
               job.result->'holdout' AS submitted_reservation
        FROM adaptive_validation_exposures exposure
        LEFT JOIN LATERAL (
            SELECT id, result FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND state='COMPLETED'
              AND result->>'operation'='EQUITY_HOLDOUT' AND result->'holdout'->>'holdout_id'=exposure.id
            ORDER BY finished_at DESC,id DESC LIMIT 1
        ) job ON TRUE
        WHERE exposure.owner_id=:owner AND exposure.strategy_version_id=:version
          AND exposure.payload->>'account_id'=CAST(:account AS text)
          AND exposure.payload->>'exposure_reason'=:reason
          AND exposure.payload->>'definition_hash'=:definition
          AND exposure.payload->>'training_dataset_hash'=:training_dataset
        ORDER BY exposure.created_at,exposure.id LIMIT 1
    """), values).mappings().one_or_none()
    oos_blockers = _equity_oos_blockers(evidence, row, int(time.time()))
    blockers = list(evidence['blockers'])
    if (evidence['execution_mode'] != 'LIVE' or evidence['engine_type'] != 'FACTOR_DRIVEN'
            or evidence['is_active'] != 'true'):
        blockers.append('EQUITY_LIVE_ACCOUNT_REQUIRED')
    risk_version = None
    if not blockers:
        risk_version = digest(configured_limits(
            connection, account, evidence['execution_venue'], evidence['max_leverage']).model_dump())
        if risk_version != digest(evidence['replay_risk']):
            blockers.append('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
    evidence_blockers = blockers + oos_blockers
    admission = connection.execute(text("""
        SELECT state,evidence FROM adaptive_execution_admissions
        WHERE account_id=:account AND strategy_version_id=:version
    """), values).mappings().one_or_none()
    receipt = None
    if not evidence_blockers:
        report = row['report']
        receipt = {'scope': 'US_EQUITY', 'owner_id': owner, 'account_id': account,
                   'strategy_version_id': version_id, 'instrument_id': evidence['definition']['instrument_id'],
                   'definition_hash': evidence['definition_hash'], 'evaluation_id': evidence['evaluation_id'],
                   'approval_policy_hash': evidence['bundle_hash'],
                   'training_report_hash': digest(training), 'baseline': training['baseline'],
                   'risk_policy_version': risk_version,
                   'holdout_id': row['reservation']['holdout_id'], 'holdout_job_id': row['job_id'],
                   'holdout_report_hash': digest(report), 'holdout_window': report['windows']['oos']}
        receipt['evidence_hash'] = digest(receipt)
    saved = (admission['evidence'] or {}) if admission else {}
    formal_review_id = None
    if (receipt and evidence['version_state'] == 'APPROVED' and admission and admission['state'] == 'LIVE_ELIGIBLE'
            and saved.get('evaluation_id') == receipt['evaluation_id']
            and (saved.get('equity_live_review') or {}).get('evidence_hash') == receipt['evidence_hash']):
        formal_review_id = saved.get('review_id')
    readiness = 'LIVE_ELIGIBLE' if formal_review_id else 'READY_FOR_LIVE_REVIEW' if receipt else 'BLOCKED'
    return {'state': readiness, 'formal_review_evidence': receipt, 'formal_review_id': formal_review_id,
            'blockers': sorted(set(evidence_blockers)) if not receipt else (
                [] if formal_review_id else ['EQUITY_FORMAL_LIVE_ADMISSION_REQUIRED']),
            'holdout': row['report'] if row else None, 'orders_authorized': False}


def equity_readiness(owner, account, version_id):
    from services.research_math import summary
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        evidence = _equity_evidence(connection, owner, account, version_id)
        live = equity_live_review_evidence(connection, owner, account, version_id, evidence=evidence)
    holdout = live.pop('holdout')
    report = evidence['report']
    configured = owns_ecosystem_dispatch()
    return {'market_type': 'US_EQUITY', 'account_id': account, 'strategy_version_id': version_id,
            'instrument_id': evidence['definition']['instrument_id'], 'version_state': evidence['version_state'],
            'evaluation_id': evidence['evaluation_id'], 'gate_blockers': evidence['blockers'],
            'can_submit': configured and not evidence['blockers'], 'dispatcher_configured': configured,
            'approval_scope': 'RESEARCH', 'orders_authorized': False, 'metrics': evidence['metrics'],
            'live_admission': live,
            'math_evidence': summary(report or {}), 'holdout_math_evidence': summary(holdout or {}),
            'holdout': {key: holdout.get(key) for key in ('state', 'reason', 'out_of_sample', 'qualified', 'windows')} if holdout else None,
            'replay': {key: report.get(key) for key in ('state', 'dataset_hash', 'cost_model_hash', 'windows',
                       'out_of_sample', 'funding_coverage_verified', 'corporate_action_evidence',
                       'baseline', 'benchmark_baseline', 'quote_conversion')} if report else None}


def _review_evidence(connection, owner, account, version_id, *, market_type, formal, lock=False):
    args = {'account': account, 'owner': owner}
    if formal and lock:
        connection.execute(text("""
            SELECT id FROM accounts WHERE id=:account AND user_id=:owner FOR UPDATE
        """), args)
    evidence = _evidence(connection, owner, account, version_id, lock=lock, market_type=market_type)
    if not formal:
        return evidence
    live = equity_live_review_evidence(connection, owner, account, version_id, evidence=evidence)
    blockers = list(live['blockers']) if live['state'] == 'BLOCKED' else []
    if not connection.execute(text("""
        SELECT account_id FROM account_agent_configs
        WHERE account_id=:account AND agent_key='approval' AND enabled IS TRUE
    """ + (' FOR SHARE' if lock else '')), args).scalar_one_or_none():
        blockers.append('APPROVAL_AGENT_DISABLED')
    return {**evidence, 'blockers': blockers, 'formal_review_evidence': live['formal_review_evidence'],
            'holdout': live['holdout']}


def submit_review(owner, account, version_id, *, automatic=False, expected_evaluation=None, market_type='CRYPTO',
                  live_evidence_hash=None, formal=False):
    formal = formal or live_evidence_hash is not None
    if formal and (market_type != 'US_EQUITY' or automatic):
        raise ValueError('EQUITY_FORMAL_REVIEW_REQUIRES_EXPLICIT_REQUEST')
    if not owns_ecosystem_dispatch():
        raise ValueError('ECOSYSTEM_DISPATCH_DISABLED')
    with strategy_write_engine().begin() as connection:
        evidence = _review_evidence(connection, owner, account, version_id, lock=True, market_type=market_type,
                                    formal=formal)
        if expected_evaluation is not None and evidence['evaluation_id']!=expected_evaluation:
            return {'state':'UNAVAILABLE','gate_blockers':['CURRENT_EVALUATION_CHANGED']}
        if expected_evaluation is not None and live_evidence_hash is None and not connection.execute(text("""
            SELECT EXISTS (SELECT 1 FROM account_agent_configs WHERE account_id=:account
                AND agent_key='approval' AND enabled IS TRUE)
        """),{'account':account}).scalar_one():
            return {'state':'UNAVAILABLE','gate_blockers':['APPROVAL_AGENT_DISABLED']}
        if automatic and not evidence['policy'].auto_review:
            return {'state':'UNAVAILABLE','gate_blockers':['AUTO_REVIEW_DISABLED']}
        if evidence['blockers']:
            return {'state': 'UNAVAILABLE', 'gate_blockers': evidence['blockers']}
        if live_evidence_hash is not None and evidence['formal_review_evidence']['evidence_hash'] != live_evidence_hash:
            return {'state': 'UNAVAILABLE', 'gate_blockers': ['EQUITY_FORMAL_LIVE_EVIDENCE_CHANGED']}
        if formal:
            live_evidence_hash = evidence['formal_review_evidence']['evidence_hash']
        args = {'id': str(uuid4()), 'owner': owner, 'account': account, 'version': version_id,
                'definition': evidence['definition_hash'], 'evaluation': evidence['evaluation_id'],
                'evaluation_hash': digest(evidence['report']), 'policy': live_evidence_hash or evidence['bundle_hash'], 'now': _clock()}
        review = connection.execute(text('''
            SELECT id,state FROM strategy_review_sessions WHERE account_id=:account AND owner_id=:owner
              AND strategy_version_id=:version AND evaluation_id=:evaluation AND policy_version=:policy
        '''), args).mappings().one_or_none()
        if review:
            return {'review_id': review['id'], 'state': review['state']}
        connection.execute(text('''
            INSERT INTO strategy_review_sessions (id, owner_id, account_id, strategy_version_id, definition_hash,
                evaluation_id, evaluation_hash, policy_version, state, round_count, turns, decision, created_at)
            VALUES (:id,:owner,:account,:version,:definition,:evaluation,:evaluation_hash,:policy,
                'REQUESTED',0,'[]','{}',:now)
        '''), args)
        job = str(uuid4())
        connection.execute(text('''
            INSERT INTO ecosystem_agent_jobs (id, owner_id, account_id, agent_key, state, idempotency_key,
                payload, result, created_at)
            VALUES (:job,:owner,:account,'approval','REQUESTED',:key,CAST(:payload AS json),'{}',:now)
        '''), {**args, 'job': job, 'key': 'openmausbot:review:' + args['id'],
               'payload': canonical_json({'review_id': args['id'], 'strategy_version_id': version_id,
                                          **({'market_type': market_type} if market_type != 'CRYPTO' else {}),
                                          **({'live_evidence_hash': live_evidence_hash}
                                             if live_evidence_hash is not None else {})})})
    return {'review_id': args['id'], 'state': 'REQUESTED'}



def dispatch_automatic_reviews():
    """Discover only completed, account-owned validation evidence under the saved auto-review policy."""
    if not owns_ecosystem_dispatch():
        return
    with read_engine().connect() as connection:
        rows = connection.execute(text("""
            SELECT DISTINCT a.user_id AS owner,a.id AS account,v.id AS version
            FROM accounts a
            JOIN system_configs cfg ON cfg.key='adaptive.ecosystem.' || CAST(a.id AS text)
            JOIN adaptive_strategy_research_jobs j ON j.account_id=a.id AND j.owner_id=a.user_id
            JOIN adaptive_strategy_validation_runs e ON e.owner_id=a.user_id AND e.report ->> 'research_job_id'=j.id
            JOIN adaptive_strategy_versions v ON v.id=e.strategy_version_id AND v.evaluation_id=e.id
                AND v.owner_id=a.user_id
            WHERE a.is_deleted IS FALSE AND a.engine_type='FACTOR_DRIVEN'
              AND CAST(cfg.value AS json) ->> 'auto_review'='true'
              AND EXISTS (SELECT 1 FROM account_agent_configs role WHERE role.account_id=a.id
                  AND role.agent_key='approval' AND role.enabled IS TRUE)
              AND j.state='COMPLETED' AND e.state='SUPPORTED'
              AND (v.state='SHADOW_VALIDATED' OR (j.kind='REVALIDATE' AND v.state='APPROVED'))
              AND v.deleted_at IS NULL
              AND (
                j.kind='REVALIDATE'
                OR (COALESCE(j.result ->> 'campaign_id','') <> '' AND EXISTS (
                  SELECT 1 FROM system_configs c
                  WHERE c.key='adaptive.research.campaign.' || (j.result ->> 'campaign_id')
                    AND CAST(c.value AS json) ->> 'state'='COMPLETE'
                    AND CAST(c.value AS json) ->> 'owner_id'=CAST(a.user_id AS text)
                    AND CAST(c.value AS json) ->> 'account_id'=CAST(a.id AS text)
                    AND CAST(c.value AS json) -> 'freeze' ->> 'hash'=e.report ->> 'global_freeze_hash'
                    AND EXISTS (
                      SELECT 1 FROM json_array_elements(CAST(c.value AS json) -> 'evaluations') AS member
                      WHERE member ->> 'evaluation_id'=e.id AND member ->> 'strategy_version_id'=v.id
                        AND member ->> 'state'='SUPPORTED')))
                OR (COALESCE(j.result ->> 'campaign_id','')='' AND (
                COALESCE(j.result ->> 'research_only','false')='false' OR EXISTS (
                  SELECT 1 FROM adaptive_strategy_initialization_jobs l
                  JOIN adaptive_strategy_initializations i ON i.id=l.initialization_id
                  JOIN adaptive_strategy_initialization_batches b ON b.id=l.batch_id AND b.initialization_id=i.id
                  CROSS JOIN LATERAL json_array_elements(COALESCE(b.metrics -> 'accepted','[]'::json)) accepted
                  WHERE l.job_id=j.id AND i.owner_id=a.user_id AND i.account_id=a.id
                    AND b.status='COMPLETED' AND accepted ->> 'strategy_version_id'=v.id
                )))
              )
              AND NOT EXISTS (SELECT 1 FROM strategy_review_sessions r
                WHERE r.account_id=a.id AND r.owner_id=a.user_id
                  AND r.strategy_version_id=v.id AND r.evaluation_id=e.id)
            ORDER BY a.id,v.id LIMIT 20
        """)).mappings().all()
    for row in rows:
        # The regular submission path locks the strategy and checks the immutable evidence.
        submit_review(row['owner'],row['account'],row['version'],automatic=True)

def _claim(connection):
    connection.execute(text('''
        WITH interrupted AS (
            UPDATE ecosystem_agent_jobs SET state='FAILED',error_code='REVIEW_LEASE_LOST',finished_at=:stamp
            WHERE agent_key='approval' AND idempotency_key LIKE 'openmausbot:review:%' AND state='RUNNING'
              AND CAST(payload ->> 'lease_expires_at' AS integer) <= :now
            RETURNING payload ->> 'review_id' AS review_id
        )
        UPDATE strategy_review_sessions SET state='FAILED',closed_at=:stamp,
          decision='{"decision":"INSUFFICIENT_EVIDENCE","gate_blockers":["REVIEW_LEASE_LOST"]}'
        WHERE id IN (SELECT review_id FROM interrupted) AND closed_at IS NULL
    '''), {'stamp': _clock(), 'now': int(time.time())})
    job = connection.execute(text('''
        SELECT job.id,job.owner_id,job.account_id,job.payload,review.definition_hash,
               review.evaluation_id,review.evaluation_hash,review.policy_version
        FROM ecosystem_agent_jobs AS job JOIN strategy_review_sessions AS review
          ON review.id=job.payload ->> 'review_id' AND review.account_id=job.account_id AND review.owner_id=job.owner_id
        WHERE job.agent_key='approval' AND job.idempotency_key LIKE 'openmausbot:review:%' AND job.state='REQUESTED'
          AND review.strategy_version_id=job.payload ->> 'strategy_version_id'
          AND review.state='REQUESTED' AND review.closed_at IS NULL
        ORDER BY job.created_at,job.id LIMIT 1 FOR UPDATE OF job,review SKIP LOCKED
    ''')).mappings().one_or_none()
    if job:
        expires = int(time.time()) + 1830
        connection.execute(text('''
            UPDATE ecosystem_agent_jobs SET state='RUNNING',
                payload=CAST(jsonb_set(CAST(payload AS jsonb),'{lease_expires_at}',to_jsonb(CAST(:expires AS integer))) AS json)
            WHERE id=:job
        '''), {'job': job['id'], 'expires': expires})
        connection.execute(text('UPDATE strategy_review_sessions SET state=\'REVIEWING\' WHERE id=:id'),
                           {'id': job['payload']['review_id']})
        return {**dict(job), 'lease_expires_at': expires}
    return None


def _binding_blockers(job, evidence):
    reasons = list(evidence['blockers'])
    if evidence['definition_hash'] != job['definition_hash'] or evidence['evaluation_id'] != job['evaluation_id']:
        reasons.append('CURRENT_EVALUATION_CHANGED')
    if digest(evidence['report']) != job['evaluation_hash']:
        reasons.append('EVALUATION_HASH_MISMATCH')
    live_evidence_hash = job.get('payload', {}).get('live_evidence_hash')
    if live_evidence_hash is not None:
        receipt = evidence.get('formal_review_evidence') or {}
        if receipt.get('evidence_hash') != live_evidence_hash or job['policy_version'] != live_evidence_hash:
            reasons.append('EQUITY_FORMAL_LIVE_EVIDENCE_CHANGED')
    elif evidence['bundle_hash'] != job['policy_version']:
        reasons.append('APPROVAL_POLICY_CHANGED')
    return sorted(set(reasons))


def _approve(connection, evidence, args):
    equity = evidence.get('market_type') == 'US_EQUITY'
    receipt = evidence.get('formal_review_evidence')
    admission_state = 'LIVE_ELIGIBLE' if receipt else None if equity else 'SHADOW_PROBATION'
    prior_state = 'BACKTESTED' if equity else 'SHADOW_VALIDATED'
    updated = connection.execute(text("""
        UPDATE adaptive_strategy_versions SET state='APPROVED',approved_at=:stamp
        WHERE id=:version AND owner_id=:owner AND evaluation_id=:evaluation AND deleted_at IS NULL
          AND state IN (:prior_state,'APPROVED')
    """), {**args, 'prior_state': prior_state, 'evaluation': evidence['evaluation_id']})
    if updated.rowcount != 1:
        raise ValueError('STRATEGY_STATE_CHANGED')
    proof = {'review_id': args['review'], 'approved_at': args['now'], 'policy_hash': evidence['bundle_hash']}
    if equity:
        proof['evaluation_id'] = evidence['evaluation_id']
    if receipt:
        proof.update(equity_live_review=receipt, orders_authorized=False)
    if admission_state:
        connection.execute(text("""
            INSERT INTO adaptive_execution_admissions (id,account_id,strategy_version_id,state,evidence,updated_at)
            VALUES (:id,:account,:version,:admission_state,CAST(:proof AS json),:stamp)
            ON CONFLICT (account_id,strategy_version_id) DO UPDATE
            SET state=EXCLUDED.state,evidence=EXCLUDED.evidence,updated_at=EXCLUDED.updated_at
            WHERE adaptive_execution_admissions.evidence ->> 'review_id' IS DISTINCT FROM :review
        """), {**args, 'id': str(uuid4()), 'admission_state': admission_state, 'proof': canonical_json(proof)})
    for topic in ((evidence['topic'],) if equity else TOPIC_KEYS):
        connection.execute(text('''
            INSERT INTO adaptive_strategy_pool_seats (id,account_id,owner_id,topic_key,revision,created_at,updated_at)
            VALUES (:id,:account,:owner,:topic,0,:stamp,:stamp)
            ON CONFLICT (account_id,topic_key) DO NOTHING
        '''), {**args, 'id': str(uuid4()), 'topic': topic})
    if connection.execute(text('''
        UPDATE adaptive_strategy_pool_seats SET strategy_version_id=:version,revision=revision+1,updated_at=:stamp
        WHERE account_id=:account AND owner_id=:owner AND topic_key=:topic
    '''), {**args, 'topic': evidence['topic']}).rowcount != 1:
        raise ValueError('STRATEGY_SEAT_SCOPE_MISMATCH')
    connection.execute(text('''
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,event_type,target_type,target_id,event_key,
            occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,'STRATEGY_APPROVED','strategy_version',:version,:key,:now,:now,CAST(:event AS json))
        ON CONFLICT (event_key) DO NOTHING
    '''), {**args, 'id': str(uuid4()), 'key': 'approval:' + args['review'], 'event': canonical_json({
        'review_id': args['review'], 'evaluation_id': evidence['evaluation_id'],
        'definition_hash': evidence['definition_hash'], 'admission_state': admission_state,
        **({'market_type': 'US_EQUITY', 'instrument_id': evidence['definition']['instrument_id']} if equity else {})})})


def _evaluate(job, evidence, turns):
    policy = evidence['policy']
    report = evidence['report']
    report_summary = {key: report.get(key) for key in ('evidence_kind', 'out_of_sample', 'validation_independence',
        'windows', 'train_gate', 'risk_policy', 'risk_policy_version', 'holding_policy', 'validation_cost_policy',
        'funding_status', 'cost_model_hash', 'dataset_hash', 'factor_provenance_hash', 'replay_hash')}
    from services.research_math import summary
    report_summary['math_evidence'] = summary(report)
    ledger = ((report.get('segments') or {}).get('rolling_replay') or {}).get('capital_ledger')
    if ledger:
        report_summary['replay_costs'] = {key: ledger.get(key) for key in
            ('cost_basis', 'gross_pnl', 'net_pnl', 'fees', 'funding', 'slippage_cost', 'cost_availability')}
    review_id = job['payload']['review_id']
    equity = evidence.get('market_type') == 'US_EQUITY'
    scope = {'owner_id': job['owner_id'], 'account_id': job['account_id'],
             'instrument_id': evidence['definition']['instrument_id']} if equity else {}
    if equity:
        report_summary.update(corporate_action_evidence=report.get('corporate_action_evidence'),
                              funding_coverage_verified=report.get('funding_coverage_verified'),
                              cost_evidence=report.get('cost_evidence'))
    facts = {'review_id': review_id, 'strategy_version_id': evidence['strategy_version_id'],
             'definition_hash': evidence['definition_hash'], 'definition': evidence['definition'],
             'evaluation_id': evidence['evaluation_id'], 'evaluation_hash': job['evaluation_hash'],
             'research_job_id': report['research_job_id'], 'report': report_summary, 'metrics': evidence['metrics']}
    known = {facts['strategy_version_id'], facts['evaluation_id'], facts['research_job_id']}
    formal = evidence.get('formal_review_evidence')
    pass_decision = 'PASS_LIVE_ELIGIBLE' if formal else 'PASS_RESEARCH' if equity else 'PASS_SHADOW'
    if formal:
        holdout = evidence['holdout']
        facts['formal_live_review'] = {**formal, 'metrics': holdout['segments']['oos']['metrics'],
                                       'cost_evidence': holdout.get('cost_evidence'), 'math_evidence': summary(holdout)}
        known.add(formal['holdout_job_id'])
    clock = deadline.set(time.monotonic() + policy.timeout_seconds)
    remaining = policy.token_budget
    decision = {'decision': 'INSUFFICIENT_EVIDENCE', 'gate_blockers': ['REVIEW_BUDGET_EXHAUSTED']}
    try:
        for round_no in range(1, policy.max_rounds + 1):
            if remaining < 500:
                break
            output, receipt = run_professional('approval', f'quant-review-{review_id}-{round_no}',
                'Review this immutable strategy and replay evidence. Use only the supplied references. '
                'PSR and within-plan DSR are descriptive only. Missing trials or samples are unknown. Never infer independent OOS. '
                  + 'Use cost_availability to distinguish missing costs from zero. Replay costs are estimates, not actual fills. '
                'Record limitations and unresolved checks explicitly. A model opinion cannot grant live execution. '
                 + ('For formal US_EQUITY eligibility, only PASS_LIVE_ELIGIBLE is an allowed pass. '
                    'Cite the holdout job and assess the out-of-sample performance and costs.' if formal else
                    'Only PASS_RESEARCH is an allowed pass for this US_EQUITY review.' if equity else ''),
                {**facts, 'discussion': turns}, ReviewOutput.model_json_schema(), remaining,
                business_ref={'module': 'quant', 'kind': 'strategy_review', 'id': review_id}, **scope)
            output = ReviewOutput.model_validate(output).model_dump()
            if formal and (output['decision'] in {'PASS_SHADOW', 'PASS_RESEARCH'} or (
                    output['decision'] == 'PASS_LIVE_ELIGIBLE' and formal['holdout_job_id'] not in output['evidence_refs'])):
                output = {**output, 'decision': 'INSUFFICIENT_EVIDENCE',
                          'gate_blockers': ['EQUITY_FORMAL_HOLDOUT_REVIEW_REQUIRED']}
            elif output['decision'].startswith('PASS_') and output['decision'] != pass_decision:
                output = {**output, 'decision': 'INSUFFICIENT_EVIDENCE', 'gate_blockers': ['REVIEW_SCOPE_MISMATCH']}
            if not set(output['evidence_refs']) <= known:
                raise ValueError('REVIEW_EVIDENCE_REFERENCE_INVALID')
            remaining -= receipt['charged_tokens']
            turns.append({'speaker': 'approval', 'round': round_no, 'at': _clock(),
                          'output': output, 'professional_receipt': receipt})
            decision = output
            if output['decision'] in {'REJECT','INSUFFICIENT_EVIDENCE'}:
                break
            if output['decision'] == pass_decision and not output['objections'] and not output['requested_checks']:
                break
            decision = {**output,'gate_blockers':['UNRESOLVED_REVIEW_OBJECTIONS']}
            if remaining < 500:
                break
            response, answer_receipt = run_professional('research',f'quant-review-{review_id}-response-{round_no}',
                'Answer the approval challenge using the supplied immutable evidence. '
                'Request a new research job when an experiment or rule revision is required. '
                'Do not claim to have executed experiments or grant execution authorization.',
                {**facts,'challenge':output,'discussion':turns}, ReviewResponse.model_json_schema(), remaining,
                business_ref={'module':'quant','kind':'strategy_review','id':review_id}, **scope)
            response = ReviewResponse.model_validate(response).model_dump()
            if not set(response['evidence_refs']) <= known:
                raise ValueError('RESEARCH_RESPONSE_REFERENCE_INVALID')
            remaining -= answer_receipt['charged_tokens']
            turns.append({'speaker':'research','round':round_no,'at':_clock(),
                          'output':response,'professional_receipt':answer_receipt})
            if response['new_experiment_required']:
                decision = {**output,'decision':'REVISE','response':response,
                            'research_followup':'MANUAL_ACTION_REQUIRED'}
                break
            # Only a subsequent approval round can remove unresolved objections.
            if round_no == policy.max_rounds:
                decision = {**decision,'decision':'INSUFFICIENT_EVIDENCE'}
    finally:
        deadline.reset(clock)
    return decision


def run_review_once():
    if not owns_ecosystem_dispatch():
        return False
    with strategy_write_engine().begin() as connection:
        job = _claim(connection)
    if job is None:
        return False
    owner, account = job['owner_id'], job['account_id']
    version, review = job['payload']['strategy_version_id'], job['payload']['review_id']
    market_type = job['payload'].get('market_type', 'CRYPTO')
    live_evidence_hash = job['payload'].get('live_evidence_hash')
    turns, error = [], None
    try:
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            evidence = _review_evidence(connection, owner, account, version, market_type=market_type,
                                        formal=live_evidence_hash is not None)
        blockers = _binding_blockers(job, evidence)
        decision = ({'decision': 'INSUFFICIENT_EVIDENCE', 'gate_blockers': blockers} if blockers
                    else _evaluate(job, evidence, turns))
    except (ValueError, HTTPException, KeyError, TypeError) as err:
        error = str(err) if isinstance(err, ValueError) and str(err).replace('_', '').isalnum() else type(err).__name__
        decision = {'decision': 'INSUFFICIENT_EVIDENCE', 'gate_blockers': [error]}
    with strategy_write_engine().begin() as connection:
        args = {'review': review, 'owner': owner, 'account': account, 'version': version,
                'job': job['id'], 'expires': job['lease_expires_at']}
        active = connection.execute(text("""
            SELECT q.state, CAST(q.payload ->> 'lease_expires_at' AS integer) AS expires,
                   r.state='REVIEWING' AND r.closed_at IS NULL AS review_open
            FROM ecosystem_agent_jobs q JOIN strategy_review_sessions r
              ON r.id=q.payload ->> 'review_id' AND r.owner_id=q.owner_id AND r.account_id=q.account_id
            WHERE q.id=:job AND q.owner_id=:owner AND q.account_id=:account AND r.id=:review
              AND r.strategy_version_id=:version
            FOR UPDATE OF q,r
        """), args).mappings().one_or_none()
        if (active is None or active['state'] != 'RUNNING' or not active['review_open']
                or active['expires'] != args['expires'] or active['expires'] <= int(time.time())):
            return True
        args.update(now=int(time.time()), stamp=_clock())
        state = 'FAILED' if error else 'REVISION_REQUIRED' if decision['decision'] == 'REVISE' else 'REJECTED'
        if decision['decision'] in {'PASS_SHADOW', 'PASS_RESEARCH', 'PASS_LIVE_ELIGIBLE'} and not decision.get('gate_blockers'):
            try:
                evidence = _review_evidence(connection, owner, account, version, lock=True, market_type=market_type,
                                            formal=live_evidence_hash is not None)
                blockers = _binding_blockers(job, evidence)
                if blockers:
                    decision['gate_blockers'] = blockers
                else:
                    with connection.begin_nested():
                        if live_evidence_hash is not None and decision['decision'] != 'PASS_LIVE_ELIGIBLE':
                            raise ValueError('EQUITY_FORMAL_LIVE_DECISION_REQUIRED')
                        _approve(connection, evidence, args)
                    if live_evidence_hash is not None:
                        decision['equity_live_evidence_hash'] = live_evidence_hash
                    state = 'APPROVED'
            except (ValueError, HTTPException) as err:
                decision['gate_blockers'] = [str(err) if isinstance(err, ValueError) else 'ACCOUNT_UNAVAILABLE']
        if live_evidence_hash is not None and state != 'APPROVED' and decision['decision'] == 'PASS_LIVE_ELIGIBLE':
            decision['decision'] = 'INSUFFICIENT_EVIDENCE'
        decision['orders_authorized'] = False
        session_write = connection.execute(text('''
            UPDATE strategy_review_sessions SET state=:state,round_count=:rounds,turns=CAST(:turns AS json),
                decision=CAST(:decision AS json),closed_at=:stamp
            WHERE id=:review AND account_id=:account AND owner_id=:owner AND strategy_version_id=:version
              AND state='REVIEWING' AND closed_at IS NULL
        '''), {**args, 'state': state, 'rounds': sum(turn['speaker']=='approval' for turn in turns), 'turns': canonical_json(turns),
               'decision': canonical_json(decision)})
        job_write = connection.execute(text('''
            UPDATE ecosystem_agent_jobs SET state=:state,result=CAST(:result AS json),error_code=:error,finished_at=:stamp
            WHERE id=:job AND account_id=:account AND owner_id=:owner AND state='RUNNING'
              AND CAST(payload ->> 'lease_expires_at' AS integer)=:expires
        '''), {**args, 'state': 'FAILED' if error else 'COMPLETED', 'error': error,
               'result': canonical_json({'review_id': review, 'state': state, 'decision': decision})})
        if session_write.rowcount != 1 or job_write.rowcount != 1:
            raise SQLAlchemyError('REVIEW_FINALIZATION_CONFLICT')
    return True
