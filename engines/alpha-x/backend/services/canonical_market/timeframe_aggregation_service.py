"""UTC minute-derived candles with explicit completeness and closure."""
from collections import defaultdict
import re
from .repository import utc_seconds


def interval_minutes(interval):
    match = re.fullmatch(r"([1-9][0-9]*)(m|h|d|w)", interval)
    if not match:
        raise ValueError("Interval must be a positive integer followed by m, h, d, or w")
    return int(match[1]) * {"m": 1, "h": 60, "d": 1440, "w": 10080}[match[2]]


def aggregate_minutes(rows, interval, end_time, include_forming=False):
    minutes = interval_minutes(interval)
    seconds = minutes * 60
    end_ts = utc_seconds(end_time)
    # A second deduplication protects callers using migrated/raw adapters.
    unique = {}
    for row in rows:
        ts = int(utc_seconds(row["timestamp"]))
        if ts % 60 or ts + 60 > end_ts or not row.get("is_closed", True):
            continue
        if ts not in unique or row.get("version", 0) >= unique[ts].get("version", 0):
            unique[ts] = row
    buckets = defaultdict(list)
    for ts, row in sorted(unique.items()):
        buckets[ts // seconds * seconds].append(row)
    result = []
    for ts, candles in sorted(buckets.items()):
        actual = len(candles)
        complete = actual == minutes
        closed = ts + seconds <= end_ts
        candle = {"timestamp": ts, "open": float(candles[0]["open"]),
                  "high": max(float(c["high"]) for c in candles), "low": min(float(c["low"]) for c in candles),
                  "close": float(candles[-1]["close"]), "volume": sum(float(c.get("volume") or 0) for c in candles),
                  "quote_volume": sum(float(c.get("quote_volume") or 0) for c in candles),
                  "trade_count": sum(int(c.get("trade_count") or 0) for c in candles),
                  "actual_1m_count": actual, "expected_1m_count": minutes, "complete": complete, "closed": closed,
                  "actual_bar_count": actual, "expected_bar_count": minutes,
                  "source": candles[-1].get("source"), "interval": interval,
                  "sources": sorted({c["source"] for c in candles if c.get("source")})}
        if include_forming or (complete and closed):
            result.append(candle)
    return result
