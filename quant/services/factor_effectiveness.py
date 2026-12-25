"""Compute OpenMausBot Quant sliding rank IC and trailing ICIR from closed market data."""
import time
from datetime import datetime, timezone

import numpy as np
from sqlalchemy import text

from database.connection import factor_write_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_expression_engine import factor_expression_engine,parse_expression
from services.factor_market_evidence import HistoricalMarketEvidenceService
from services.factor_materialization import _indicator_keys, _segments, _series, historical_expression_error,_FULL_SERIES_FUNCTIONS
from services.factor_reads import active_custom_factors, lock_factor_catalog
from services.factor_registry import FACTOR_BY_NAME, FACTOR_REGISTRY
from services.factor_series import warmup_bars
from services.technical_indicators import calculate_indicators


def _rank_ic(values, closes, offset):
    reference = closes[:-offset]
    valid = np.isfinite(values[:-offset]) & np.isfinite(reference) & np.isfinite(closes[offset:]) & (reference != 0)
    fv = values[:-offset][valid]
    returns = (closes[offset:][valid] - reference[valid]) / reference[valid]
    if len(fv) < 10:
        return None
    # Match the existing stored series' rank and rounding method.
    a = np.argsort(np.argsort(fv)).astype(float)
    b = np.argsort(np.argsort(returns)).astype(float)
    a -= a.mean()
    b -= b.mean()
    denominator = np.sqrt((a ** 2).sum() * (b ** 2).sum())
    ic = float((a * b).sum() / denominator) if denominator > 1e-10 else 0.0
    return {'ic_mean': round(ic, 6), 'win_rate': round(float((np.sign(fv) == np.sign(returns)).mean()), 4),
            'sample_count': len(fv)}


def _decay(results, forwards):
    points = [(hours, abs(results[label]['ic_mean'])) for label, hours in forwards.items()
              if label in results and abs(results[label]['ic_mean']) > 1e-8]
    if len(points) < 3:
        return None
    if points[-1][1] >= points[0][1]:
        return -1
    hours, strengths = np.array(points, dtype=float).T
    centered = hours - hours.mean()
    logs = np.log(strengths)
    slope = float((centered * (logs - logs.mean())).sum() / (centered ** 2).sum())
    if slope >= 0:
        return -1
    half_life = int(round(np.log(2) / -slope))
    return half_life if 1 <= half_life <= 720 else -1


def _windows(values, bars, period, width, *, latest_only=False):
    lookback = (180 if period == '1d' else 30) * 86400 // width
    forwards = ({'1d': 24, '3d': 72, '7d': 168} if period == '1d'
                else {'1h': 1, '4h': 4, '12h': 12, '24h': 24})
    forwards = {label: hours for label, hours in forwards.items() if hours * 3600 % width == 0}
    closes = np.asarray([bar['close'] for bar in bars], dtype=float)
    short_history = len(bars) < lookback
    ends = [len(bars)] if short_history else range(lookback, len(bars) + 1, 86400 // width)
    ic_history = {label: [] for label in forwards}
    rows = []
    for end in (ends[-1:] if latest_only else ends):
        start = max(0, end - lookback)
        day = datetime.fromtimestamp(bars[end - 1]['timestamp'], tz=timezone.utc).date()
        results = {}
        for label, hours in forwards.items():
            result = _rank_ic(values[start:end], closes[start:end], hours * 3600 // width)
            if result is not None:
                results[label] = result
        decay = None if short_history else _decay(results, forwards)
        for label, result in results.items():
            trailing = ic_history[label]
            trailing.append(result['ic_mean'])
            if latest_only:
                # Keep the original window alignment and count valid ICs, not calendar days.
                step = 86400 // width
                for prev in range(end - step, lookback - 1, -step):
                    if len(trailing) == 30:
                        break
                    past = _rank_ic(values[prev-lookback:prev], closes[prev-lookback:prev],
                                    forwards[label] * 3600 // width)
                    if past is not None:
                        trailing.append(past['ic_mean'])
                trailing.reverse()
            del trailing[:-30]
            deviation = float(np.std(trailing)) if len(trailing) >= 3 else 0.0
            icir = float(np.mean(trailing)) / deviation if deviation > 1e-8 else 0.0
            # The legacy column name is lookback_days. Existing writers store bar counts.
            rows.append({**result, 'forward_period': label, 'calc_date': day, 'lookback_days': end - start,
                         'ic_std': round(deviation, 6), 'icir': round(icir, 4), 'decay_half_life': decay})
    return rows


def _values(definition, evidence, symbol, period, bars, width, indicators, connection=None, frame=None):
    kind = definition['compute_type']
    if kind == 'expression':
        error = historical_expression_error(definition['expression'])
        if error:
            return None, error
        _, dependencies=parse_expression(definition['expression'])
        if _FULL_SERIES_FUNCTIONS.intersection(dependencies):
            rows=connection.execute(text("""
                SELECT timestamp,historical_value,value,available_at,created_at
                FROM factor_values WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period
                  AND factor_name=:name AND timestamp>=:start AND timestamp<=:end ORDER BY timestamp,created_at,id
            """),{'exchange':evidence.repository.source,'symbol':symbol,'period':period,'name':definition['name'],
                  'start':bars[0]['timestamp'],'end':bars[-1]['timestamp']}).mappings().all()
            known={}
            for row in rows:
                closed=row['timestamp']+width
                if row['historical_value'] is not None and row['available_at']==closed:
                    known[row['timestamp']]=row['historical_value']
                elif row['value'] is not None and row['created_at'] is not None:
                    recorded=int(row['created_at'].replace(tzinfo=row['created_at'].tzinfo or timezone.utc).timestamp())
                    if recorded<=closed:
                        known[row['timestamp']]=row['value']
            if not known:
                return None,'CAUSAL_EXPRESSION_HISTORY_REQUIRED'
            return np.asarray([known.get(bar['timestamp']) for bar in bars],dtype=float),None
        series, failure = factor_expression_engine.execute(definition['expression'], frame if frame is not None else bars)
        if series is None:
            return None, failure
        if len(series) != len(bars):
            return None, 'EXPRESSION_SERIES_UNALIGNED'
        return np.asarray(series, dtype=float), None
    if kind == 'microstructure':
        points, _ = evidence.series(definition['name'], symbol, period, bars)
        by_close = dict(points)
        return np.asarray([by_close.get(bar['timestamp'] + width) for bar in bars], dtype=float), None
    values = _series(definition, indicators, bars)
    if not values:
        return None, 'FACTOR_SERIES_UNAVAILABLE'
    series = np.asarray(values, dtype=float)
    series[:warmup_bars(definition) - 1] = np.nan
    return series, None


_INSERT = '''
    INSERT INTO factor_effectiveness
        (exchange, factor_name, factor_category, symbol, period, forward_period, calc_date, lookback_days,
         ic_mean, ic_std, icir, win_rate, decay_half_life, sample_count)
    VALUES
        (:exchange, :factor_name, :factor_category, :symbol, :period, :forward_period, :calc_date, :lookback_days,
         :ic_mean, :ic_std, :icir, :win_rate, :decay_half_life, :sample_count)
    ON CONFLICT (exchange, factor_name, symbol, period, forward_period, calc_date)
'''
_UPDATE = '''
    DO UPDATE SET lookback_days = EXCLUDED.lookback_days, factor_category = EXCLUDED.factor_category,
        ic_mean = EXCLUDED.ic_mean, ic_std = EXCLUDED.ic_std, icir = EXCLUDED.icir, win_rate = EXCLUDED.win_rate,
        decay_half_life = EXCLUDED.decay_half_life, sample_count = EXCLUDED.sample_count,
        created_at = timezone('UTC',now())
'''


def refresh_effectiveness(repository, symbol, period, cutoff, *, force, name=None, latest_only=False):
    with factor_write_engine().begin() as connection:
        lock_factor_catalog(connection)
        definitions = dict(FACTOR_BY_NAME)
        for row in active_custom_factors(connection):
            if len(row.name) <= 80:
                definitions.setdefault(row.name, {**row, 'compute_type': 'expression'})
        if name is not None:
            definition = definitions.get(name)
            if definition is None:
                return {'state': 'UNAVAILABLE', 'reason': 'FACTOR_DEFINITION_NOT_FOUND', 'computed': 0, 'changed': 0}
            selected = [definition]
        else:
            selected = list(definitions.values())
        rows, detail = _effectiveness_records(repository, symbol, period, cutoff, selected, connection,
                                              latest_only=latest_only)
        if latest_only:
            # Preserve the complete ICIR calculation but never backfill old days from the scheduler.
            day = datetime.fromtimestamp(cutoff - 1, timezone.utc).date()
            rows = [row for row in rows if row['calc_date'] == day]
        if not rows:
            return {'state': 'UNAVAILABLE', **detail, 'computed': 0, 'changed': 0}
        changed = connection.execute(text(_INSERT + (_UPDATE if force else ' DO NOTHING')), rows).rowcount
    return {'state': 'RECORDED', 'computed': len(rows), 'changed': changed}


def _effectiveness_records(repository, symbol, period, cutoff, definitions, connection, *, latest_only=False):
    width = interval_minutes(period) * 60
    segments = _segments(repository.aggregate_range(symbol, period, 0, cutoff), width)
    bars = segments[-1] if segments else []
    minimum = 187 if period == '1d' else 50
    if len(bars) < minimum:
        return [], {'reason': 'INSUFFICIENT_CONSECUTIVE_CLOSED_BARS', 'available_bars': len(bars),
                    'required_bars': minimum}
    frame = factor_expression_engine.prepare_frame(bars) if any(d['compute_type']=='expression' for d in definitions) else None
    indicator_keys = _indicator_keys(definitions)
    indicators = calculate_indicators(bars, indicator_keys) if indicator_keys else {}
    evidence = HistoricalMarketEvidenceService(repository)
    rows = []
    detail = {'reason': 'INSUFFICIENT_FORWARD_SAMPLES'}
    for definition in definitions:
        values, error = _values(definition, evidence, symbol, period, bars, width, indicators, connection, frame)
        if values is None:
            if len(definitions) == 1:
                detail = {'reason': 'FACTOR_SERIES_UNAVAILABLE', 'detail': error}
            continue
        keys = {'exchange': repository.source, 'symbol': symbol, 'period': period,
                'factor_name': definition['name'], 'factor_category': definition['category']}
        rows.extend({**keys, **record} for record in _windows(values, bars, period, width, latest_only=latest_only))
    return rows, detail


def recompute_effectiveness(source, symbol, period, name, *, force):
    return refresh_effectiveness(MarketDataRepository(source=source), symbol, period, int(time.time()), force=force, name=name)
