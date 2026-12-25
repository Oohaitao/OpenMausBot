"""Read current factor definitions and original observations from OpenMausBot Quant storage."""
import math
import time
from contextlib import nullcontext

from sqlalchemy import text

from database.connection import read_engine
from services.evidence_hash import digest
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_registry import CATEGORY_LABELS, FACTOR_REGISTRY,FACTOR_BY_NAME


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


def factor_definition_hash(definition):
    name=definition['name']
    if definition['compute_type']=='news_snapshot':
        return definition['definition_hash']
    if name in FACTOR_BY_NAME:
        return digest({**FACTOR_BY_NAME[name],'source':'builtin_registry'})
    return digest({'name':name,'category':definition['category'],'compute_type':'expression',
                   'expression':definition['expression']})


def factor_catalog(owner_id=None, *, connection=None, include_inactive=False):
    builtin = [{**factor, 'source': 'builtin','definition_hash':factor_definition_hash(factor)} for factor in FACTOR_REGISTRY]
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
        'definition_hash': factor_definition_hash({'name':row.name,'category':row.category,'compute_type':'expression','expression':row.expression}),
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
            SELECT DISTINCT ON (timestamp) name, timestamp, exchange AS source,
                CASE WHEN observed_at <= :cutoff THEN value END AS value,
                CASE WHEN reconstructed_at <= :cutoff THEN historical_value END AS historical_value,
                CASE WHEN reconstructed_at <= :cutoff THEN availability_basis END AS availability_basis,
                CASE WHEN observed_at <= :cutoff AND value IS NOT NULL THEN observed_at END AS observed_available_at,
                CASE WHEN reconstructed_at <= :cutoff THEN reconstructed_at END AS historical_available_at,
                LEAST(CASE WHEN value IS NOT NULL THEN observed_at END, reconstructed_at) AS available_at
            FROM (
                SELECT id, exchange, factor_name AS name, timestamp, value, historical_value, availability_basis,
                    CASE WHEN created_at IS NOT NULL THEN GREATEST(timestamp + :width,
                        CAST(FLOOR(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC')) AS bigint)) END AS observed_at,
                    CASE WHEN historical_value IS NOT NULL AND available_at IS NOT NULL
                        THEN GREATEST(timestamp + :width, available_at) END AS reconstructed_at
                FROM factor_values
                WHERE exchange IN ('binance','hyperliquid') AND symbol= :symbol AND period = :period AND factor_name = :name
            ) AS history
            WHERE ((observed_at <= :cutoff AND value IS NOT NULL) OR reconstructed_at <= :cutoff)
            ORDER BY timestamp DESC, (observed_at <= :cutoff AND value IS NOT NULL) DESC NULLS LAST, observed_at DESC NULLS LAST, id DESC LIMIT 120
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
            SELECT DISTINCT ON (calc_date) calc_date, exchange AS source, lookback_days, ic_mean, ic_std, icir, win_rate, decay_half_life, sample_count
            FROM factor_effectiveness
            WHERE exchange IN ('binance','hyperliquid') AND symbol= :symbol AND period = :period
                AND factor_name = :name AND forward_period = :forward_period
            ORDER BY calc_date DESC,created_at DESC,id DESC LIMIT 60
        '''), {'source': source, 'symbol': symbol, 'period': period, 'name': name,
               'forward_period': forward_period}).mappings().all()
    timeline = [{key: (None if isinstance(value, float) and not math.isfinite(value) else value)
                 for key, value in row.items()} for row in rows]
    return {'source': source, 'symbol': symbol, 'period': period, 'name': name, 'forward_period': forward_period,
            'data': timeline[0] if timeline else None, 'items': timeline}


def effectiveness_windows(source,symbol,period,name):
    with read_engine().connect() as conn:
        rows=conn.execute(text("""
            SELECT DISTINCT ON (forward_period) forward_period,calc_date,ic_mean,ic_std,icir,
                win_rate,decay_half_life,sample_count,lookback_days
            FROM factor_effectiveness
            WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period AND factor_name=:name
            ORDER BY forward_period,calc_date DESC,created_at DESC,id DESC
        """),{'source':source,'symbol':symbol,'period':period,'name':name}).mappings().all()
    items=[{key:None if isinstance(value,float) and not math.isfinite(value) else value
            for key,value in row.items()} for row in rows]
    return {'items':items,'win_rate_semantics':'RAW_FACTOR_SIGN_AGREEMENT_NOT_RULE_DIRECTION_HIT_RATE'}


def computation_status(owner):
    from services.canonical_market.realtime_cache import read_cache
    with read_engine().connect() as conn:
        values=conn.execute(text("""
            SELECT 'crypto' AS exchange,period,count(*) AS records,count(value) AS online_records,
                count(historical_value) AS reconstructed_records,count(DISTINCT symbol) AS symbols,
                max(timestamp) AS latest_bar,max(created_at) AS latest_write
            FROM (SELECT DISTINCT ON (symbol,period,factor_name,timestamp) symbol,period,timestamp,value,historical_value,created_at
                  FROM factor_values ORDER BY symbol,period,factor_name,timestamp,(value IS NOT NULL) DESC,created_at DESC,id DESC) v
            GROUP BY period ORDER BY period
        """)).mappings().all()
        statistics=conn.execute(text("""
            SELECT 'crypto' AS exchange,period,count(DISTINCT (symbol,factor_name,forward_period,calc_date)) AS records,max(calc_date) AS latest_date
            FROM factor_effectiveness GROUP BY period ORDER BY period
        """)).mappings().all()
        catalog=factor_catalog(owner,connection=conn)
    heartbeat=read_cache('quant:worker:factor')
    return {'items':[dict(row) for row in values],'statistics':[dict(row) for row in statistics],
        'registered_factors':len(catalog['factors']),'heartbeat':heartbeat or None,
        'worker_observed':bool(heartbeat.get('observed_at')),'compute_interval_seconds':60}


def top_factor_observations(connection,symbol,source,config,cutoff):
    """Original current top-factor view; do not claim historical revision proof."""
    period=config.get('period','4h')
    forward=config.get('forward_period','4h')
    count=config.get('top_n',5)
    base={'items':[],'selected_count':count,'cutoff':cutoff,'provenance':'CURRENT_STATISTICS_OBSERVATION'}
    if not config.get('enabled'):
        return {**base,'availability':'disabled'}
    if abs(time.time()-cutoff)>300:
        return {**base,'availability':'unavailable','reason':'historical_statistics_not_versioned'}
    if period not in ('3m','15m','1h','4h') or forward not in ('1h','4h','12h','24h') or count not in (3,5,10):
        return {**base,'availability':'unavailable','reason':'invalid_top_factor_profile'}
    width=interval_minutes(period)*60
    rows=connection.execute(text("""
        WITH ranked AS (
            SELECT DISTINCT ON (factor_name) id,factor_name,factor_category,win_rate,ic_mean,icir,
                sample_count,lookback_days,calc_date,created_at
            FROM factor_effectiveness WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period
                AND forward_period=:forward AND created_at<=to_timestamp(:cutoff) AT TIME ZONE 'UTC'
            ORDER BY factor_name,calc_date DESC,created_at DESC,id DESC
        )
        SELECT r.*,v.id AS factor_value_id,v.value,v.timestamp,v.created_at AS value_created_at
        FROM ranked r JOIN LATERAL (
            SELECT id,value,timestamp,created_at FROM factor_values
            WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period AND factor_name=r.factor_name
              AND timestamp+:width<=:cutoff AND timestamp+:width>=:cutoff-2*:width
              AND created_at<=to_timestamp(:cutoff) AT TIME ZONE 'UTC' AND value IS NOT NULL
            ORDER BY timestamp DESC,created_at DESC,id DESC LIMIT 1
        ) v ON TRUE WHERE r.win_rate>=0 AND r.win_rate<=1
        ORDER BY r.win_rate DESC,r.sample_count DESC NULLS LAST,r.factor_name
    """),{'source':source,'symbol':symbol,'period':period,'forward':forward,'cutoff':cutoff,'width':width}).mappings()
    registered={**FACTOR_BY_NAME,**{r.name:{'name':r.name,'category':r.category,'compute_type':'expression','expression':r.expression}
                                   for r in active_custom_factors(connection) if r.name not in FACTOR_BY_NAME}}
    for row in rows:
        if row['factor_name'] not in registered or not math.isfinite(row['value']):
            continue
        item={k:None if isinstance(v,float) and not math.isfinite(v) else v.isoformat() if hasattr(v,'isoformat') else v for k,v in row.items()}
        base['items'].append({**item,'period':period,'forward_period':forward,'closed_at':row['timestamp']+width,
                             'definition_hash':factor_definition_hash(registered[row['factor_name']]),
                             'win_rate_semantics':'RAW_FACTOR_SIGN_AGREEMENT_NOT_RULE_DIRECTION_HIT_RATE'})
        if len(base['items'])==count:
            break
    return {**base,'actual_count':len(base['items']),'availability':'available' if len(base['items'])==count else 'insufficient' if base['items'] else 'unavailable'}


def factor_overview(owner,source,symbol,period,forward):
    from datetime import datetime,timezone,timedelta
    with read_engine().connect() as conn:
        catalog=factor_catalog(owner,connection=conn,include_inactive=True)
        args={'source':source,'symbol':symbol,'period':period,'forward':forward,
              'cutoff':datetime.now(timezone.utc).date()-timedelta(days=7)}
        values=conn.execute(text("""
            SELECT DISTINCT ON (factor_name) factor_name,value,timestamp,created_at
            FROM factor_values WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period AND value IS NOT NULL
            ORDER BY factor_name,timestamp DESC,created_at DESC,id DESC
        """),args).mappings().all()
        stats=conn.execute(text("""
            WITH latest AS (
                SELECT DISTINCT ON (factor_name) factor_name,ic_mean,icir,win_rate,decay_half_life,sample_count,calc_date
                FROM factor_effectiveness WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period AND forward_period=:forward
                ORDER BY factor_name,calc_date DESC,created_at DESC,id DESC
            ), recent AS (
                SELECT factor_name,avg(ic_mean) AS ic_7d FROM (
                    SELECT DISTINCT ON (factor_name,calc_date) factor_name,ic_mean FROM factor_effectiveness
                    WHERE symbol=:symbol AND period=:period AND forward_period=:forward AND calc_date>=:cutoff
                    ORDER BY factor_name,calc_date,created_at DESC,id DESC
                ) daily GROUP BY factor_name
            ) SELECT latest.*,recent.ic_7d FROM latest LEFT JOIN recent USING(factor_name)
        """),args).mappings().all()
    by_value={r['factor_name']:dict(r) for r in values}
    by_stat={r['factor_name']:dict(r) for r in stats}
    items=[]
    for definition in catalog['factors']:
        if definition['compute_type']=='news_snapshot':
            continue
        name=definition['name']
        row={**by_value.get(name,{}),**by_stat.get(name,{})}
        row={key:None if isinstance(value,float) and not math.isfinite(value) else value for key,value in row.items()}
        recent,ic=row.get('ic_7d'),row.get('ic_mean')
        items.append({**definition,**row,'ic_trend':round(recent/ic,2) if recent is not None and ic is not None and abs(ic)>1e-6 else None})
    return {'items':items,'win_rate_semantics':'RAW_FACTOR_SIGN_AGREEMENT_NOT_RULE_DIRECTION_HIT_RATE'}
