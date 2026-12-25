"""Deterministic factor projection used by OpenMausBot Quant market context."""
import math
from datetime import datetime, timezone


REQUIRED_INDICATORS = ('EMA20', 'EMA50', 'RSI14', 'MACD', 'BOLL', 'ATR14')


def finite(value, positive=False, nonnegative=False):
    if value is None or isinstance(value, bool):
        return False
    try:
        number = float(value)
        return math.isfinite(number) and (not positive or number > 0) and (not nonnegative or number >= 0)
    except (TypeError, ValueError, OverflowError):
        return False


def observed_seconds(value):
    try:
        if isinstance(value, str):
            value = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if isinstance(value, datetime):
            value = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value
            return value.timestamp()
        return float(value) if finite(value) else None
    except (ValueError, TypeError, OverflowError):
        return None


def valid_bar(bar):
    names = ('open', 'high', 'low', 'close')
    if not all(finite(bar.get(name), positive=True) for name in names) or not finite(bar.get('volume'), nonnegative=True):
        return False
    o, h, l, c = (float(bar[name]) for name in names)
    return l <= min(o, c) <= max(o, c) <= h


def latest_indicator(value):
    if isinstance(value, (list, tuple)):
        return value[-1] if value else None
    if isinstance(value, dict):
        return {key: latest_indicator(series) for key, series in value.items()}
    return value


def valid_indicators(values):
    if not isinstance(values, dict):
        return False
    for name in REQUIRED_INDICATORS:
        value = latest_indicator(values.get(name))
        if name in ('MACD', 'BOLL'):
            required = ('macd', 'signal', 'histogram') if name == 'MACD' else ('upper', 'middle', 'lower')
            if not isinstance(value, dict) or not all(finite(value.get(key)) for key in required):
                return False
            if name == 'BOLL' and not float(value['lower']) <= float(value['middle']) <= float(value['upper']):
                return False
        elif not finite(value, positive=name in ('EMA20', 'EMA50'), nonnegative=name == 'ATR14'):
            return False
        elif name == 'RSI14' and not 0 <= float(value) <= 100:
            return False
    return True


def snapshot_factors(bars, indicators):
    """Deterministic inputs from the exact snapshot bars; no database reads."""
    if not bars or not valid_indicators(indicators):
        return {}
    latest = bars[-1]
    values = {name: latest_indicator(indicators.get(name)) for name in REQUIRED_INDICATORS}
    close = float(latest['close'])
    atr = float(values['ATR14'])
    volumes = [float(bar['volume']) for bar in bars[-20:]]
    mean_volume = sum(volumes) / len(volumes)
    return {'ema20_deviation': (close-float(values['EMA20']))/close,
            'ema50_deviation': (close-float(values['EMA50']))/close,
            'rsi14': float(values['RSI14']), 'atr14': atr,
            'macd_histogram': float(values['MACD']['histogram']),
            'price_atr': (close-float(latest['open']))/atr if atr > 0 else None,
            'price_range_atr': (float(latest['high'])-float(latest['low']))/atr if atr > 0 else None,
            'volume_ratio_20': float(latest['volume'])/mean_volume if mean_volume > 0 else None,
            'return_10': (close-float(bars[-11]['close']))/float(bars[-11]['close']) if len(bars)>10 else None}
