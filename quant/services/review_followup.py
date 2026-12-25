"""Serial formal replay and review of candidates from an explicit revision request."""
import logging

from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.evidence_hash import canonical_json, digest
from services.news_publication import owns_ecosystem_dispatch
from services.research_jobs import ACTIVE_INITIALIZATION, DISPATCHER, account_research_fenced, insert_job
from services.strategy_review import submit_review
from services.validation_batches import group_for_parent, reserve


log = logging.getLogger(__name__)

TERMINAL = {'REVIEW_REQUESTED', 'NO_QUALIFIED_CANDIDATE', 'CANCELLED'}


def reflection_question(outcome, reflection, event_id):
    """A question can use one existing research slot. It never requests a strategy review."""
    cycle = outcome['payload']
    source = outcome['report'].get('market_source')
    question = ' '.join(reflection['proposed_research'].split())
    candidates = [{k: i.get(k) for k in ('strategy_version_id','definition_hash','signal_timeframe','direction')}
                  for i in cycle.get('candidates', [])]
    identity = {'account': outcome['account_id'], 'market_source': source, 'symbol': outcome['symbol'],
                'question': question, 'candidates': candidates, 'cutoff': outcome['cutoff'],
                'evidence_hash': digest(outcome['report'])}
    return {**identity, 'question_id': digest(identity), 'event_id': event_id, 'outcome_id': outcome['id'],
            'pool_hash': cycle.get('pool_hash'), 'timeframe': cycle.get('matching_timeframe'),
            'counter_evidence': [str(value)[:180] for value in reflection['counter_evidence'][:3]],
            'status': 'AWAITING_ELIGIBLE_SCHEDULE', 'authority': 'RESEARCH_ONLY'}


def next_reflection_input(connection, owner, request, snapshot):
    from services.quant_memory import _permission
    if not (request.use_ai or request.research_mode in ('AI_DSL','AI_PYTHON')):
        return None
    if not _permission(connection, request.account_id, 'research', 'read'):
        return None
    params = {'account': request.account_id, 'owner': owner, 'source': request.market_source,
              'symbol': request.symbol, 'cutoff': request.end, 'timeframe': request.matching_timeframe}
    records = connection.execute(text("""
        SELECT r.id AS event_id, r.payload AS receipt, r.available_at, r.symbol, r.account_id,
               m.content_hash, m.id AS memory_id, m.payload AS memory, m.created_at,
               o.report, o.cutoff, o.id, source.payload
        FROM adaptive_engine_events r
        JOIN adaptive_outcome_evaluations o ON o.id=r.target_id AND o.account_id=r.account_id
        JOIN adaptive_memory_records m ON m.account_id=r.account_id AND m.evidence_ref='outcome:'||o.id
        LEFT JOIN adaptive_engine_events source ON source.id=o.target_id AND source.account_id=:account
             AND source.owner_id=:owner AND source.symbol=r.symbol AND source.available_at<o.cutoff
        WHERE r.owner_id=:owner AND r.account_id=:account AND r.symbol=:symbol
          AND r.event_type='REFLECTION_COMPLETED' AND r.target_type='outcome'
          AND r.available_at BETWEEN o.cutoff AND :cutoff AND o.cutoff<=:cutoff AND o.state='MATURED'
          AND m.market_source=:source AND m.symbol=:symbol AND m.scope='ACCOUNT_PRIVATE'
          AND m.created_at<=:cutoff AND m.revoked_at IS NULL
          AND (m.expires_at IS NULL OR m.expires_at>EXTRACT(EPOCH FROM now()))
          AND o.report->>'market_source'=:source
          AND NULLIF(trim(r.payload->'reflection'->>'proposed_research'),'') IS NOT NULL
          AND COALESCE(r.payload->'research_question'->>'timeframe',source.payload->>'matching_timeframe',:timeframe)=:timeframe
          AND NOT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs j
             WHERE j.account_id=:account AND j.owner_id=:owner
             AND j.result->'reflection_input'->>'event_id'=r.id)
        ORDER BY r.available_at DESC,r.id LIMIT 32
    """), params).mappings()
    costs = {k: getattr(request,k,None) for k in ('fee_rate','slippage','funding_rate','training_costs','execution_exchange')}
    for record in records:
        receipt = record.receipt
        evidence_hash = digest(record.report)
        if (record.content_hash != digest(record.memory) or receipt.get('outcome_hash') != evidence_hash
                or record.memory.get('outcome_hash') != evidence_hash
                or receipt['reflection'].get('evidence_origin') != 'SHADOW'):
            continue
        # Recover a historical question only from a proven receipt. Never backdate memory availability.
        question = receipt.get('research_question') or reflection_question(
            {**record, 'payload':record.payload or {}}, receipt['reflection'], record.event_id)
        if question['evidence_hash'] != evidence_hash or question['event_id'] != record.event_id:
            continue
        freeze = {'question_id': question['question_id'], 'costs': costs, 'training_cutoff': request.end,
                  'factor_catalog_hash': digest(snapshot['factor_definitions']), 'topic': request.topic_key}
        return {**question, **freeze, 'experiment_key': digest(freeze), 'memory_id': record.memory_id,
                'content_hash': record.content_hash, 'available_at': max(record.created_at,record.available_at),
                'status':'BOUND_TO_RESEARCH'}
    return None


def _save(connection, parent, followup):
    connection.execute(text("""
        UPDATE adaptive_strategy_research_jobs SET result=CAST(:result AS json)
        WHERE id=:id
    """), {'id': parent['id'], 'result': canonical_json({**parent['result'], 'review_research': followup})})


def _lock_parent(connection, identity):
    scope = {'id': identity['id'], 'owner': identity['owner_id'], 'account': identity['account_id']}
    account = connection.execute(text("""
        SELECT id FROM accounts WHERE id=:account AND user_id=:owner AND NOT is_deleted
          AND engine_type='FACTOR_DRIVEN' FOR UPDATE
    """), scope).scalar_one_or_none()
    if account is None:
        return None
    return connection.execute(text("""
        SELECT id,owner_id,account_id,request,result FROM adaptive_strategy_research_jobs
        WHERE id=:id AND owner_id=:owner AND account_id=:account AND state='COMPLETED'
        FOR UPDATE
    """), scope).mappings().one_or_none()


def _advance_validation(identity):
    with strategy_write_engine().begin() as connection:
        parent = _lock_parent(connection, identity)
        if parent is None:
            return None
        result = parent['result']
        followup = dict(result['review_research'])
        if followup['state'] in TERMINAL or not followup.get('auto_submit'):
            return None
        owner, account = parent['owner_id'], parent['account_id']
        scope = {'owner': owner, 'account': account}
        if account_research_fenced(connection, account):
            return None
        if digest(result['review_feedback']) != result['review_feedback_hash']:
            _save(connection, parent, {**followup, 'state': 'NO_QUALIFIED_CANDIDATE',
                'rejected': [{'reasons': ['REVIEW_FEEDBACK_HASH_MISMATCH']}]})
            return None
        candidates = {row['strategy_version_id']: row for row in result.get('candidates', [])
                      if row.get('strategy_version_id') and row.get('state') == 'SUPPORTED'}
        children = dict(followup.get('validation_jobs', {}))
        outcomes = dict(followup.get('outcomes', {}))
        group = followup.get('validation_group')
        # Existing in-flight legacy children keep their original evidence; a
        # reservation must never be backdated to before a replay already started.
        if candidates and not children:
            group = group_for_parent(parent, candidates)
            reserve(connection, group)
            followup['validation_group'] = group
        for version_id, candidate in candidates.items():
            if version_id in outcomes:
                continue
            child_id = children.get(version_id)
            if child_id:
                child = connection.execute(text("""
                    SELECT state,error_code,result FROM adaptive_strategy_research_jobs
                    WHERE id=:id AND owner_id=:owner AND account_id=:account
                """), {**scope, 'id': child_id}).mappings().one()
                if child['state'] in ('REQUESTED', 'RUNNING'):
                    return None
                report = child['result'].get('report') or {}
                if child['state'] == 'COMPLETED' and report.get('state') == 'SUPPORTED':
                    version = connection.execute(text("""
                        SELECT evaluation_id,definition_hash,state FROM adaptive_strategy_versions
                        WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL
                    """), {**scope, 'version': version_id}).mappings().one_or_none()
                    if (version and version['evaluation_id'] == report.get('evaluation_id')
                            and version['definition_hash'] == candidate['definition_hash']
                            and version['state'] in ('SHADOW_VALIDATED', 'APPROVED')):
                        prior = connection.execute(text("""
                            SELECT id FROM strategy_review_sessions WHERE owner_id=:owner
                              AND account_id=:account AND strategy_version_id=:version AND evaluation_id=:evaluation
                            ORDER BY created_at DESC LIMIT 1
                        """), {**scope, 'version': version_id, 'evaluation': version['evaluation_id']}).scalar_one_or_none()
                        if prior:
                            outcomes[version_id] = {'state': 'REVIEW_REQUESTED', 'review_id': prior}
                            continue
                        if version['state'] == 'SHADOW_VALIDATED':
                            if not owns_ecosystem_dispatch():
                                return None
                            _save(connection, parent, {**followup, 'state': 'VALIDATING',
                                'validation_jobs': children, 'outcomes': outcomes})
                            return {**scope, 'version': version_id, 'evaluation': version['evaluation_id']}
                    outcomes[version_id] = {'state': 'REJECTED', 'reasons': ['CURRENT_EVALUATION_CHANGED']}
                else:
                    outcomes[version_id] = {'state': 'REJECTED', 'reasons': report.get('rejection_reasons') or
                        [child['error_code'] or 'REVIEW_VALIDATION_REQUIRED']}
                continue
            busy = connection.execute(text(f"""
                SELECT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs
                    WHERE account_id=:account AND state IN ('REQUESTED','RUNNING'))
                    OR EXISTS (SELECT 1 FROM adaptive_strategy_initializations
                    WHERE account_id=:account AND status IN ({ACTIVE_INITIALIZATION}))
            """), scope).scalar_one()
            if busy:
                return None
            version = connection.execute(text("""
                SELECT id,definition,definition_hash,state,evaluation_id FROM adaptive_strategy_versions
                WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL FOR UPDATE
            """), {**scope, 'version': version_id}).mappings().one_or_none()
            if (not version or version['state'] not in ('DRAFT', 'BACKTESTED')
                    or version['definition_hash'] != candidate['definition_hash']
                    or digest(version['definition']) != version['definition_hash']
                    or version['evaluation_id'] != candidate['evaluation_id']):
                outcomes[version_id] = {'state': 'REJECTED', 'reasons': ['CURRENT_EVALUATION_CHANGED']}
                continue
            frozen = {'dispatcher': DISPATCHER, 'operation': 'CONFIGURED_REPLAY', 'phase': 'QUEUED',
                'formal_validation': True, 'strategy': dict(version),
                'configuration_snapshot': result['configuration_snapshot'], 'window_resolution': result['window_resolution'],
                'trigger': 'APPROVAL_RESEARCH_VALIDATION', 'revision_parent_job_id': parent['id'],
                'review_revision_of': result['review_revision_of'], 'review_feedback_hash': result['review_feedback_hash']}
            if group:
                frozen['validation_group'] = group
            if parent['request'].get('research_mode') == 'AI_PYTHON':
                frozen['frozen_dataset'] = result['dataset']
            key = f"omb:review-validation:{parent['id']}:{version_id}"
            children[version_id] = insert_job(connection, owner, account, 'VALIDATION', parent['request'], frozen, key)
            _save(connection, parent, {**followup, 'state': 'VALIDATING',
                'validation_jobs': children, 'outcomes': outcomes})
            return None
        reviews = [row['review_id'] for row in outcomes.values() if row['state'] == 'REVIEW_REQUESTED']
        rejected = [{'strategy_version_id': version, **row} for version, row in outcomes.items() if row['state'] == 'REJECTED']
        _save(connection, parent, {**followup, 'state': 'REVIEW_REQUESTED' if reviews else 'NO_QUALIFIED_CANDIDATE',
            'validation_jobs': children, 'outcomes': outcomes, 'review_ids': reviews, 'rejected': rejected})


def dispatch_review_followups():
    with read_engine().connect() as connection:
        parents = connection.execute(text("""
            SELECT id,owner_id,account_id FROM adaptive_strategy_research_jobs
            WHERE state='COMPLETED' AND result->>'dispatcher'=:dispatcher
              AND result->'review_research'->>'auto_submit'='true'
              AND result->'review_research'->>'state' IN ('QUEUED','VALIDATING')
            ORDER BY created_at,id LIMIT 20
        """), {'dispatcher': DISPATCHER}).mappings().all()
    for identity in parents:
        try:
            request = _advance_validation(identity)
        except ValueError as error:
            # A malformed or changed frozen batch must not prevent unrelated
            # research tasks from being claimed by the existing worker.
            log.warning('Revision follow-up %s blocked (%s)', identity['id'], str(error))
            with strategy_write_engine().begin() as connection:
                parent = _lock_parent(connection, identity)
                if parent:
                    followup = parent['result']['review_research']
                    if followup['state'] not in TERMINAL:
                        _save(connection, parent, {**followup, 'state': 'NO_QUALIFIED_CANDIDATE',
                            'rejected': [*followup.get('rejected', []), {'reasons': [str(error)]}]})
            continue
        if not request:
            continue
        try:
            reply = submit_review(request['owner'], request['account'], request['version'],
                                  expected_evaluation=request['evaluation'])
        except ValueError as error:
            reply = {'gate_blockers': [str(error)]}
        with strategy_write_engine().begin() as connection:
            parent = _lock_parent(connection, identity)
            if not parent:
                continue
            followup = parent['result']['review_research']
            if followup['state'] in TERMINAL:
                continue
            outcomes = dict(followup.get('outcomes', {}))
            outcomes[request['version']] = ({'state': 'REVIEW_REQUESTED', 'review_id': reply['review_id']}
                if reply.get('review_id') else {'state': 'REJECTED', 'reasons': reply.get('gate_blockers') or ['REVIEW_VALIDATION_REQUIRED']})
            _save(connection, parent, {**followup, 'outcomes': outcomes})
