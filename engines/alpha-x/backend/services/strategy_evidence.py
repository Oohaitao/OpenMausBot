"""Read existing, account-scoped strategy, approval and matching records."""

from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.research_topics import TOPICS


def strategy_evidence(owner, account, source=None, symbol=None):
    from services.research_math import summary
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
              AND NOT EXISTS (
                  SELECT 1 FROM adaptive_strategy_versions AS scoped
                  WHERE scoped.id=seat.strategy_version_id
                    AND COALESCE(scoped.definition ->> 'market_type', 'CRYPTO') <> 'CRYPTO'
              )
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
              AND NOT EXISTS (
                  SELECT 1 FROM adaptive_strategy_versions AS scoped
                  WHERE scoped.id=adaptive_strategy_match_runs.selected_version_id
                    AND COALESCE(scoped.definition ->> 'market_type', 'CRYPTO') <> 'CRYPTO'
              )
            ORDER BY bar_closed_at DESC, available_at DESC, id LIMIT 20
        '''), params).mappings()
        active = connection.execute(text(f'''
            SELECT id, symbol, market_source, strategy_version_id, match_run_id, revision, activated_at
            FROM adaptive_account_active_strategies WHERE {scope}
              AND NOT EXISTS (
                  SELECT 1 FROM adaptive_strategy_versions AS scoped
                  WHERE scoped.id=adaptive_account_active_strategies.strategy_version_id
                    AND COALESCE(scoped.definition ->> 'market_type', 'CRYPTO') <> 'CRYPTO'
              )
            ORDER BY activated_at DESC, id LIMIT 50
        '''), params).mappings()
        reviews = connection.execute(text('''
            SELECT review.id, review.strategy_version_id, review.definition_hash, review.evaluation_id,
                review.evaluation_hash, review.policy_version, review.state, review.decision, review.round_count, review.turns,
                review.created_at, review.closed_at, version.state AS version_state,
                version.evaluation_id AS current_evaluation_id, admission.state AS admission_state, evaluation.report AS frozen_report
            FROM strategy_review_sessions AS review
            LEFT JOIN adaptive_strategy_versions AS version ON version.id=review.strategy_version_id
              AND version.owner_id=review.owner_id AND version.deleted_at IS NULL
            LEFT JOIN adaptive_execution_admissions AS admission ON admission.account_id=review.account_id
              AND admission.strategy_version_id=version.id
            LEFT JOIN adaptive_strategy_validation_runs AS evaluation ON evaluation.id=review.evaluation_id
              AND evaluation.owner_id=review.owner_id AND evaluation.strategy_version_id=review.strategy_version_id
              AND evaluation.strategy_hash=review.definition_hash
            WHERE review.account_id=:account AND review.owner_id=:owner
              AND NOT EXISTS (
                  SELECT 1 FROM adaptive_strategy_versions AS scoped
                  WHERE scoped.id=review.strategy_version_id
                    AND COALESCE(scoped.definition ->> 'market_type', 'CRYPTO') <> 'CRYPTO'
              )
            ORDER BY review.created_at DESC, review.id LIMIT 30
        '''), params).mappings()
        return {
            'seats': [
                {'topic_key': key, 'topic_name': name, 'seat': seats.get(key)}
                for key, name, *_ in TOPICS
            ],
            'matches': [dict(row) for row in matches],
            'active': [dict(row) for row in active],
            'reviews': [{**{key: value for key, value in row.items() if key != 'frozen_report'},
                         'math_evidence': summary(row['frozen_report'] or {})} for row in reviews],
        }


def research_rankings(owner, account, source, symbol, period, forward_period, sort_by):
    """Original historical replay ranking, separate from live matcher fit."""
    import math
    from datetime import date, timedelta
    from services.factor_reads import factor_catalog

    args={'owner':owner,'account':account,'source':source,'symbol':symbol,
          'period':period,'forward':forward_period,'cutoff':date.today()-timedelta(days=7)}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account,owner,connection=connection)
        versions=connection.execute(text("""
            SELECT v.id,v.definition,v.version,e.id AS evaluation_id,e.state,e.report,e.created_at
            FROM adaptive_strategy_versions v JOIN adaptive_strategy_validation_runs e
              ON e.id=v.evaluation_id AND e.owner_id=v.owner_id AND e.strategy_version_id=v.id
            WHERE v.owner_id=:owner AND v.deleted_at IS NULL AND e.strategy_hash=v.definition_hash
              AND COALESCE(v.definition ->> 'market_type', 'CRYPTO') = 'CRYPTO'
            ORDER BY e.created_at DESC,e.id LIMIT 200
        """),args).mappings().all()
        registered={item['name'] for item in factor_catalog(owner,connection=connection)['factors']}
        factors=connection.execute(text("""
            WITH latest AS (
              SELECT DISTINCT ON (factor_name) factor_name,factor_category AS category,ic_mean,ic_std,
                  icir,win_rate,decay_half_life,sample_count,calc_date
              FROM factor_effectiveness WHERE exchange=:source AND symbol=:symbol
                AND period=:period AND forward_period=:forward
              ORDER BY factor_name,calc_date DESC
            ), recent AS (
              SELECT factor_name,AVG(ic_mean) AS ic_7d FROM factor_effectiveness
              WHERE exchange=:source AND symbol=:symbol AND period=:period AND forward_period=:forward
                AND calc_date>=:cutoff GROUP BY factor_name
            )
            SELECT latest.*,recent.ic_7d FROM latest LEFT JOIN recent USING(factor_name)
        """),args).mappings().all()
    items=[]
    for row in versions:
        definition,report=row['definition'],row['report'] or {}
        if symbol not in definition.get('symbols',[]) or source not in definition.get('market_sources',[]):
            continue
        metrics=report.get('segments',{}).get('rolling_replay',{}).get('metrics',{})
        value=metrics.get('net_return')
        if not isinstance(value,(int,float)) or not math.isfinite(value):
            continue
        items.append({'strategy_version_id':row['id'],'name':definition['name'],'family':definition.get('family'),
            'version':row['version'],'evaluation_id':row['evaluation_id'],'state':row['state'],
            'replay_metrics':metrics,'replay_window':report.get('windows',{}).get('rolling_replay'),
            'created_at':row['created_at']})
    items.sort(key=lambda item:(-item['replay_metrics']['net_return'],item['strategy_version_id']))
    scores=[]
    for row in factors:
        if row['factor_name'] not in registered:
            continue
        value={key:(None if isinstance(val,float) and not math.isfinite(val) else val) for key,val in row.items()}
        recent,baseline=value['ic_7d'],value['ic_mean']
        value['ic_trend']=round(float(recent)/float(baseline),2) if recent is not None and baseline is not None and abs(baseline)>1e-6 else None
        value['raw_sign_agreement_rate']=value['win_rate']
        value['direction_hit_rate']=None
        scores.append(value)
    scores.sort(key=lambda item:(item[sort_by] is None,-abs(item[sort_by] or 0),item['factor_name']))
    return {'items':items[:20],'factors':scores,'ranking_metric':'CONFIGURED_WINDOW_REPLAY_NET_RETURN_AFTER_COSTS',
            'comparison_policy':'RESEARCH_WINDOWS_MAY_DIFFER_NOT_A_COMMON_WINDOW_COMPARISON',
            'coverage':'LATEST_200_OWNED_EVALUATED_VERSIONS','win_rate_semantics':'RAW_FACTOR_SIGN_AGREEMENT_NOT_RULE_DIRECTION_HIT_RATE'}
