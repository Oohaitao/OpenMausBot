"""Freeze the OpenMausBot Quant factor evidence contract for an owned account."""
import math
import time
from datetime import timezone
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import factor_write_engine, read_engine
from services.account_scope import require_owned_account
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.evidence_hash import canonical_json, digest
from services.factor_reads import active_custom_factors, lock_factor_catalog,factor_definition_hash
from services.factor_registry import FACTOR_BY_NAME
from services.news_factor_evidence import news_factor_asof


SNAPSHOT_COLUMNS = 'id, bar_closed_at, asof_at, available_at, value_hash, evidence'


def _snapshot(conn, lookup):
    return conn.execute(text(f'''
        SELECT {SNAPSHOT_COLUMNS} FROM adaptive_factor_snapshots
        WHERE id = :id AND account_id = :account_id
    '''), lookup).mappings().one_or_none()


def _market_factor(conn, repository, definitions, lookup, name, period, closed_windows):
    definition = definitions.get(name)
    if definition is None:
        return None, 'FACTOR_DEFINITION_NOT_ACTIVE'
    width = interval_minutes(period) * 60
    bar_end = lookup['bar_end'] // width * width
    start = bar_end - width
    row = conn.execute(text('''
        SELECT id, value, created_at FROM factor_values
        WHERE exchange IN ('binance','hyperliquid') AND symbol= :symbol AND period = :period AND factor_name = :name
            AND timestamp = :start
        ORDER BY (value IS NOT NULL AND created_at<=to_timestamp(:observed_at) AT TIME ZONE 'UTC') DESC NULLS LAST,
                 created_at DESC NULLS LAST, id DESC LIMIT 1
    '''), {**lookup, 'period': period, 'name': name, 'start': start}).mappings().one_or_none()
    if row is None or row.value is None or not math.isfinite(row.value):
        return None, 'MISSING_REQUIRED_FACTOR'
    available = max(bar_end, int(row.created_at.replace(tzinfo=row.created_at.tzinfo or timezone.utc).timestamp())) if row.created_at else None
    if available is None or available > lookup['observed_at']:
        return None, 'FACTOR_NOT_AVAILABLE'
    if period not in closed_windows:
        bars = repository.aggregate_range(lookup['symbol'], period, start, bar_end)
        closed_windows[period] = len(bars) == 1 and bars[0]['complete'] and bars[0]['closed']
    if not closed_windows[period]:
        return None, 'INCOMPLETE_FACTOR_WINDOW'
    return {'name': name, 'period': period, 'value': row.value, 'unit': definition.get('unit', ''),
            'source_bar_closed_at': bar_end, 'available_at': available,
            'definition_hash': factor_definition_hash(definition), 'factor_value_id': row.id}, None


def freeze_snapshot(account_id, owner_id, source, symbol, period, bar_end, requirements, request_id):
    observed_at = int(time.time())
    if bar_end % (interval_minutes(period) * 60) or bar_end > observed_at:
        raise HTTPException(422, 'matching_bar_not_closed')
    unique = tuple(dict.fromkeys(requirements))
    key = digest([account_id, owner_id, source, symbol, period, bar_end, unique, str(request_id)])
    lookup = {'id': str(uuid5(NAMESPACE_URL, 'openmausbot:factor-snapshot:' + key)), 'account_id': account_id,
              'owner_id': owner_id, 'source': source, 'symbol': symbol, 'period': period,
              'bar_end': bar_end, 'observed_at': observed_at}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as conn:
        lock_factor_catalog(conn)
        require_owned_account(account_id, owner_id, connection=conn)
        saved = _snapshot(conn, lookup)
        if saved is not None:
            return dict(saved)
        payload = collect_evidence(conn, lookup, unique)
    with factor_write_engine().begin() as conn:
        saved = conn.execute(text(f'''
            INSERT INTO adaptive_factor_snapshots
                (id, account_id, symbol, market_source, matching_timeframe, bar_closed_at, asof_at, available_at, evidence, value_hash)
            SELECT :id, a.id, :symbol, :source, :period, :bar_end, :bar_end, :observed_at,
                   CAST(:evidence AS json), :value_hash
            FROM accounts AS a JOIN users AS u ON u.id = a.user_id
            WHERE a.id = :account_id AND a.user_id = :owner_id AND NOT a.is_deleted AND u.is_active = 'true'
            ON CONFLICT (id) DO NOTHING RETURNING {SNAPSHOT_COLUMNS}
        '''), {**lookup, 'evidence': canonical_json(payload), 'value_hash': digest(payload)}).mappings().one_or_none()
        if saved is None:
            require_owned_account(account_id, owner_id, connection=conn)
            saved = _snapshot(conn, lookup)
        return dict(saved)


def collect_evidence(connection, lookup, requirements):
    repository = MarketDataRepository(source=lookup['source'])
    evidence, missing, closed_windows = [], [], {}
    definitions = {name: {**value, 'source': 'builtin_registry'} for name, value in FACTOR_BY_NAME.items()}
    for row in active_custom_factors(connection):
        definitions.setdefault(row.name, {'name': row.name, 'category': row.category, 'compute_type': 'expression',
                                          'expression': row.expression})
    for name, period in requirements:
        if name.startswith('NEWS_'):
            fact = news_factor_asof(connection, lookup['owner_id'], name, lookup['bar_end'])
            item = ({**fact, 'period': period, 'source_bar_closed_at': lookup['bar_end'],
                     'factor_value_id': fact['snapshot_id']} if fact and fact['state'] == 'FRESH' else None)
            reason = 'NEWS_FACTOR_STALE_OR_UNAVAILABLE'
        else:
            item, reason = _market_factor(connection, repository, definitions, lookup, name, period, closed_windows)
        if item is None:
            missing.append({'name': name, 'period': period, 'reason': reason})
        else:
            evidence.append(item)
    return {'factors': evidence, 'missing': missing, 'quality': 'INCOMPLETE' if missing else 'COMPLETE',
            'statistics': [], 'statistics_status': 'NOT_USED_WITHOUT_ASOF_PROOF'}
