"""Evaluate expressions on the latest uninterrupted, closed candle segment."""
import math
import time

from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_expression_engine import factor_expression_engine, parse_expression
from services.factor_materialization import historical_expression_series


def expression_quality(expression, bars, values):
    """Sample actual indicator values at historical cutoffs and different warmups.

    A match is evidence only for the sampled endpoints, not a proof for all code.
    The reference is the existing historical materialization, including its
    point-in-time treatment of whole-series operators.
    """
    def finite(value):
        if value is None:
            return None
        number = float(value)
        return number if math.isfinite(number) else None

    def compare(start, end):
        expected = finite(values.iloc[end-1] if hasattr(values, 'iloc') else values[end-1])
        result, error = factor_expression_engine.execute(expression, bars[start:end])
        actual = finite(result.iloc[-1]) if result is not None and len(result) == end-start else None
        difference = abs(expected-actual) if expected is not None and actual is not None else None
        return {'timestamp': bars[end-1]['timestamp'], 'bars': end-start,
                'reference': expected, 'recomputed': actual, 'absolute_difference': difference,
                'status': 'UNAVAILABLE' if difference is None else
                    'MATCHED' if math.isclose(expected,actual,rel_tol=1e-8,abs_tol=1e-10) else 'DIFFERENT',
                **({'reason':error or 'NONFINITE_OR_UNALIGNED_VALUE'} if difference is None else {})}

    n = len(bars)
    endpoints = sorted({end for end in (n-39,n-20,n-1) if 10 <= end < n})
    prefix = [compare(0,end) for end in endpoints]
    warmup = [compare(n-length,n) for length in (64,256) if length < n]
    return {'schema_version':'factor_quality_v1','scope':'SAMPLED_EXPRESSION_VALUES_ONLY',
            'reference_bars':n,'relative_tolerance':1e-8,'absolute_tolerance':1e-10,
            'prefix_checks':prefix,'warmup_checks':warmup,
            'limitations':['Only sampled indicator values, not arbitrary strategy signals or Python experiments.',
                           'Warmup differences may be expected for history-dependent indicators.']}


def preview(source, symbol, period, expression):
    try:
        _, dependencies = parse_expression(expression)
    except (SyntaxError, ValueError, OverflowError) as error:
        return {'success': False, 'error': str(error)}

    width = interval_minutes(period) * 60
    repository = MarketDataRepository(source=source)
    latest = repository.latest_closed_end(symbol, int(time.time()))
    cutoff = latest // width * width if latest is not None else None
    if not cutoff:
        return {'success': False, 'error': 'No closed market observations for this selection'}

    bars = repository.aggregate_range(symbol, period, 0, cutoff)
    start = len(bars) - 1
    while start > 0 and bars[start]['timestamp'] - bars[start-1]['timestamp'] == width:
        start -= 1
    bars = bars[max(0, start):]
    values, failure = historical_expression_series(expression,bars,start_at=bars[max(0,len(bars)-40)]["timestamp"]) if bars else (None,"No closed bars")
    if failure or values is None:
        return {'success': False, 'error': failure or 'No expression result'}
    if len(values) != len(bars):
        return {'success': False, 'error': 'Expression results must align with the input bars'}

    items = []
    for bar, value in zip(bars[-40:], values[-40:]):
        number = float(value) if value is not None else float("nan")
        items.append({'timestamp': bar['timestamp'], 'value': number if math.isfinite(number) else None})
    return {'success': True, 'source': source, 'symbol': symbol, 'period': period, 'cutoff': cutoff,
            'dependencies': dependencies, 'bars': len(bars), 'items': items,
            'quality': expression_quality(expression,bars,values)}
