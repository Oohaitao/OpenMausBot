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
