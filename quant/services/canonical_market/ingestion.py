"""Reuse Hyperliquid's REST adapter, always requesting closed mainnet 1m."""
import time
from datetime import datetime, timezone

from .book_features import book_sample
from .public_exchange import BinancePublic, HyperliquidPublic
from .realtime_cache import read_cache, write_cache
from .repository import MarketDataRepository, utc_seconds


class CanonicalMarketIngestion:
    def __init__(self, client=None, repository=None):
        self.client = client
        self.repository = repository or MarketDataRepository(source='hyperliquid')

    def backfill(self, symbol, start_ts, end_ts=None, on_progress=None):
        if self.client is None:
            self.client = HyperliquidPublic()
        if self.client.environment != "mainnet":
            raise ValueError("Canonical ingestion requires mainnet")
        end = min(int(end_ts or time.time()), int(time.time()) // 60 * 60)
        start = (int(start_ts) + 59) // 60 * 60
        beginning = start
        count = 0
        # Hyperliquid retains only a bounded recent candle window. Missing ranges
        # remain visible; empty responses are never synthesized as zero candles.
        while start < end:
            until = min(start + 4000 * 60, end)
            rows = self.client.fetch_klines(symbol, start * 1000, until * 1000 - 1)
            # Exchange range endpoints may be inclusive; only persist the requested missing interval.
            rows = [row for row in rows if start <= utc_seconds(row.get('timestamp', row.get('ts', 0)))
                    and utc_seconds(row.get('timestamp', row.get('ts', 0))) + 60 <= until]
            count += self.repository.write_klines(symbol, rows)
            start = until
            if on_progress:
                on_progress((start - beginning) / max(1, end - beginning), count)
        return count

    def collect_recent(self, symbol):
        end = int(time.time()) // 60 * 60
        return self.repair_gaps(symbol, end - 180, end)

    def repair_gaps(self, symbol, start_ts, end_ts):
        return sum(self.backfill(symbol, start, end) for start, end in self.repository.missing_ranges(symbol, start_ts, end_ts))


class BinanceMarketIngestion:
    """Public USD-M klines supply both closed candles and exact taker flow."""
    def __init__(self, client=None, repository=None):
        if client is None:
            client = BinancePublic()
        self.client = client
        self.repository = repository or MarketDataRepository(source='binance')

    def backfill(self, symbol, start_ts, end_ts=None, on_progress=None):
        from dataclasses import asdict
        from datetime import datetime, timezone
        import math
        if self.client.environment != 'mainnet':
            raise ValueError('Canonical ingestion requires mainnet')
        end = min(int(end_ts if end_ts is not None else time.time()), int(time.time()) // 60 * 60)
        start = (int(start_ts) + 59) // 60 * 60
        beginning = start
        counts = {'kline_count': 0, 'flow_count': 0}
        while start < end:
            until = min(start + 1500 * 60, end)
            candles = self.client.fetch_klines(symbol, '1m', limit=1500,
                                             start_time=start * 1000, end_time=until * 1000 - 1)
            rows = {c.timestamp: c for c in candles if c.interval == '1m' and c.exchange == 'binance'
                    and c.symbol == symbol and c.timestamp % 60 == 0 and start <= c.timestamp and c.timestamp + 60 <= until}
            # If just one stream failed, leave the other stream's original minute and source intact.
            bars_present = self.repository.present_minutes(symbol, start, until)
            flow_present = self.repository.present_minutes(symbol, start, until, flow=True)
            flow = []
            for ts, candle in sorted(rows.items()):
                if ts in flow_present:
                    continue
                fields = [candle.taker_buy_volume, candle.taker_sell_volume,
                          candle.taker_buy_notional, candle.taker_sell_notional]
                if any(v is None or not math.isfinite(float(v)) or v < 0 for v in fields):
                    raise ValueError('Binance response missing valid taker volumes')
                buy, sell, buy_quote, sell_quote = map(float, fields)
                flow.append(dict(source='binance', symbol=symbol, ts=datetime.fromtimestamp(ts, timezone.utc),
                    taker_buy_volume=buy, taker_sell_volume=sell, taker_buy_notional=buy_quote,
                    taker_sell_notional=sell_quote, cvd_delta=buy-sell,
                    buy_trade_count=None, sell_trade_count=None, version=time.time_ns()))
            counts['kline_count'] += self.repository.write_klines(symbol, [asdict(c) for ts, c in rows.items() if ts not in bars_present], source='binance')
            counts['flow_count'] += self.repository.write_records('market_flow_1m', flow)
            start = until
            if on_progress:
                on_progress((start-beginning)/max(1, end-beginning), sum(counts.values()))
            if start < end:
                time.sleep(.15)
        return counts

    def backfill_history(self, symbol, start_ts, end_ts=None, on_progress=None, *, repair_oi=True):
        """One historical job, with archive data for completed UTC days and
        existing REST collection for the current partial day. Keep partial
        writes visible, and never turn an unavailable interval into success."""
        from datetime import datetime, timezone
        import os
        from .binance_archive import repair_day, repair_oi_day
        if self.client.environment != 'mainnet':
            raise ValueError('Canonical ingestion requires mainnet')
        start = (int(start_ts)+59)//60*60
        end = min(int(end_ts if end_ts is not None else time.time()), int(time.time())//60*60)
        if start >= end:
            raise ValueError('Historical backfill range is empty')
        today = int(time.time())//86400*86400
        evidence = os.getenv('BINANCE_ARCHIVE_EVIDENCE_DIR','/app/data/market-repair-evidence')
        counts = dict(kline_count=0, flow_count=0, oi_count=0)
        errors = []
        cursor = start
        while cursor < min(end, today):
            until = min(end,(cursor//86400+1)*86400)
            day = datetime.fromtimestamp(cursor,timezone.utc).date()
            try:
                result = repair_day(symbol,day,repository=self.repository,apply=True,
                    evidence_dir=evidence,start_ts=cursor,end_ts=until,missing_only=True)
                counts['kline_count'] += result['written_klines']
                counts['flow_count'] += result['written_flow']
            except Exception as exc:
                errors.append(dict(day=str(day),kind='klines',error=type(exc).__name__))
            if repair_oi:
                try:
                    result = repair_oi_day(symbol,day,repository=self.repository,apply=True,
                        evidence_dir=evidence,start_ts=cursor,end_ts=until)
                    counts['oi_count'] += result['written']
                    if result['remaining']:
                        errors.append(dict(day=str(day),kind='oi',missing=result['remaining']))
                except Exception as exc:
                    errors.append(dict(day=str(day),kind='oi',error=type(exc).__name__))
            cursor = until
            if on_progress:
                on_progress((cursor-start)/(end-start),sum(counts.values()))
        if cursor < end:
            try:
                for left, right in self.repository.missing_ranges(symbol, cursor, end, include_flow=True):
                    result = self.backfill(symbol, left, right)
                    for key,value in result.items():
                        counts[key] += value
            except Exception as exc:
                errors.append(dict(kind='current_day',error=type(exc).__name__))
        missing = self.repository.missing_ranges(symbol,start,end,include_flow=True)
        status = ('partial' if sum(counts.values()) else 'failed') if errors or missing else 'completed'
        if on_progress:
            on_progress(1,sum(counts.values()))
        return {**counts,'status':status,'missing_minutes':sum((b-a)//60 for a,b in missing),
                'errors':errors}

    def collect_recent(self, symbol):
        end = int(time.time()) // 60 * 60
        counts = dict(kline_count=0, flow_count=0)
        for left, right in self.repository.missing_ranges(symbol, end - 300, end, include_flow=True):
            added = self.backfill(symbol, left, right)
            for key, value in added.items():
                counts[key] += value
        return counts

    def collect_metrics(self, symbol):
        """Public current derivatives sample, with the actual observation time."""
        oi = self.client.fetch_open_interest(symbol)
        premium = self.client.fetch_premium_index(symbol)
        sample = dict(source='binance', symbol=symbol, ts=datetime.now(timezone.utc), open_interest=float(oi),
                      funding_rate=float(premium['funding_rate']), mark_price=float(premium['mark_price']),
                      oracle_price=float(premium['index_price']), version=time.time_ns())
        self.repository.await_metric_clock(sample['ts'], derivative=True)
        return self.repository.write_records('market_asset_metrics', [sample])

    def collect_orderbook(self, symbol, *, cache_only=False):
        raw = self.client.fetch_orderbook(symbol)
        observed = utc_seconds(raw.get('T', raw.get('E', time.time())))
        book = {'levels': [[{'px': row[0], 'sz': row[1]} for row in raw[side]] for side in ('bids', 'asks')]}
        sample = book_sample(book, observed)
        if sample is None:
            raise ValueError('BINANCE_ORDERBOOK_INVALID')
        key = f'market:book:binance:mainnet:{symbol}'
        cached = read_cache(key)
        samples = [item for item in cached.get('samples', ()) if observed - 120 <= item['timestamp'] < observed]
        write_cache(key, {'source': 'binance', 'environment': 'mainnet', 'symbol': symbol,
                          'samples': (samples + [sample])[-120:]}, 180)
        if cache_only:
            return
        bid, ask = float(raw['bids'][0][0]), float(raw['asks'][0][0])
        bd, ad = sample['bid_depth'], sample['ask_depth']
        imbalance = (bd - ad) / (bd + ad) if bd + ad else 0.
        at = datetime.fromtimestamp(observed, timezone.utc)
        return self.repository.write_records('market_orderbook_1m', [{
            'source': 'binance', 'symbol': symbol, 'ts': at.replace(second=0, microsecond=0),
            'best_bid_avg': bid, 'best_ask_avg': ask, 'spread_avg': ask - bid, 'spread_max': ask - bid,
            'bid_depth_avg': bd, 'ask_depth_avg': ad, 'imbalance_avg': imbalance,
            'imbalance_max': imbalance, 'imbalance_min': imbalance, 'sample_count': 1,
            'last_observed_at': at, 'version': time.time_ns(),
        }])
