"""Read existing, account-scoped strategy, approval and matching records."""

from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.research_topics import TOPICS


def strategy_evidence(owner, account, source=None, symbol=None):
    params = {'owner': owner, 'account': account, 'source': source, 'symbol': symbol.upper() if symbol else None}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account, owner, connection=connection)
        seat_records = connection.execute(text('''
            SELECT seat.id, seat.topic_key, seat.revision, seat.updated_at, seat.strategy_version_id,
                version.definition, version.definition_hash, version.version, version.state AS version_state,
                evaluation.state AS evaluation_state, evaluation.id AS evaluation_id,
                admission.state AS admission_state, admission.evidence AS admission_evidence
            FROM adaptive_strategy_pool_seats AS seat
            LEFT JOIN adaptive_strategy_versions AS version ON version.id=seat.strategy_version_id
              AND version.owner_id=seat.owner_id AND version.deleted_at IS NULL
            LEFT JOIN adaptive_strategy_validation_runs AS evaluation ON evaluation.id=version.evaluation_id
              AND evaluation.strategy_version_id=version.id AND evaluation.owner_id=version.owner_id
              AND evaluation.strategy_hash=version.definition_hash
            LEFT JOIN adaptive_execution_admissions AS admission ON admission.account_id=seat.account_id
              AND admission.strategy_version_id=version.id
            WHERE seat.account_id=:account AND seat.owner_id=:owner
        '''), params).mappings()
        seats = {row['topic_key']: dict(row) for row in seat_records}
        scope = '''
            account_id=:account AND (CAST(:source AS text) IS NULL OR market_source=:source)
            AND (CAST(:symbol AS text) IS NULL OR symbol=:symbol)
        '''
        matches = connection.execute(text(f'''
            SELECT id, symbol, market_source, matching_timeframe, bar_closed_at, settings_revision,
                policy_version, pool_digest, factor_snapshot_id, selected_version_id, state, candidates, available_at
            FROM adaptive_strategy_match_runs WHERE {scope}
            ORDER BY bar_closed_at DESC, available_at DESC, id LIMIT 20
        '''), params).mappings()
        active = connection.execute(text(f'''
            SELECT id, symbol, market_source, strategy_version_id, match_run_id, revision, activated_at
            FROM adaptive_account_active_strategies WHERE {scope}
            ORDER BY activated_at DESC, id LIMIT 50
        '''), params).mappings()
        reviews = connection.execute(text('''
            SELECT review.id, review.strategy_version_id, review.definition_hash, review.evaluation_id,
                review.evaluation_hash, review.policy_version, review.state, review.decision, review.round_count, review.turns,
                review.created_at, review.closed_at, version.state AS version_state,
                version.evaluation_id AS current_evaluation_id, admission.state AS admission_state
            FROM strategy_review_sessions AS review
            LEFT JOIN adaptive_strategy_versions AS version ON version.id=review.strategy_version_id
              AND version.owner_id=review.owner_id AND version.deleted_at IS NULL
            LEFT JOIN adaptive_execution_admissions AS admission ON admission.account_id=review.account_id
              AND admission.strategy_version_id=version.id
            WHERE review.account_id=:account AND review.owner_id=:owner
            ORDER BY review.created_at DESC, review.id LIMIT 30
        '''), params).mappings()
        return {
            'seats': [
                {'topic_key': key, 'topic_name': name, 'seat': seats.get(key)}
                for key, name, *_ in TOPICS
            ],
            'matches': [dict(row) for row in matches],
            'active': [dict(row) for row in active],
            'reviews': [dict(row) for row in reviews],
        }
