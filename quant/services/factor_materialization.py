
"""Reconstruct registered factors against the existing canonical closed-bar store."""
import hashlib
import math
import time
from functools import cache
from pathlib import Path

from sqlalchemy import Column, DateTime, Float, Integer, MetaData, String, Table, func
from sqlalchemy.dialects.postgresql import insert

from database.connection import factor_write_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_market_evidence import HistoricalMarketEvidenceService
from services.factor_expression_engine import factor_expression_engine, parse_expression
from services.factor_registry import FACTOR_BY_NAME, FACTOR_REGISTRY
from services.evidence_hash import digest
from services.factor_reads import active_custom_factors, factor_definition_hash, lock_factor_catalog
from services.factor_series import RECONSTRUCTED, extract_derived_series, extract_technical_series, warmup_bars
from services.research_budget import check_budget
from services.technical_indicators import calculate_indicators


_FACTOR_VALUES = Table(
    'factor_values', MetaData(),
    Column('exchange', String), Column('symbol', String), Column('period', String),
    Column('factor_name', String), Column('factor_category', String), Column('timestamp', Integer),
    Column('value', Float), Column('historical_value', Float), Column('available_at', Integer),
    Column('availability_basis', String), Column('created_at', DateTime),
)

_IDENTITY = ('exchange', 'symbol', 'period', 'factor_name', 'timestamp')
_FULL_SERIES_FUNCTIONS = {'RANK', 'ZSCORE'}
MICROSTRUCTURE_FACTORS = frozenset(d['name'] for d in FACTOR_REGISTRY if d['compute_type'] == 'microstructure')
_ENGINE_VERSION_TAG = 'factor-engine-v2'
_ENGINE_FILES = (
    'factor_materialization.py',
    'factor_expression_engine.py',
    'factor_series.py',
    'technical_indicators.py',
    'factor_market_evidence.py',
    'canonical_market/repository.py',
    'factor_registry.py',
)


@cache
def factor_engine_version():
    """Content-addressed fingerprint of the factor engine code for cache invalidation."""
    services_dir = Path(__file__).resolve().parent
    file_hashes = {}
    for name in _ENGINE_FILES:
        path = services_dir / name
        if path.is_file():
            file_hashes[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return digest({'tag': _ENGINE_VERSION_TAG, 'files': file_hashes})


def factor_definitions_version(custom_factors=()):
    """Deterministic version digest covering built-in and active custom factor definitions."""
    builtins = sorted(
        (d['name'], factor_definition_hash(d))
        for d in FACTOR_REGISTRY
    )
    customs = sorted(
        (
            str(d['name']),
            str(d.get('category', '')),
            str(d.get('expression', '')),
            bool(d.get('is_active', True)),
        )
        for d in custom_factors
        if len(str(d.get('name', ''))) <= 80
    )
    return digest({'builtins': builtins, 'customs': customs})


def classify_missing_gaps(missing):
    """Split missing factor records into stable history/expression gaps vs retryable gaps."""
    insufficient_history = []
    deterministic_error = []
    retryable_gap = []
    for item in missing:
        reason = item.get('reason')
        name = item.get('name')
        if reason == 'insufficient_closed_bars':
            insufficient_history.append(item)
        elif reason == 'expression_error':
            deterministic_error.append(item)
        elif reason == 'missing_closed_bucket' or name in MICROSTRUCTURE_FACTORS:
            retryable_gap.append(item)
        else:
            retryable_gap.append(item)
    return {
        'insufficient_history': insufficient_history,
        'deterministic_error': deterministic_error,
        'retryable_gap': retryable_gap,
    }


def build_input_fingerprint(
    source,
    symbol,
    period,
    bar_end,
    history_revision,
    definitions_version,
    engine_version,
    *,
    micro_revision=None,
):
    """Build the input version fingerprint used to skip unchanged factor recomputations.

    Returns None when any required version input cannot be confirmed so callers fall back
    to the full calculation path.
    """
    if history_revision is None or not definitions_version or not engine_version:
        return None
    payload = {
        'source': source,
        'symbol': symbol,
        'period': period,
        'bar_end': int(bar_end),
        'history_revision': history_revision,
        'definitions_version': definitions_version,
        'engine_version': engine_version,
    }
    if micro_revision is not None:
        payload['micro_revision'] = micro_revision
    return digest(payload)


def _segments(bars, width):
    segments = []
    for bar in bars:
        if not segments or bar['timestamp'] != segments[-1][-1]['timestamp'] + width:
            segments.append([])
        segments[-1].append(bar)
    return segments


def _series(definition, indicators, bars):
    if definition['compute_type'] == 'technical':
        return extract_technical_series(definition, indicators, bars, len(bars))
    return extract_derived_series(definition, bars, len(bars))


def _indicator_keys(definitions):
    return list(dict.fromkeys(d['indicator_key'] for d in definitions if d['compute_type'] == 'technical'))


def historical_expression_error(expression):
    try:
        parse_expression(expression)
    except (SyntaxError, ValueError, OverflowError):
        return 'FACTOR_HISTORY_EXPRESSION_INVALID'
    return None


def historical_expression_series(expression,bars,*,start_at=0):
    """Preserve whole-series operator semantics at each historical cutoff.

    A nested RANK/ZSCORE must be evaluated in its actual prefix context, not
    replaced by an expanding rank inside the AST (that changes nested DELAY).
    """
    _, dependencies=parse_expression(expression)
    if not _FULL_SERIES_FUNCTIONS.intersection(dependencies):
        return factor_expression_engine.execute(expression,bars)
    values=[None]*len(bars)
    evaluated=False
    failure=None
    for end in range(10,len(bars)+1):
        if bars[end-1]['timestamp']<start_at:
            continue
        check_budget()
        series,error=factor_expression_engine.execute(expression,bars[:end])
        if series is not None and len(series)==end:
            evaluated=True
            value=float(series.iloc[-1])
            if math.isfinite(value):
                values[end-1]=value
        elif error:
            failure=error
    if failure and not evaluated:
        return None,failure
    return values,None


def calculate_history(exchange, symbol, period, names, start, end, custom_factors=(), *, for_research=False):
    """Return the exact points eligible for materialization within an explicit window."""
    width = interval_minutes(period) * 60
    max_window = 180 * 86400 + 2 * width if for_research else min(180 * 86400, 10_000 * width)
    if not 0 < start < end <= int(time.time()) or end - start > max_window:
        raise ValueError('FACTOR_HISTORY_WINDOW_INVALID')
    expressions = {definition.name: {**definition, 'compute_type': 'expression'}
                   for definition in custom_factors if len(definition.name) <= 80}
    definitions = [FACTOR_BY_NAME.get(name, expressions.get(name)) for name in dict.fromkeys(names)]
    if not definitions or any(definition is None for definition in definitions):
        raise ValueError('FACTOR_HISTORY_DEFINITION_UNSUPPORTED')
    for definition in definitions:
        if definition['compute_type'] == 'expression':
            error = historical_expression_error(definition['expression'])
            if error:
                raise ValueError(error)

    repository = MarketDataRepository(source=exchange)
    # Recursive indicators must use the same segment origin for overlapping requests.
    bars = repository.aggregate_range(symbol, period, 0, end)
    technical = _indicator_keys(definitions)

    evidence = HistoricalMarketEvidenceService(repository)
    rows = []
    for segment in _segments(bars, width):
        check_budget()
        selected = [bar for bar in segment if start <= bar['timestamp']]
        if not selected:
            continue
        sources = {bar["timestamp"]: bar.get("source") or exchange for bar in selected}
        indicators = calculate_indicators(segment, technical) if technical else {}
        for definition in definitions:
            check_budget()
            kind = definition['compute_type']
            if kind == 'microstructure':
                closed, _ = evidence.series(definition['name'], symbol, period, selected)
                points = [(at - width, value) for at, value in closed]
            elif kind == 'expression':
                if len(segment) < 10:
                    continue
                series, _ = historical_expression_series(definition['expression'], segment,start_at=start)
                if series is None or len(series) != len(segment):
                    raise ValueError('FACTOR_HISTORY_EXPRESSION_INVALID')
                points = ((bar['timestamp'], value) for bar, value in zip(segment, series))
            else:
                values = _series(definition, indicators, segment)
                warmup = warmup_bars(definition)
                points = [(bar['timestamp'], value) for i, (bar, value) in enumerate(zip(segment, values or ()), 1)
                          if i >= warmup]
            for at, value in points:
                if start <= at and at + width <= end and value is not None and math.isfinite(float(value)):
                    rows.append(dict(exchange=sources[at], symbol=symbol, period=period, factor_name=definition['name'],
                                     factor_category=definition['category'], timestamp=at, value=None,
                                     historical_value=float(value), available_at=at + width, availability_basis=RECONSTRUCTED))
    return rows


def calculate_latest(repository, symbol, period, bar_end, custom_factors=()):
    width = interval_minutes(period) * 60
    segments = _segments(repository.aggregate_range(symbol, period, 0, bar_end), width)
    if not segments or segments[-1][-1]['timestamp'] + width != bar_end:
        return [], [{'reason': 'missing_closed_bucket'}]
    bars = segments[-1]
    source = bars[-1].get("source") or repository.source
    # Each formula has its own warmup. A long EMA must not block shorter complete inputs.
    ready = [d for d in FACTOR_REGISTRY if len(bars) >= warmup_bars(d)]
    indicators = calculate_indicators(bars, _indicator_keys(ready))
    evidence = HistoricalMarketEvidenceService(repository)
    rows, missing = [], []
    for definition in FACTOR_REGISTRY:
        name = definition['name']
        value = None
        if definition['compute_type'] == 'microstructure':
            points, _ = evidence.series(name, symbol, period, bars[-1:])
            if points and points[-1][0] == bar_end:
                value = points[-1][1]
        elif len(bars) >= warmup_bars(definition):
            values = _series(definition, indicators, bars)
            if values:
                value = values[-1]
        if value is None or not math.isfinite(float(value)):
            required = warmup_bars(definition)
            missing.append({'name':name, 'reason':'insufficient_closed_bars' if len(bars)<required
                            else 'source_or_history_unavailable', 'available_bars':len(bars), 'required_bars':required})
            continue
        rows.append(dict(exchange=source, symbol=symbol, period=period, factor_name=name,
                         factor_category=definition['category'], timestamp=bar_end - width, value=float(value)))
    frame = factor_expression_engine.prepare_frame(bars) if custom_factors else None
    for definition in custom_factors:
        name = definition['name']
        if name in FACTOR_BY_NAME or len(name) > 80:
            continue
        if len(bars) < 10:
            missing.append({'name':name,'reason':'insufficient_closed_bars','available_bars':len(bars),'required_bars':10})
            continue
        values, failure = factor_expression_engine.execute(definition['expression'], frame)
        last = values.iloc[-1] if values is not None and len(values) == len(bars) else None
        if last is None or not math.isfinite(float(last)):
            missing.append({'name': name, 'reason': 'expression_error' if failure else 'source_or_history_unavailable'})
            continue
        rows.append(dict(exchange=source, symbol=symbol, period=period, factor_name=name,
                         factor_category=definition['category'], timestamp=bar_end - width, value=float(last)))
    return rows, missing


def persist_latest(connection, rows):
    if not rows:
        return 0
    statement = insert(_FACTOR_VALUES).values(sorted(rows, key=lambda row: row['factor_name']))
    statement = statement.on_conflict_do_update(
        index_elements=_IDENTITY,
        set_={'value': statement.excluded.value, 'created_at': func.timezone('UTC', func.now())},
        where=_FACTOR_VALUES.c.value.is_(None),
    )
    return max(0, connection.execute(statement).rowcount)


def persist_history(connection, rows):
    """Keep the online value and wall-clock insertion time on conflict."""
    changed = 0
    rows = sorted(rows, key=lambda row: tuple(row[key] for key in _IDENTITY))
    for offset in range(0, len(rows), 1000):
        check_budget()
        statement = insert(_FACTOR_VALUES).values(rows[offset:offset + 1000])
        statement = statement.on_conflict_do_update(
            index_elements=_IDENTITY,
            set_={key: getattr(statement.excluded, key) for key in ('historical_value', 'available_at', 'availability_basis')},
            where=_FACTOR_VALUES.c.historical_value.is_(None),
        )
        changed += max(0, connection.execute(statement).rowcount)
    return {'computed_rows': len(rows), 'changed_rows': changed, 'basis': RECONSTRUCTED}


def materialize_history(exchange, symbol, period, names, start, end):
    with factor_write_engine().begin() as connection:
        lock_factor_catalog(connection)
        definitions = active_custom_factors(connection) if any(name not in FACTOR_BY_NAME for name in names) else ()
        return persist_history(connection, calculate_history(exchange, symbol, period, names, start, end, definitions))
