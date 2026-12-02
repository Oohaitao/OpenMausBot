"""Read current factor definitions and original observations from Alpha-X storage."""
import math
import time
from contextlib import nullcontext

from sqlalchemy import text

from database.connection import read_engine
from services.evidence_hash import digest
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_registry import CATEGORY_LABELS, FACTOR_REGISTRY


def lock_factor_catalog(connection, *, exclusive=False):
    lock = 'pg_advisory_xact_lock' if exclusive else 'pg_advisory_xact_lock_shared'
    connection.execute(text(f"SELECT {lock}(hashtextextended('openmausbot:factor-catalog', 0))"))


def custom_factors(conn, *, include_inactive=False):
    return conn.execute(text('''
        SELECT id, name, category, source, description, expression, is_active FROM custom_factors
        WHERE :include_inactive OR is_active = true ORDER BY name
    '''), {'include_inactive': include_inactive}).mappings().all()


def active_custom_factors(conn):
    return custom_factors(conn)


def factor_catalog(owner_id=None, *, connection=None, include_inactive=False):
    builtin = [{**factor, 'source': 'builtin'} for factor in FACTOR_REGISTRY]
    with (read_engine().connect() if connection is None else nullcontext(connection)) as conn:
        custom = custom_factors(conn, include_inactive=include_inactive)
        news = conn.execute(text('''
            SELECT factor.name, factor.description, factor.algorithm_version, factor.definition_hash
            FROM news_factor_definitions AS factor JOIN users ON users.id = factor.owner_id
            WHERE factor.owner_id = :owner_id AND factor.active = true AND users.is_active = 'true'
            ORDER BY factor.name
        '''), {'owner_id': owner_id}).mappings().all() if owner_id is not None else []
    expressions = [{
        'name': row.name, 'category': row.category, 'source': row.source,
        'display_name': row.name, 'display_name_zh': row.name,
        'description': row.description or row.expression, 'description_zh': row.description or row.expression,
        'expression': row.expression, 'custom_id': row.id, 'compute_type': 'expression', 'is_active': row.is_active,
        'definition_hash': digest({'name': row.name, 'category': row.category, 'expression': row.expression}),
    } for row in custom]
    scoped_news = [{**row, 'category': 'news_sentiment', 'source': 'ai_news', 'compute_type': 'news_snapshot',
                    'display_name': row.name, 'display_name_zh': row.name} for row in news]
    labels = {**CATEGORY_LABELS, 'news_sentiment': {'en': 'News sentiment', 'zh': '新闻情绪'},
              'custom': {'en': 'Custom', 'zh': '自定义'}, 'composite': {'en': 'Composite', 'zh': '复合'},
              'statistical': {'en': 'Statistical', 'zh': '统计'}}
    return {'factors': builtin + expressions + scoped_news, 'category_labels': labels}


def factor_observations(source, symbol, period, name, cutoff=None):
    now = int(time.time())
    cutoff = min(cutoff, now) if cutoff is not None else now
    width = interval_minutes(period) * 60
    with read_engine().connect() as conn:
        rows = conn.execute(text('''
            SELECT name, timestamp,
                CASE WHEN observed_at <= :cutoff THEN value END AS value,
                CASE WHEN reconstructed_at <= :cutoff THEN historical_value END AS historical_value,
                CASE WHEN reconstructed_at <= :cutoff THEN availability_basis END AS availability_basis,
                CASE WHEN observed_at <= :cutoff AND value IS NOT NULL THEN observed_at END AS observed_available_at,
                CASE WHEN reconstructed_at <= :cutoff THEN reconstructed_at END AS historical_available_at,
                LEAST(CASE WHEN value IS NOT NULL THEN observed_at END, reconstructed_at) AS available_at
            FROM (
                SELECT factor_name AS name, timestamp, value, historical_value, availability_basis,
                    CASE WHEN created_at IS NOT NULL THEN GREATEST(timestamp + :width,
                        CAST(FLOOR(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC')) AS bigint)) END AS observed_at,
                    CASE WHEN historical_value IS NOT NULL AND available_at IS NOT NULL
                        THEN GREATEST(timestamp + :width, available_at) END AS reconstructed_at
                FROM factor_values
                WHERE exchange = :source AND symbol = :symbol AND period = :period AND factor_name = :name
            ) AS history
            WHERE ((observed_at <= :cutoff AND value IS NOT NULL) OR reconstructed_at <= :cutoff)
            ORDER BY timestamp DESC LIMIT 120
        '''), {'source': source, 'symbol': symbol, 'period': period, 'name': name,
               'width': width, 'cutoff': cutoff}).mappings().all()
    items = []
    for row in reversed(rows):
        item = dict(row)
        for field in ('value', 'historical_value'):
            value = item[field]
            if value is not None and not math.isfinite(value):
                item[field] = None
        items.append(item)
    return {'source': source, 'symbol': symbol, 'period': period, 'name': name, 'cutoff': cutoff, 'items': items}


def factor_effectiveness(source, symbol, period, name, forward_period):
    with read_engine().connect() as conn:
        rows = conn.execute(text('''
            SELECT calc_date, lookback_days, ic_mean, ic_std, icir, win_rate, decay_half_life, sample_count
            FROM factor_effectiveness
            WHERE exchange = :source AND symbol = :symbol AND period = :period
                AND factor_name = :name AND forward_period = :forward_period
            ORDER BY calc_date DESC LIMIT 60
        '''), {'source': source, 'symbol': symbol, 'period': period, 'name': name,
               'forward_period': forward_period}).mappings().all()
    timeline = [{key: (None if isinstance(value, float) and not math.isfinite(value) else value)
                 for key, value in row.items()} for row in rows]
    return {'source': source, 'symbol': symbol, 'period': period, 'name': name, 'forward_period': forward_period,
            'data': timeline[0] if timeline else None, 'items': timeline}
