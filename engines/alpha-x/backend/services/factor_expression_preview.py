"""Evaluate expressions on the latest uninterrupted, closed candle segment."""
import math
import time

from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_expression_engine import factor_expression_engine, parse_expression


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

    bars = repository.aggregate_range(symbol, period, max(0, cutoff - 2000 * width), cutoff)
    start = len(bars) - 1
    while start > 0 and bars[start]['timestamp'] - bars[start-1]['timestamp'] == width:
        start -= 1
    bars = bars[max(0, start):]
    values, failure = factor_expression_engine.execute(expression, bars)
    if failure or values is None:
        return {'success': False, 'error': failure or 'No expression result'}
    if len(values) != len(bars):
        return {'success': False, 'error': 'Expression results must align with the input bars'}

    items = []
    for bar, value in zip(bars[-40:], values.iloc[-40:]):
        number = float(value)
        items.append({'timestamp': bar['timestamp'], 'value': number if math.isfinite(number) else None})
    return {'success': True, 'source': source, 'symbol': symbol, 'period': period, 'cutoff': cutoff,
            'dependencies': dependencies, 'bars': len(bars), 'items': items}
