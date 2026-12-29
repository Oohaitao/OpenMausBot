"""Shared, deterministic rules for closed-window detection and read-only replay."""
from math import isfinite
from statistics import median

from services.canonical_market.repository import metric_clock_ok, utc_seconds


CRYPTO_METRICS = {"volume_breakout", "range_spike", "taker_skew", "cvd_pulse", "funding_level"}
DEFAULT_COOLDOWN_SECONDS = 15 * 60
LOOKBACK = 20


def relative_points(metric, rows, width):
    """Compare against the previous 20 complete windows, excluding the window being tested."""
    history = []
    previous = None
    for row in rows:
        at = row["timestamp"] + width
        if previous != at - width:
            history.clear()
        previous = at
        if metric == "cvd_pulse":
            value = row["buy_volume"] - row["sell_volume"]
            sample = row["buy_volume"] + row["sell_volume"]
        elif metric == "range_spike":
            sample = value = 100 * (row["high"] - row["low"]) / row["low"]
        else:
            value = 100 * (row["close"] / row["open"] - 1)
            sample = row["volume"]
        if len(history) == LOOKBACK:
            baseline = median(history)
            if baseline > 0:
                result = dict(baseline=baseline, windows=LOOKBACK, sources=row.get("sources", []))
                if metric == "volume_breakout":
                    result.update(measure=value, unit="%", volume=sample, volume_ratio=sample / baseline)
                elif metric == "range_spike":
                    result.update(measure=value / baseline, unit="×", range_pct=value)
                else:
                    result.update(measure=value / baseline, unit="×", cvd_base=value)
                yield at, result
            history.pop(0)
        history.append(sample)


def derivative_points(repository, metric, symbol, width, start, end):
    """Use actual observations no more than one minute before a boundary, never a future sample."""
    from bisect import bisect_right
    bounds = list(range(max(0, start // width * width - width), end + 1, width))
    records = repository.oi_boundary_records(symbol, bounds)
    times = [utc_seconds(row["ts"]) for row in records]
    previous = None
    for at in bounds:
        index = bisect_right(times, at) - 1
        if index < 0 or times[index] < at - 60:
            previous = None
            continue
        row = records[index]
        if not metric_clock_ok(row):
            previous = None
            continue
        source = row["source"]
        data = dict(source=source, sampled_at=times[index])
        if metric == "funding_level":
            rate = row.get("funding_rate")
            if rate is not None and isfinite(rate):
                yield at, dict(data, measure=rate * 10000, unit="bp/h" if source == "hyperliquid" else "bp/settlement",
                               native_rate=rate)
        else:
            oi = row.get("open_interest")
            if oi is None or not isfinite(oi) or oi < 0:
                previous = None
                continue
            if previous and previous["source"] == source and previous["open_interest"] > 0:
                yield at, dict(data, measure=(oi / previous["open_interest"] - 1) * 100,
                               unit="%", first=previous["open_interest"], last=oi,
                               first_sampled_at=utc_seconds(previous["ts"]))
            previous = row


def measure(value):
    return value["measure"] if isinstance(value, dict) and "measure" in value else value


def evidence(condition, metric, period, at, value, source):
    detail = value if isinstance(value, dict) else {}
    sources = detail.get("sources") or [detail.get("source", source)]
    fields = ("operator", "threshold", "volume_ratio", "min_range_pct", "event_types",
              "direction", "ratio_threshold", "volume_threshold")
    return dict(metric=metric, time_window=period, observed_at=at, value=value,
                source="+".join(sorted(sources)), **{k: condition[k] for k in fields if k in condition})


def _level(hit):
    threshold = hit.get("threshold")
    value = measure(hit["value"])
    if not threshold or not isinstance(value, (float, int)) or hit.get("operator") not in (
            "abs_gt", "abs_greater_than", ">", "gt", ">=", "gte", "<", "lt", "<=", "lte"):
        return 1
    ratio = abs(value / threshold)
    return 3 if ratio >= 3 else 2 if ratio >= 2 else 1


def combine(logic, known, count):
    """Return None when data cannot establish the outcome. MACD is confirmation only."""
    if not known:
        return None
    hits = [r["evidence"] for r in known if r["is_active"]]
    if logic == "MOMENTUM":
        prices = [h for h in hits if h["metric"] == "volume_breakout"]
        flows = [h for h in hits if h["metric"] in ("taker_skew", "cvd_pulse", "taker_ratio", "cvd")]
        active = any(p["observed_at"] == f["observed_at"] and measure(p["value"]) * measure(f["value"]) > 0
                     for p in prices for f in flows)
        if not active and (not any(r["evidence"]["metric"] == "volume_breakout" for r in known)
                           or not any(r["evidence"]["metric"] in ("taker_skew", "cvd_pulse", "taker_ratio", "cvd") for r in known)):
            return None
    else:
        if len(known) < count and (logic == "AND" or not hits):
            return None
        active = len(hits) == count if logic == "AND" else bool(hits)
    observed = max(r["observed_at"] for r in known)
    # An hourly match held between closes is not a new 3-minute event.
    if active:
        observed = max(h["observed_at"] for h in hits)
    detail = dict(logic=logic, source_type="market_signals", trigger_type="signal",
                  source="+".join(sorted({s for r in (hits or [k["evidence"] for k in known])
                                          for s in r["source"].split("+")})),
                  member_times={r["evidence"]["signal_id"]: r["observed_at"] for r in known},
                  signals_triggered=hits, level=max((_level(h) for h in hits), default=0))
    return dict(observed_at=observed, valid_until=min(r["valid_until"] for r in known),
                is_active=active, evidence=detail)


def advance_pool(previous, current, cooldown_seconds=DEFAULT_COOLDOWN_SECONDS):
    """Maintain a single cooldown per pool and asset. Pass the same state through replay."""
    prior = previous or {}
    at = current["observed_at"]
    last = prior.get("last_trigger_at", 0)
    wake = prior.get("last_wake_at", 0)
    peak = prior.get("wake_level", 0)
    merged = prior.get("merged", 0)
    current.update(last_trigger_at=last, last_wake_at=wake, wake_level=peak, merged=merged)
    if not current["is_active"] or at <= last:
        return False
    hit = current["evidence"]
    upgraded = bool(wake and hit["level"] > peak)
    cooling = bool(wake and at - wake < cooldown_seconds)
    continuous = prior.get("is_active") and (prior.get("valid_until") or 0) >= at
    notify = bool(upgraded or not wake or not (cooling or continuous))
    reason = "upgrade" if upgraded else "cooldown" if cooling else "continuous" if continuous else "hit"
    current.update(last_trigger_at=at, last_wake_at=at if notify else wake,
                   wake_level=hit["level"] if notify else peak, merged=0 if notify else merged + 1)
    hit.update(wake=notify, reason=reason, merged=current["merged"], cooldown_seconds=cooldown_seconds,
               last_wake_at=current["last_wake_at"])
    return True
