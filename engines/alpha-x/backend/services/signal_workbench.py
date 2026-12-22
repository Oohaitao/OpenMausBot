"""Configuration and closed-history replay for market signals."""
import json
import math
import os
import re
import statistics
import time
from functools import cache
from operator import ge, gt, le, lt
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import create_engine, text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine, source_pool_options
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.source import MarketType, equity_baseline, equity_baseline_bindings, instrument_catalog
from services.canonical_market.timeframe_aggregation_service import aggregate_minutes, interval_minutes
from services.technical_indicators import calculate_indicators
from services.evidence_hash import digest
from services.signal_rules import (DEFAULT_COOLDOWN_SECONDS, CRYPTO_METRICS, LOOKBACK, advance_pool, combine,
                                   derivative_points, evidence, measure, relative_points)


Venue = Literal['hyperliquid', 'binance']
Period = Literal['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d']
COMPARISONS = {
    '>': gt, 'greater_than': gt, 'gt': gt, '>=': ge, 'greater_than_or_equal': ge, 'gte': ge,
    '<': lt, 'less_than': lt, 'lt': lt, '<=': le, 'less_than_or_equal': le, 'lte': le,
}
for alias in ('==', 'equal', 'eq'):
    COMPARISONS[alias] = lambda value, threshold: abs(value - threshold) < 1e-9
for alias in ('!=', 'not_equal', 'ne'):
    COMPARISONS[alias] = lambda value, threshold: abs(value - threshold) >= 1e-9
for alias in ('abs_greater_than', 'abs_gt'):
    COMPARISONS[alias] = lambda value, threshold: abs(value) > threshold
for alias in ('abs_less_than', 'abs_lt'):
    COMPARISONS[alias] = lambda value, threshold: abs(value) < threshold
FLOW_METRICS = {'cvd', 'taker_ratio', 'taker_volume'}
METRIC_ALIASES = {'taker_buy_ratio': 'taker_ratio'}
ASSET_METRICS = {'oi', 'oi_delta', 'oi_delta_percent', 'funding', 'funding_rate'}
BOOK_METRICS = {'depth_ratio', 'order_imbalance'}
PRICE_METRICS = {'price_change', 'volatility', 'macd'}
MACD_EVENTS = {'golden_cross', 'death_cross', 'histogram_positive', 'histogram_negative',
               'macd_above_zero', 'macd_below_zero'}
EQUITY_METRICS = PRICE_METRICS | FLOW_METRICS


def signal_exchange(venue, market_type):
    return 'equity:' + venue if market_type == 'US_EQUITY' else 'crypto'


def equity_signal_baselines():
    with read_engine().connect() as connection:
        catalog = instrument_catalog('US_EQUITY', connection=connection)['instruments']
        bindings = equity_baseline_bindings(connection=connection)
    result = {venue: {} for venue in ('binance', 'hyperliquid')}
    for item in catalog:
        if baseline := equity_baseline(item, catalog=catalog, bindings=bindings):
            result[baseline['venue']][baseline['venue_symbol'].upper()] = baseline
    return result


class SignalWrite(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int | None = Field(default=None, gt=0)
    signal_name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=2000)
    trigger_condition: dict
    enabled: bool
    exchange: Venue
    market_type: MarketType = 'CRYPTO'


class WalletSourceConfig(BaseModel):
    model_config = ConfigDict(extra='forbid')
    addresses: list[Annotated[str, Field(pattern=r'^0x[0-9a-fA-F]{40}$')]] = Field(min_length=1, max_length=50)
    event_types: list[Annotated[str, Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')]] = Field(
        default_factory=list, max_length=30)


class PoolWrite(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int | None = Field(default=None, gt=0)
    pool_name: str = Field(min_length=1, max_length=100)
    signal_ids: list[int] = Field(max_length=50)
    symbols: list[str] = Field(max_length=50)
    logic: Literal['AND', 'OR', 'MOMENTUM']
    cooldown_seconds: int | None = Field(default=None, ge=0, le=86400)
    enabled: bool
    exchange: Venue
    source_type: Literal['market_signals', 'wallet_tracking'] = 'market_signals'
    source_config: WalletSourceConfig | None = None
    market_type: MarketType = 'CRYPTO'


class DeleteSignalRecord(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int = Field(gt=0)
    kind: Literal['signal', 'pool']
    market_type: MarketType = 'CRYPTO'


class ReplayRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    symbol: str = Field(min_length=1, max_length=20, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')
    source: Venue
    start: int = Field(gt=0)
    end: int = Field(gt=0)
    signal_id: int | None = Field(default=None, gt=0)
    pool_id: int | None = Field(default=None, gt=0)
    trigger_condition: dict | None = None
    market_type: MarketType = 'CRYPTO'


def _fail(reason):
    raise ValueError(reason)


def _finite(value):
    return type(value) in (float, int) and math.isfinite(value)


def _condition(value):
    metric = value.get('metric')
    period = value.get('time_window', '5m')
    intervals = ('1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d')
    if type(period) is int and period > 0:
        legacy_periods = ((60, '1m'), (180, '3m'), (300, '5m'), (900, '15m'),
                          (1800, '30m'), (3600, '1h'), (7200, '2h'))
        period = next((name for seconds, name in legacy_periods if period <= seconds), '4h')
    if period not in intervals or not isinstance(metric, str):
        _fail('SIGNAL_METRIC_OR_PERIOD_INVALID')
    metric = METRIC_ALIASES.get(metric, metric)
    if metric == 'taker_volume':
        ratio, volume = value.get('ratio_threshold', 1.5), value.get('volume_threshold', 0)
        if value.get('direction', 'any') not in ('buy', 'sell', 'any') or not _finite(ratio) or ratio < 1 or not _finite(volume) or volume < 0:
            _fail('SIGNAL_TAKER_CONDITION_INVALID')
    elif metric == 'macd':
        events = value.get('event_types')
        if not isinstance(events, list) or not events or any(not isinstance(event, str) or event not in MACD_EVENTS for event in events):
            _fail('SIGNAL_MACD_EVENTS_INVALID')
    elif metric in FLOW_METRICS | ASSET_METRICS | BOOK_METRICS | PRICE_METRICS | CRYPTO_METRICS or metric.startswith('factor:'):
        operator = value.get('operator')
        if not isinstance(operator, str) or operator not in COMPARISONS or not _finite(value.get('threshold')):
            _fail('SIGNAL_THRESHOLD_INVALID')
        for key in ("volume_ratio", "min_range_pct"):
            if key in value and (not _finite(value[key]) or value[key] <= 0):
                _fail('SIGNAL_THRESHOLD_INVALID')
        if metric.startswith('factor:') and not metric.removeprefix('factor:').strip():
            _fail('SIGNAL_FACTOR_NAME_REQUIRED')
    else:
        _fail('SIGNAL_METRIC_OR_PERIOD_INVALID')
    return metric, period


@cache
def _write_engine(url):
    return create_engine(url, pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


def write_engine():
    url = os.environ.get('QUANT_SIGNAL_WRITE_DATABASE_URL')
    if not url:
        raise HTTPException(503, 'Signal writer is not configured')
    return _write_engine(url)


def signal_writer_status():
    if not os.environ.get('QUANT_SIGNAL_WRITE_DATABASE_URL'):
        return 'unconfigured'
    try:
        with write_engine().connect() as connection:
            writable = connection.execute(text('''
                SELECT current_setting('transaction_read_only') = 'off' AND bool_and(
                    has_table_privilege(t, 'SELECT') AND has_table_privilege(t, 'INSERT')
                    AND (t = 'signal_trigger_logs' OR has_table_privilege(t, 'UPDATE'))
                    AND (t = 'system_configs' OR coalesce(
                        has_sequence_privilege(pg_get_serial_sequence(t, 'id'), 'USAGE'), false)))
                FROM unnest(ARRAY['signal_definitions', 'signal_pools', 'signal_trigger_logs', 'system_configs']) AS t
            ''')).scalar_one()
    except SQLAlchemyError:
        return 'unknown'
    return 'ready' if writable else 'read_only'


def _lock_catalog(connection):
    connection.execute(text("SELECT pg_advisory_xact_lock(hashtext('openmausbot.signal_catalog'))"))


def save_signal(values):
    metric, _ = _condition(values.trigger_condition)
    if values.market_type == 'US_EQUITY' and metric not in EQUITY_METRICS:
        _fail('EQUITY_SIGNAL_METRIC_UNAVAILABLE')
    name = values.signal_name.strip()
    if not name:
        _fail('SIGNAL_NAME_REQUIRED')
    params = {**values.model_dump(), 'signal_name': name, 'exchange': signal_exchange(values.exchange, values.market_type),
              'trigger_condition': json.dumps(values.trigger_condition, ensure_ascii=False, allow_nan=False)}
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        if values.id is None:
            statement = '''INSERT INTO signal_definitions (signal_name, description, trigger_condition, enabled, exchange)
                VALUES (:signal_name, :description, :trigger_condition, :enabled, :exchange) RETURNING id'''
        else:
            incompatible = connection.execute(text('''
                SELECT id FROM signal_pools WHERE NOT is_deleted AND exchange <> :exchange
                AND CAST(signal_ids AS jsonb) @> jsonb_build_array(CAST(:id AS integer))
                LIMIT 1
            '''), params).first()
            if incompatible:
                _fail('SIGNAL_POOL_VENUE_CONFLICT')
            statement = '''UPDATE signal_definitions SET signal_name = :signal_name, description = :description,
                trigger_condition = :trigger_condition, enabled = :enabled, exchange = :exchange, updated_at = now()
                WHERE id = :id AND NOT is_deleted AND (exchange LIKE 'equity:%') = (:market_type = 'US_EQUITY')
                RETURNING id'''
        result = connection.execute(text(statement), params).scalar_one_or_none()
        if result is None:
            return {'state': 'UNAVAILABLE', 'reason': 'SIGNAL_NOT_FOUND'}
    return {'state': 'SAVED', 'id': result}


def save_pool(values):
    name = values.pool_name.strip()
    symbols = list(dict.fromkeys(symbol.strip().upper() for symbol in values.symbols))
    if not name or any(not re.fullmatch(r'[A-Z0-9][A-Z0-9:._/-]{0,19}', symbol) for symbol in symbols):
        _fail('SIGNAL_POOL_INVALID')
    ids = list(dict.fromkeys(values.signal_ids))
    source_config = {}
    if values.logic == 'MOMENTUM' and (values.market_type != 'CRYPTO' or values.source_type != 'market_signals'):
        _fail('SIGNAL_POOL_INVALID')
    if values.market_type == 'US_EQUITY':
        if values.source_type != 'market_signals':
            _fail('EQUITY_SIGNAL_POOL_TYPE_UNAVAILABLE')
        if symbols and set(symbols) - equity_signal_baselines()[values.exchange].keys():
            _fail('EQUITY_SIGNAL_REQUIRES_BASELINE_SYMBOL')
    if values.source_type == 'wallet_tracking':
        if values.exchange != 'hyperliquid' or ids or symbols or values.source_config is None:
            _fail('WALLET_POOL_CONFIGURATION_INVALID')
        source_config = {'addresses': sorted({value.lower() for value in values.source_config.addresses}),
                         'event_types': sorted(set(values.source_config.event_types))}
    elif not ids or values.source_config is not None:
        _fail('MARKET_SIGNAL_POOL_MEMBER_REQUIRED')
    params = {**values.model_dump(), 'pool_name': name, 'ids': ids, 'signal_ids': json.dumps(ids),
              'exchange': 'hyperliquid' if values.source_type == 'wallet_tracking' else signal_exchange(values.exchange, values.market_type),
              'symbols': json.dumps(symbols), 'source_config': json.dumps(source_config)}
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        if ids:
            matched = connection.execute(text('''
                SELECT id FROM signal_definitions WHERE id = ANY(:ids) AND NOT is_deleted AND exchange = :exchange
            '''), params).scalars().all()
            if set(matched) != set(ids):
                _fail('SIGNAL_POOL_MEMBER_INVALID')
        if values.id is None:
            params["cooldown_seconds"] = DEFAULT_COOLDOWN_SECONDS if values.cooldown_seconds is None else values.cooldown_seconds
            statement = '''INSERT INTO signal_pools (pool_name, signal_ids, symbols, enabled, logic, exchange, source_type, source_config, cooldown_seconds)
                VALUES (:pool_name, :signal_ids, :symbols, :enabled, :logic, :exchange, :source_type, :source_config, :cooldown_seconds)
                RETURNING id'''
        else:
            statement = '''UPDATE signal_pools SET pool_name = :pool_name, signal_ids = :signal_ids, symbols = :symbols,
                enabled = :enabled, logic = :logic, exchange = :exchange, source_config = :source_config,
                cooldown_seconds = COALESCE(:cooldown_seconds, cooldown_seconds)
                WHERE id = :id AND NOT is_deleted AND COALESCE(source_type, 'market_signals') = :source_type
                    AND (exchange LIKE 'equity:%') = (:market_type = 'US_EQUITY') RETURNING id'''
        result = connection.execute(text(statement), params).scalar_one_or_none()
        if result is None:
            return {'state': 'UNAVAILABLE', 'reason': 'SIGNAL_POOL_NOT_FOUND'}
    return {'state': 'SAVED', 'id': result}


def delete_record(values):
    params = {'id': values.id, 'market_type': values.market_type}
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        if values.kind == 'signal':
            references = connection.execute(text('''
                SELECT id FROM signal_pools WHERE NOT is_deleted
                AND CAST(signal_ids AS jsonb) @> jsonb_build_array(CAST(:id AS integer)) LIMIT 1
            '''), params).first()
            table = 'signal_definitions'
        else:
            # Retired trader bindings do not own these pools. Trigger logs keep their frozen evidence.
            references = None
            table = 'signal_pools'
        if references:
            _fail('SIGNAL_RECORD_IN_USE')
        result = connection.execute(text(f'''
            UPDATE {table} SET is_deleted = true, deleted_at = now()
            WHERE id = :id AND NOT is_deleted AND (exchange LIKE 'equity:%') = (:market_type = 'US_EQUITY')
            RETURNING id
        '''), params).scalar_one_or_none()
    return {'state': 'DELETED', 'id': result} if result else {'state': 'UNAVAILABLE', 'reason': 'SIGNAL_RECORD_NOT_FOUND'}


def _bounds(start, end):
    if end <= start or end > time.time() or end - start > 30 * 86400:
        _fail('SIGNAL_HISTORY_RANGE_INVALID')


def _buckets(repository, table, symbol, period, start, end, fields):
    width = interval_minutes(period) * 60
    query = '''
        SELECT intDiv(toUnixTimestamp(ts), {width:UInt64}) * {width:UInt64} + {width:UInt64} AS boundary,
               ''' + fields + ' FROM ' + table + ''' FINAL
        WHERE symbol = {symbol:String}
          AND ts >= fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64})
        GROUP BY boundary HAVING boundary <= {end:Int64} ORDER BY boundary
    '''
    return repository.client.query(query, parameters={'width': width, 'symbol': symbol,
                                                     'start': start, 'end': end}).result_rows


def metric_series(metric, symbol, source, period, start, end, *, market_type='CRYPTO', baseline=None, provenance=None):
    provenance = {} if provenance is None else provenance
    _bounds(start, end)
    metric = METRIC_ALIASES.get(metric, metric)
    if market_type == 'US_EQUITY':
        if metric not in EQUITY_METRICS:
            _fail('EQUITY_SIGNAL_METRIC_UNAVAILABLE')
        baseline = baseline or equity_signal_baselines()[source].get(symbol)
        if baseline is None:
            _fail('EQUITY_SIGNAL_REQUIRES_BASELINE_SYMBOL')
        return equity_metric_series(metric, baseline['instrument_id'], period, start, end)
    if metric.startswith('factor:'):
        name = metric.removeprefix('factor:')
        return _factor_series(name, symbol, period, start, end, provenance)
    repository = MarketDataRepository(source)
    width = interval_minutes(period) * 60
    query_start = start // width * width - width
    if metric in ("oi_delta_percent", "funding_level"):
        points = derivative_points(repository, metric, symbol, width, start, end)
    elif metric in ("taker_skew", "cvd_pulse"):
        flows = repository.aggregate_flow_range(symbol, period, query_start - LOOKBACK * width, end)
        rows = [r for r in flows if r["actual_count"] == r["valid_count"] == width // 60]
        if metric == "cvd_pulse":
            points = relative_points(metric, rows, width)
        else:
            points = []
            for row in rows:
                total = row["buy_volume"] + row["sell_volume"]
                if total > 0:
                    buy = 100 * row["buy_volume"] / total
                    points.append((row["timestamp"] + width, dict(measure=buy - 50, unit="pp",
                                   buy_pct=buy, sources=row["sources"])))
    elif metric in FLOW_METRICS:
        rows = _buckets(repository, 'market_flow_1m', symbol, period, query_start, end,
                        'sum(taker_buy_notional), sum(taker_sell_notional), count(), groupUniqArray(source)')
        complete = [(at, buy, sell) for at, buy, sell, n, _ in rows if n == width // 60]
        provenance.update((at, "+".join(sorted(sources))) for at, _, _, _, sources in rows)
        points = _paired_series(metric, complete)
    elif metric in BOOK_METRICS:
        rows = _buckets(repository, 'market_orderbook_1m', symbol, period, query_start, end,
                        'argMax(bid_depth_avg, ts), argMax(ask_depth_avg, ts), argMax(source, ts), '
                        'max(toUnixTimestamp(last_observed_at))')
        complete = [(at, bid, ask) for at, bid, ask, _, last in rows if at - 60 <= last < at]
        provenance.update((at, venue) for at, _, _, venue, _ in rows)
        points = _paired_series(metric, complete)
    elif metric in ASSET_METRICS:
        field = 'funding_rate' if metric in ('funding', 'funding_rate') else 'open_interest'
        rows = _buckets(repository, 'market_asset_metrics', symbol, period, query_start, end,
                        f'argMax({field}, ts), argMaxIf(source, ts, isNotNull({field})), '
                        f'maxIf(toUnixTimestamp(ts), isNotNull({field}))')
        complete = [(at, value) for at, value, _, last in rows if at - 60 <= last < at]
        provenance.update((at, venue) for at, _, venue, _ in rows)
        points = [(at, value) for at, value in _asset_series(metric, complete, width)
                  if metric == "oi" or provenance[at] == provenance.get(at - width)]
    elif metric in PRICE_METRICS or metric in ("volume_breakout", "range_spike"):
        warmup = (200 if metric == 'macd' else LOOKBACK if metric in CRYPTO_METRICS else 1) * width
        bars = repository.aggregate_range(symbol, period, query_start - warmup, end)
        bars = [bar for bar in bars if bar.get('complete', True) and bar.get('closed', True)]
        provenance.update((b["timestamp"] + width, "+".join(sorted(b.get("sources") or [source]))) for b in bars)
        points = relative_points(metric, bars, width) if metric in CRYPTO_METRICS else _price_series(metric, bars, width)
    else:
        _fail('SIGNAL_METRIC_OR_PERIOD_INVALID')
    return [(at, value) for at, value in points
            if start <= at <= end and (isinstance(value, dict) or _finite(value))]


def equity_metric_series(metric, instrument, period, start, end):
    from services.canonical_market.equity_market import EquityRepository

    width = interval_minutes(period) * 60
    warmup = 50 if metric == 'macd' else 2
    beginning = start // width * width - warmup * width
    repository = EquityRepository()
    flow = metric in FLOW_METRICS
    read = repository.flows if flow else repository.bars
    samples = []
    for left in range(max(0, beginning), end, 10000 * 60):
        right = min(left + 10000 * 60, end)
        samples.extend(read(instrument, left, right, limit=10000))
    if flow:
        buckets = {}
        for row in samples:
            boundary = (row['timestamp'] // width + 1) * width
            buckets.setdefault(boundary, []).append(row)
        points = _paired_series(metric, [(at, sum(float(r['taker_buy_notional']) for r in rows),
                                          sum(float(r['taker_sell_notional']) for r in rows))
                                         for at, rows in sorted(buckets.items())
                                         if at <= end and len(rows) == width // 60])
    else:
        points = _price_series(metric, aggregate_minutes(samples, period, end), width)
    return [(at, value) for at, value in points
            if start <= at <= end and (isinstance(value, dict) or _finite(value))]


def _paired_series(metric, rows):
    if metric == 'taker_volume':
        return [(at, {'buy': buy, 'sell': sell, 'total': buy + sell,
                      'ratio': buy / sell if sell > 0 else None}) for at, buy, sell in rows
                if all(_finite(value) and value >= 0 for value in (buy, sell)) and _finite(buy + sell)]
    if metric == 'cvd':
        return [(at, buy - sell) for at, buy, sell in rows]
    if metric == 'taker_ratio':
        return [(at, math.log(buy / sell)) for at, buy, sell in rows if buy > 0 and sell > 0]
    if metric == 'depth_ratio':
        return [(at, bid / ask) for at, bid, ask in rows if ask > 0]
    return [(at, (bid - ask) / (bid + ask)) for at, bid, ask in rows if bid + ask > 0]


def _asset_series(metric, rows, width):
    points = [(at, value) for at, value in rows if value is not None]
    if metric == 'oi':
        return points
    if metric in ('funding', 'funding_rate'):
        return [(at, (current - previous) * 1_000_000) for (last, previous), (at, current) in zip(points, points[1:])
                if at - last == width]
    return [(at, (current - previous) / previous * 100) for (last, previous), (at, current) in zip(points, points[1:])
            if previous > 0 and at - last == width]


def _price_series(metric, bars, width):
    if metric == 'volatility':
        return [(bar['timestamp'] + width, (bar['high'] - bar['low']) / bar['low'] * 100)
                for bar in bars if bar['low'] > 0]
    if metric == 'price_change':
        return [(bar['timestamp'] + width, (bar['close'] - previous['close']) / previous['close'] * 100)
                for previous, bar in zip(bars, bars[1:]) if previous['close'] > 0
                and bar['timestamp'] - previous['timestamp'] == width]
    # A missing closed bar invalidates the EMA history. Ignore the initial 26+9 warmup.
    points = []
    left = 0
    for right in range(1, len(bars)+1):
        if right < len(bars) and bars[right]['timestamp']-bars[right-1]['timestamp'] == width:
            continue
        if right-left >= 34:
            points.extend(_macd_series(bars[left:right], width))
        left = right
    return points


def _macd_series(bars, width):
    raw = calculate_indicators(bars, ['MACD']).get('MACD') or {}
    lines = zip(raw.get('macd', []), raw.get('signal', []), raw.get('histogram', []))
    points = []
    previous_macd = None
    previous_histogram = None
    previous_at = None
    for index, (bar, (macd, signal, histogram)) in enumerate(zip(bars, lines)):
        if index < 33:
            continue
        at = bar['timestamp'] + width
        if not all(_finite(number) for number in (macd, signal, histogram)):
            continue
        events = []
        if previous_at is not None and at - previous_at == width:
            if previous_histogram <= 0 < histogram:
                events.extend(('golden_cross', 'histogram_positive'))
            if previous_histogram >= 0 > histogram:
                events.extend(('death_cross', 'histogram_negative'))
            if previous_macd <= 0 < macd:
                events.append('macd_above_zero')
            if previous_macd >= 0 > macd:
                events.append('macd_below_zero')
        points.append((at, {'events': events, 'macd': macd, 'signal': signal, 'histogram': histogram}))
        previous_macd, previous_histogram, previous_at = macd, histogram, at
    return points


def _factor_series(name, symbol, period, start, end, provenance):
    # Replay reads previously recorded values and honors their publication time.
    width = interval_minutes(period) * 60
    with read_engine().connect() as connection:
        rows = connection.execute(text('''
            SELECT DISTINCT ON (timestamp) timestamp + :width AS boundary, exchange,
                CASE WHEN value IS NOT NULL AND EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC') <= timestamp + :width
                     THEN value WHEN historical_value IS NOT NULL AND available_at <= timestamp + :width
                     THEN historical_value END AS observation
            FROM factor_values WHERE exchange IN ('binance','hyperliquid') AND symbol = :symbol AND period = :period
                AND factor_name = :name AND timestamp >= :start - :width AND timestamp <= :end - :width
                AND ((value IS NOT NULL AND EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC') <= timestamp + :width)
                     OR (historical_value IS NOT NULL AND available_at <= timestamp + :width))
            ORDER BY timestamp, created_at DESC, id DESC
        '''), {'width': width, 'symbol': symbol, 'period': period,
               'name': name, 'start': start, 'end': end}).all()
    provenance.update((at,venue) for at,venue,_ in rows)
    return [(at, float(value)) for at, _, value in rows if value is not None and math.isfinite(float(value))]


def analyze(metric, symbol, source, period, start, end, market_type='CRYPTO'):
    metric=METRIC_ALIASES.get(metric,metric)
    points=metric_series(metric,symbol.upper(),source,period,start,end,market_type=market_type)
    values=[value['total'] if metric=='taker_volume' else value['histogram'] if metric=='macd' else measure(value) for _,value in points]
    if not values:
        return {'state':'NO_DATA','sample_count':0}
    def distribution(numbers):
        if not numbers:
            return None
        quantiles=statistics.quantiles(numbers,n=100,method='inclusive') if len(numbers)>1 else [numbers[0]]*99
        return {'min':min(numbers),'max':max(numbers),'mean':statistics.mean(numbers),
                'median':statistics.median(numbers),'std':statistics.pstdev(numbers),
                'p5':quantiles[4],'p50':quantiles[49],'p75':quantiles[74],'p90':quantiles[89],
                'p95':quantiles[94],'p99':quantiles[98]}
    result={'state':'AVAILABLE','sample_count':len(values),'statistics':distribution(values)}
    if metric=='taker_volume':
        result['ratio_statistics']=distribution([v['ratio'] for _,v in points if _finite(v['ratio'])])
        result['statistics_basis']='total_quote_notional'
    elif metric=='macd':
        result['event_counts']={name:sum(name in value['events'] for _,value in points) for name in sorted(MACD_EVENTS)}
        result['statistics_basis']='histogram'
    return result


def _met(condition, metric, value):
    if metric == 'macd':
        return bool(set(condition['event_types']).intersection(value['events']))
    if metric == 'taker_volume':
        ratio = value['ratio']
        if ratio is None or value['total'] < condition.get('volume_threshold', 0):
            return False
        direction, threshold = condition.get('direction', 'any'), condition.get('ratio_threshold', 1.5)
        return (direction in ('buy', 'any') and ratio >= threshold
                or direction in ('sell', 'any') and ratio <= 1 / threshold)
    if metric == "volume_breakout" and value["volume_ratio"] < condition.get("volume_ratio", 1.5):
        return False
    if metric == "range_spike" and value["range_pct"] < condition.get("min_range_pct", 0.25):
        return False
    return COMPARISONS[condition['operator']](measure(value), condition['threshold'])


def freeze_pool(hit, rules, known, previous):
    """只随触发日志保留判定所需原件，日常轮询状态不复制规则和读数。"""
    version = digest(["pool/1", hit["logic"], hit["cooldown_seconds"], rules])
    before = {key: previous[key] for key in (
        "last_trigger_at", "last_wake_at", "wake_level", "merged", "is_active", "valid_until"
    ) if key in previous}
    samples = [dict(signal_id=row["evidence"]["signal_id"], observed_at=row["observed_at"],
                    source=row["evidence"]["source"], value=row["evidence"]["value"]) for row in known]
    return dict(hit, rule_version=version, evaluation=dict(rules=rules, samples=samples, before=before))


def verify_pool_hit(hit):
    """按触发时成员、原始观测和冷却前态复算。旧记录缺件时不借用今天的规则。"""
    original = hit.get("evaluation")
    if not original:
        return None
    try:
        rules = original["rules"]
        seconds, logic = hit["cooldown_seconds"], hit["logic"]
        if digest(["pool/1", logic, seconds, rules]) != hit["rule_version"]:
            return False
        known = []
        for item in original["samples"]:
            identifier, at, value = item["signal_id"], item["observed_at"], item["value"]
            rule = rules[str(identifier)]
            metric, period = _condition(rule)
            detail = evidence(rule, metric, period, at, value, item["source"])
            detail["signal_id"] = identifier
            known.append(dict(observed_at=at, valid_until=at + interval_minutes(period) * 60,
                              is_active=_met(rule, metric, value), evidence=detail))
        result = combine(logic, known, len(rules))
        if not result or not advance_pool(original["before"], result, seconds):
            return False
        replayed = result["evidence"]
        keys = ("wake", "level", "reason", "last_wake_at", "merged", "source")

        def matches(event):
            return [(s["signal_id"], s["observed_at"], s["value"]) for s in event["signals_triggered"]]

        return all(replayed[k] == hit[k] for k in keys) and matches(replayed) == matches(hit)
    except (KeyError, TypeError, ValueError, IndexError):
        return None


def _replay_config(values):
    if sum(x is not None for x in (values.signal_id, values.pool_id, values.trigger_condition)) != 1:
        _fail('SIGNAL_REPLAY_TARGET_REQUIRED')
    if values.trigger_condition is not None:
        return 'OR', [(None, values.trigger_condition)], DEFAULT_COOLDOWN_SECONDS
    venue = signal_exchange(values.source, values.market_type)
    with read_engine().connect() as connection:
        if values.pool_id is not None:
            pool = connection.execute(text('''
                SELECT signal_ids, logic, cooldown_seconds FROM signal_pools
                WHERE id = :id AND NOT is_deleted AND source_type = 'market_signals' AND exchange = :source
            '''), {'id': values.pool_id, 'source': venue}).one_or_none()
            if pool is None:
                _fail('MARKET_SIGNAL_POOL_NOT_FOUND')
            ids, logic = json.loads(pool.signal_ids), pool.logic or 'OR'
        else:
            ids, logic = [values.signal_id], 'OR'
        records = connection.execute(text('''
            SELECT id, signal_name, trigger_condition, COALESCE(enabled, true) AS enabled FROM signal_definitions
            WHERE id = ANY(:ids) AND NOT is_deleted AND exchange = :source
        '''), {'ids': ids, 'source': venue}).all()
    if not records or {row.id for row in records} != set(ids):
        _fail('SIGNAL_REPLAY_DEFINITION_MISSING')
    selected = [(row.id, dict(json.loads(row.trigger_condition), _name=row.signal_name)) for row in records if values.pool_id is None or row.enabled]
    if not selected:
        _fail('SIGNAL_REPLAY_NO_ENABLED_MEMBERS')
    return logic, selected, pool.cooldown_seconds if values.pool_id is not None else DEFAULT_COOLDOWN_SECONDS


def replay(values):
    _bounds(values.start, values.end)
    logic, definitions, cooldown = _replay_config(values)
    return replay_definitions(values, logic, definitions, limit=250, cooldown_seconds=cooldown)


def replay_definitions(values, logic, definitions, *, limit=None, cooldown_seconds=DEFAULT_COOLDOWN_SECONDS):
    """Read only. Use exactly the same observations, combination and cooldown as the worker."""
    timeline, coverage = {}, []
    market = getattr(values, "market_type", "CRYPTO")
    for signal_id, condition in definitions:
        metric, period = _condition(condition)
        width = interval_minutes(period) * 60
        start = max(1, values.start - max(width, cooldown_seconds), values.end - 30 * 86400)
        provenance = {}
        rows = metric_series(metric, values.symbol.upper(), values.source, period, start, values.end,
                             market_type=market, provenance=provenance)
        valid = sum(at > values.start for at, _ in rows)
        expected = values.end // width - values.start // width
        coverage.append(dict(signal_id=signal_id, metric=metric, period=period, samples=valid,
                             missing=max(0, expected-valid)))
        for at, value in rows:
            detail = evidence(condition, metric, period, at, value, provenance.get(at, values.source))
            detail.update(signal_id=signal_id, signal_name=condition.get("_name"))
            timeline.setdefault(at, {})[signal_id] = dict(observed_at=at, valid_until=at + width,
                is_active=_met(condition, metric, value), evidence=detail)

    states, previous, triggers = {}, {}, []
    samples = raw = merged = 0
    for boundary, changed in sorted(timeline.items()):
        states.update(changed)
        known = [state for state in states.values() if state["valid_until"] > boundary]
        current = combine(logic, known, len(definitions))
        if not current:
            continue
        hit = advance_pool(previous, current, cooldown_seconds)
        previous = current
        if boundary <= values.start:
            continue
        samples += 1
        if not hit:
            continue
        raw += 1
        item = current["evidence"]
        if not item["wake"]:
            merged += 1
            continue
        triggers.append(dict(time=current["observed_at"], matches=item["signals_triggered"],
                             level=item["level"], reason=item["reason"]))
    return dict(state="AVAILABLE" if samples else "NO_DATA", logic=logic, samples=samples,
                raw=raw, merged=merged, total=len(triggers), items=triggers[:limit], coverage=coverage,
                cooldown_seconds=cooldown_seconds)
