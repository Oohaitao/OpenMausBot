"""Preserve OpenMausBot Quant 15-second trade facts and per-venue large-order thresholds."""
import time
from collections import defaultdict
from decimal import Decimal

from sqlalchemy import text

from database.connection import collection_write_engine
from .realtime_cache import write_cache


WINDOW = 15_000
MAX_TRADE_AGE = 60_000
DEFAULT_THRESHOLDS = {'BTC': 50_000., 'ETH': 20_000., 'SOL': 10_000., 'BNB': 10_000., 'XRP': 7_500.}
WRITE_BUCKET = text('''
    INSERT INTO market_trades_aggregated (
        exchange, symbol, timestamp, taker_buy_volume, taker_sell_volume, taker_buy_count, taker_sell_count,
        taker_buy_notional, taker_sell_notional, vwap, high_price, low_price,
        large_buy_notional, large_sell_notional, large_buy_count, large_sell_count
    ) VALUES (
        :exchange, :symbol, :timestamp, :taker_buy_volume, :taker_sell_volume, :taker_buy_count, :taker_sell_count,
        :taker_buy_notional, :taker_sell_notional, :vwap, :high_price, :low_price,
        :large_buy_notional, :large_sell_notional, :large_buy_count, :large_sell_count
    )
    ON CONFLICT (exchange, symbol, timestamp) DO NOTHING
''')


class TradeFlowWriter:
    def __init__(self, source, symbols):
        self.source = source
        self.eligible = {}
        self.buckets = {}
        self.seen = {}
        self.latest = {}
        self.sealed_through = 0
        self.thresholds = {}
        with collection_write_engine().connect() as connection:
            rows = connection.execute(text('''
                SELECT symbol, taker_buy_notional, taker_buy_count, taker_sell_notional, taker_sell_count
                FROM market_trades_aggregated
                WHERE exchange = :source AND symbol = ANY(:symbols) AND timestamp >= :cutoff
            '''), {'source': source, 'symbols': sorted(set(symbols)), 'cutoff': int((time.time() - 86400) * 1000)})
            samples = defaultdict(list)
            for symbol, buy, buys, sell, sells in rows:
                if buys and buy:
                    samples[symbol].append(float(buy) / buys)
                if sells and sell:
                    samples[symbol].append(float(sell) / sells)
        for symbol, values in samples.items():
            self.thresholds[symbol] = sorted(values)[int((len(values) - 1) * .9)]

    def subscribed(self, symbol, now):
        self.eligible.setdefault(symbol, (int(now * 1000) // WINDOW + 1) * WINDOW)

    def trade(self, symbol, identity, side, price, size, timestamp, now):
        closed_at = (timestamp // WINDOW + 1) * WINDOW
        now_ms = int(now * 1000)
        started_at = closed_at - WINDOW
        if (symbol not in self.eligible or started_at < self.eligible[symbol] or closed_at <= self.sealed_through
                or not now_ms - MAX_TRADE_AGE <= timestamp <= now_ms + 1000):
            return
        key = (symbol, identity)
        if key in self.seen:
            return
        price, size = Decimal(price), Decimal(size)
        if not (price.is_finite() and size.is_finite() and price > 0 and size > 0):
            raise ValueError('MARKET_TRADE_INVALID')
        if symbol not in self.latest or timestamp >= self.latest[symbol]['timestamp_ms']:
            self.latest[symbol] = {'timestamp_ms': timestamp, 'price': float(price)}
        self.seen[key] = timestamp
        notional = price * size
        default = DEFAULT_THRESHOLDS.get(symbol, 10_000.)
        threshold = self.thresholds.get(symbol, default)
        step = max(25., threshold * .001)
        self.thresholds[symbol] = max(default * .25, threshold + step * (.9 if float(notional) > threshold else -.1))
        bucket_key = (symbol, closed_at)
        if bucket_key not in self.buckets:
            self.buckets[bucket_key] = {
                'exchange': self.source, 'symbol': symbol, 'timestamp': closed_at,
                'high_price': price, 'low_price': price,
                **{f'taker_{direction}_{unit}': 0 for direction in ('buy', 'sell') for unit in ('volume', 'notional', 'count')},
                **{f'large_{direction}_{unit}': 0 for direction in ('buy', 'sell') for unit in ('notional', 'count')},
            }
        bucket = self.buckets[bucket_key]
        bucket[f'taker_{side}_volume'] += size
        bucket[f'taker_{side}_notional'] += notional
        bucket[f'taker_{side}_count'] += 1
        if float(notional) >= threshold:
            bucket[f'large_{side}_notional'] += notional
            bucket[f'large_{side}_count'] += 1
        bucket['high_price'] = max(bucket['high_price'], price)
        bucket['low_price'] = min(bucket['low_price'], price)

    def disconnected(self, now):
        self.eligible.clear()
        self.latest.clear()
        cutoff = (int(now * 1000) - 2000) // WINDOW * WINDOW
        self.buckets = {key: value for key, value in self.buckets.items() if key[1] <= cutoff}

    def flush(self, now):
        now_ms = int(now * 1000)
        cutoff = (now_ms - 2000) // WINDOW * WINDOW
        closed = [key for key in self.buckets if key[1] <= cutoff]
        if closed:
            records = [self.buckets[key] for key in closed]
            for row in records:
                row['vwap'] = (row['taker_buy_notional'] + row['taker_sell_notional']) / (
                    row['taker_buy_volume'] + row['taker_sell_volume'])
            with collection_write_engine().begin() as connection:
                connection.execute(WRITE_BUCKET, records)
            for key in closed:
                del self.buckets[key]
        self.sealed_through = max(self.sealed_through, cutoff)
        self.seen = {key: value for key, value in self.seen.items() if value >= now_ms - MAX_TRADE_AGE}

    def publish_latest(self, now):
        for symbol, trade in self.latest.items():
            if 0 <= now * 1000 - trade['timestamp_ms'] <= 30_000:
                write_cache(f'market:trade:{self.source}:mainnet:{symbol}',
                            {'source': self.source, 'environment': 'mainnet', 'symbol': symbol, **trade}, 30)
