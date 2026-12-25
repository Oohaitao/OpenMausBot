"""Current public trade and orderbook observations, scoped to a single venue."""
import math
import time

from services.canonical_market.book_features import realtime_features
from services.canonical_market.realtime_cache import read_cache


def orderbook_samples(symbol, source):
    book_key = f'market:book:mainnet:{symbol}' if source == 'hyperliquid' else f'market:book:binance:mainnet:{symbol}'
    book = read_cache(book_key)
    if (book.get('source'), book.get('environment'), book.get('symbol')) != (source, 'mainnet', symbol):
        return []
    samples = book.get('samples')
    return samples if isinstance(samples, list) else []


def live_market(symbol, source):
    now = time.time()
    scope = {'source': source, 'environment': 'mainnet', 'symbol': symbol}
    trade = read_cache(f'market:trade:{source}:mainnet:{symbol}')
    at, price = trade.get('timestamp_ms'), trade.get('price')
    if (not all(trade.get(key) == value for key, value in scope.items())
            or not isinstance(at, int) or not 0 <= now * 1000 - at <= 30_000
            or not isinstance(price, (int, float)) or not math.isfinite(price) or price <= 0):
        trade = None
    else:
        trade = {'price': price, 'observed_at': at / 1000}
    features = realtime_features(orderbook_samples(symbol, source), now)
    if features.get('sample_age_ms') is None:
        features = None
    return {**scope, 'as_of': int(now), 'trade': trade, 'orderbook': features}
