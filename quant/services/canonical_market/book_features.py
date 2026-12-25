"""Compact facts from the existing mainnet L2 subscription; no exchange requests."""
import math

FIELDS = ('spread_bps', 'imbalance_l5', 'imbalance_l10', 'imbalance_persistence_30s',
          'bid_depth_change_1m', 'ask_depth_change_1m', 'sample_age_ms')


def book_sample(book, timestamp):
    try:
        bids, asks = book['levels']
        sides = [[(float(r['px']), float(r['sz'])) for r in rows[:10]] for rows in (bids, asks)]
        if not all(rows and all(math.isfinite(p) and p > 0 and math.isfinite(s) and s >= 0
                               for p, s in rows) for rows in sides):
            return None
        bid, ask = sides[0][0][0], sides[1][0][0]
        if bid > ask or not math.isfinite(timestamp):
            return None
        result = {'timestamp': timestamp, 'spread_bps': (ask-bid)/((ask+bid)/2)*10000}
        for depth in (5, 10):
            bd, ad = (sum(s for _, s in rows[:depth]) for rows in sides)
            result[f'imbalance_l{depth}'] = (bd-ad)/(bd+ad) if bd+ad > 0 and all(len(r) >= depth for r in sides) else None
            if depth == 5:
                result.update(bid_depth=bd, ask_depth=ad)
        return result
    except (ValueError, TypeError, KeyError, IndexError):
        return None


def realtime_features(samples, cutoff):
    result = dict.fromkeys(FIELDS)
    rows = sorted((r for r in samples if isinstance(r, dict) and isinstance(r.get('timestamp'), (int, float))
                   and cutoff-120 <= r['timestamp'] <= cutoff), key=lambda r: r['timestamp'])
    if not rows or cutoff-rows[-1]['timestamp'] > 30:
        return result
    latest = rows[-1]
    result.update({k: latest.get(k) for k in ('spread_bps', 'imbalance_l5', 'imbalance_l10')})
    result['sample_age_ms'] = round((cutoff-latest['timestamp'])*1000)
    # Signed time fraction: +1 means buy-side dominant throughout the last 30s.
    start = latest['timestamp']-30
    before = [r for r in rows if r['timestamp'] <= start]
    window = ([before[-1]] if before else []) + [r for r in rows if r['timestamp'] > start]
    if before and start-before[-1]['timestamp'] <= 20 and all(
            b['timestamp']-a['timestamp'] <= 20 and a.get('imbalance_l5') is not None
            for a, b in zip(window, window[1:])):
        result['imbalance_persistence_30s'] = sum(
            (b['timestamp']-max(start, a['timestamp'])) * (1 if a['imbalance_l5'] > 0 else -1 if a['imbalance_l5'] < 0 else 0)
            for a, b in zip(window, window[1:]))/30
    # Require a sample at/before t-60 within one collection cadence.
    older = [r for r in rows if 60 <= latest['timestamp']-r['timestamp'] <= 80]
    if older:
        previous = older[-1]
        for side in ('bid', 'ask'):
            old, new = previous.get(f'{side}_depth'), latest.get(f'{side}_depth')
            if old is not None and old > 0 and new is not None:
                result[f'{side}_depth_change_1m'] = (new-old)/old
    return {k: round(v, 6) if isinstance(v, float) else v for k, v in result.items()}
