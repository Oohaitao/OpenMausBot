"""Canonical flow calculations preserving existing prompt dictionaries and units."""
import time
from services.canonical_market.repository import utc_seconds
from services.canonical_market.timeframe_aggregation_service import interval_minutes, aggregate_minutes


def indicator_data(symbol, indicator, period, current_time_ms, repository):
    width = interval_minutes(period) * 60
    end = (current_time_ms / 1000) if current_time_ms is not None else time.time()
    start = end // width * width - width * 10
    if indicator in {'PRICE_CHANGE', 'VOLATILITY'}:
        candles = aggregate_minutes(repository.read_1m(symbol, start, end), period, end)
        if not candles:
            return None
        if indicator == 'VOLATILITY':
            values = [(c['high']-c['low'])/c['low']*100 for c in candles if c['low'] > 0]
            if not values:
                return None
            return {'current': values[-1], 'high': candles[-1]['high'], 'low': candles[-1]['low'], 'last_5': values[-5:], 'period': period}
        values = [(b['close']-a['close'])/a['close']*100 for a, b in zip(candles, candles[1:]) if a['close'] > 0 and b['timestamp']-a['timestamp'] == width]
        if not values:
            return None
        return {'current': values[-1], 'start_price': candles[-2]['close'], 'end_price': candles[-1]['close'], 'last_5': values[-5:], 'period': period}
    table = 'market_flow_1m' if indicator in {'CVD', 'TAKER'} else 'market_orderbook_1m' if indicator in {'DEPTH', 'IMBALANCE'} else 'market_asset_metrics'
    rows = repository.recent_records(table, symbol, start, end, limit=max(100, int(width / 60 * 10 * 8)))
    buckets = {}
    for row in sorted(rows, key=lambda row: utc_seconds(row['ts'])):
        ts = int(utc_seconds(row['ts']))
        bucket = ts // width * width
        if bucket + width > end:
            continue
        buckets.setdefault(bucket, []).append(row)
    series = sorted(buckets.items())
    if not series:
        return None
    if indicator in {'CVD', 'TAKER'}:
        series = [(ts, rows) for ts, rows in series if len({int(utc_seconds(r['ts'])) // 60 for r in rows}) == width // 60]
        if not series:
            return None
        totals = [(sum(float(r['taker_buy_notional']) for r in rows), sum(float(r['taker_sell_notional']) for r in rows)) for _, rows in series]
        if indicator == 'CVD':
            deltas = [buy-sell for buy, sell in totals]
            return {'current': deltas[-1], 'last_5': deltas[-5:], 'cumulative': sum(deltas), 'period': period}
        ratios = [buy/sell if sell > 0 else 1. for buy, sell in totals]
        return {'buy': totals[-1][0], 'sell': totals[-1][1], 'ratio': ratios[-1], 'ratio_last_5': ratios[-5:], 'volume_last_5': [buy+sell for buy, sell in totals][-5:], 'period': period}
    # Asset samples use the last observation in each UTC bucket, matching the
    # existing service; orderbook minute features already contain sample means.
    last = [rows[-1] for _, rows in series]
    if indicator in {'DEPTH', 'IMBALANCE'}:
        ratios = [float(r['bid_depth_avg'])/float(r['ask_depth_avg']) if float(r['ask_depth_avg']) > 0 else 1. for r in last]
        if indicator == 'IMBALANCE':
            values = [float(r['imbalance_avg']) for r in last]
            return {'current': values[-1], 'last_5': values[-5:], 'period': period}
        return {'bid': float(last[-1]['bid_depth_avg']), 'ask': float(last[-1]['ask_depth_avg']), 'ratio': ratios[-1], 'ratio_last_5': ratios[-5:], 'spread': float(last[-1]['spread_avg']), 'period': period}
    if indicator == 'FUNDING':
        values = [float(r['funding_rate'])*1000000 for r in last if r.get('funding_rate') is not None]
        if not values:
            return None
        change = values[-1]-values[-2] if len(values) > 1 else 0.
        return {'current': values[-1], 'current_pct': values[-1]/10000, 'change': change, 'change_pct': change/10000, 'last_5': values[-5:], 'annualized': values[-1]/10000*3*365, 'period': period}
    changes = []
    for (previous_ts, previous_rows), (current_ts, current_rows) in zip(series, series[1:]):
        a, b = previous_rows[-1], current_rows[-1]
        if a.get("source") != b.get("source") or current_ts-previous_ts != width or not a.get('open_interest') or not b.get('open_interest'):
            continue
        delta = float(b['open_interest'])-float(a['open_interest'])
        if indicator == 'OI_DELTA':
            changes.append(delta/float(a['open_interest'])*100)
        elif indicator == 'OI' and b.get('mark_price'):
            changes.append(round(delta*float(b['mark_price']), 2))
    return {'current': changes[-1], 'last_5': changes[-5:], 'period': period} if changes else None
