"""Audit closed crypto windows in the active watchlist without creating data.

Run with the existing Quant read configuration from quant/ and PYTHONPATH=.
This is a read of retained versions, not a reconstruction of overwritten rows.
Times and inclusive exception ranges use UTC epoch seconds. No account data.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
import logging
import math
import time

from sqlalchemy import text

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from investment.facts import products, verified_factors
from services.canonical_market.repository import METRIC_CLOCK_TOLERANCE_MS, MINUTE_RECEIPT
from services.canonical_market.source import get_primary_source
from services.collection_jobs import configured_symbols
from services.evidence_hash import digest
from services.research_request_timeframes import TIMEFRAMES


def classify(close, visible, cutoff, now):
    if visible is None:
        return "pending" if cutoff > now else "missing"
    if type(visible) is not int or not 0 < close <= visible <= now:
        return "invalid"
    return "on_time" if visible <= cutoff else "late"


def group_minutes(rows, width, *, final_only=False):
    """Keep a gap visible even if a repeated minute makes the row count look complete."""
    groups = defaultdict(dict)
    for start, available in rows:
        end = start // width * width + width
        minutes = groups[end]
        valid = (start % 60 == 0 and type(available) is int and available >= start+60 and start not in minutes)
        minutes[start] = available if valid else -1
    result = {}
    for close, minutes in groups.items():
        stamps = [minutes.get(t) for t in range(close-(60 if final_only else width), close, 60)]
        result[close] = -1 if -1 in stamps else max(stamps) if all(stamps) else None
    return result


def summarize(visible, first, end, width, grace, now):
    counts, exceptions, delays = Counter(), [], []
    for close in range(first, end+1, width):
        at = visible.get(close)
        state = classify(close, at, close+grace, now)
        counts[state] += 1
        if state in ("late", "on_time"):
            delays.append(at-close)
        if state == "on_time":
            continue
        if exceptions and exceptions[-1][0] == state and exceptions[-1][2]+width == close:
            exceptions[-1][2] = close
        else:
            exceptions.append([state, close, close])
    return dict(counts=dict(counts), exceptions=exceptions, max_delay=max(delays, default=None))


def close_gaps(streams, unmatched, changed, first, end, width, grace, now):
    """List overlapping causes without adding the same failed close to the total twice."""
    rows, counts = [], Counter()
    for close in range(first, end + 1, width):
        status = lambda k: classify(close, streams[k].get(close), close + grace, now)
        state = status("aligned_verified")
        if state == "on_time":
            continue
        causes = {k: status(k) for k in ("bars", "flow", "book", "derivatives", "online_factors")}
        rows.append(dict(close=close, state=state,
                         streams={k: v for k, v in causes.items() if v != "on_time"},
                         microstructure=sorted(unmatched.get(close, {})), factor_issues=unmatched.get(close, {}),
                         factor_set_changed=close in changed))
        counts[state] += 1
    return dict(total=len(rows), counts=dict(counts), closes=rows)


def signal_evidence(at, hit, source, period, cutoff, now):
    if not isinstance(hit, dict):
        return "unverified"
    if hit.get("source") != source:
        return "other_source"
    if "signals_triggered" in hit:
        return "pool"
    if hit.get("time_window") != period:
        return "other_interval"
    if at % TIMEFRAMES[period] or hit.get("observed_at") != at or type(hit.get("recorded_at")) is not int:
        return "invalid"
    return classify(at, hit["recorded_at"], cutoff, now)


STREAMS = (
    ("bars", "market_klines_1m", "is_closed=1 AND isFinite(close) AND close>0"),
    ("flow", "market_flow_1m", "isFinite(taker_buy_volume) AND isFinite(taker_sell_volume)"
     " AND taker_buy_volume>=0 AND taker_sell_volume>=0"),
    ("book", "market_orderbook_1m", "sample_count>0 AND last_observed_at>=ts"
     " AND last_observed_at<ts+INTERVAL 1 MINUTE AND last_observed_at<=ingested_at"),
    ("derivatives", "market_asset_metrics",
     "isNotNull(open_interest) OR isNotNull(funding_rate) OR isNotNull(mark_price)"),
)


def series(client, source, symbol, start, end, now):
    params = dict(source=source, symbol=symbol, start=start, end=end, now=now)
    rows, versions, volumes = {}, {}, {}
    for group, table, condition in STREAMS:
        extra = {"bars": "volume", "flow": "taker_buy_volume+taker_sell_volume"}.get(group, "0")
        if group in ("bars", "flow"):
            condition += " AND " + MINUTE_RECEIPT
        elif group == "book":
            condition += " AND modulo(toUnixTimestamp64Milli(ts),60000)=0"
        else:
            condition = (f"({condition}) AND abs(toUnixTimestamp64Milli(ts) - "
                         f"toUnixTimestamp64Milli(ingested_at)) <= {METRIC_CLOCK_TOLERANCE_MS}")
        raw = client.query(f"""
            SELECT intDiv(toUnixTimestamp(ts),60)*60 AS bucket,
                intDiv(toUnixTimestamp64Milli(ingested_at)+999,1000) AS available,
                version, {extra}, ({condition}) AS valid
            FROM {table} FINAL
            WHERE source={{source:String}} AND symbol={{symbol:String}}
              AND ts>=fromUnixTimestamp({{start:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})
              AND ingested_at<=fromUnixTimestamp({{now:Int64}})
            ORDER BY bucket, version
        """, parameters=params, settings={"readonly": 1}).result_rows
        versions[group] = digest([(t, at, version, valid) for t, at, version, _, valid in raw])
        # Book and derivative observations can precede the end of their minute.
        # Hold them until the bucket closes when measuring coverage at closes.
        if group in ("book", "derivatives"):
            rows[group] = [(minute, max(minute+60, at) if valid else -1) for minute, at, _, _, valid in raw]
        else:
            rows[group] = [(minute, at if valid else -1) for minute, at, _, _, valid in raw]
            volumes[group] = {minute: v for minute, _, _, v, _ in raw}
    bars = dict(rows["bars"])
    rows["flow"] = [(minute, max(at, bars[minute]) if min(at, bars[minute]) >= minute+60
                     and (volumes["bars"].get(minute) or 0) > 0
                     and math.isclose(volumes["bars"][minute], volumes["flow"][minute], rel_tol=1e-7)
                     else -1) for minute, at in rows["flow"] if minute in bars]
    return rows, versions


MICRO = {"CVD_RATIO", "TAKER_BUY_RATIO", "FUNDING_RATE", "OI_CHANGE_PCT", "DEPTH_RATIO"}


def verified_closes(stored, present, matched, required):
    return {close: at if required <= matched.get(close, set()) else -1 for close, at in stored.items()
            if required <= present.get(close, set())}


def factor_gaps(present, matched, reasons, required):
    result = {}
    for close, names in present.items():
        for name in sorted(required):
            key = (close, name)
            if name in matched.get(close, set()) and key not in reasons:
                continue
            fallback = "missing" if name not in names else "input_unverified"
            result.setdefault(close, {})[name] = reasons.get(key, [fallback])
    return result


def factors(conn, params):
    rows = conn.execute(text("""
        SELECT timestamp, factor_name, id, ceil(extract(epoch from created_at AT TIME ZONE 'UTC'))::bigint, value,
               floor(extract(epoch from created_at AT TIME ZONE 'UTC')*1000)::bigint
        FROM factor_values
        WHERE symbol=:symbol AND exchange=:source AND period=:period AND timestamp>=:start AND timestamp<:end
          AND value IS NOT NULL AND created_at<=to_timestamp(:now) AT TIME ZONE 'UTC'
        ORDER BY timestamp, factor_name, id
    """), params)
    width = TIMEFRAMES[params["period"]]
    times, names, revisions, invalid = {}, defaultdict(set), [], set()
    inputs, reasons = [], {}
    for t, name, key, at, value, written_ms in rows:
        close = t+width
        if t % width or name in names[close] or not math.isfinite(value) or written_ms < close*1000:
            invalid.add(close)
            reasons[(close, name)] = ["invalid_online_record"]
            continue
        names[close].add(name)
        times[close] = max(times.get(close, 0), at)
        revisions.append((key, name, t, written_ms, value))
        if name in MICRO:
            inputs.append(dict(id=key, timestamp=t, factor_name=name, written_ms=written_ms,
                               value=value, source=params["source"]))
    for close in invalid:
        times[close] = -1
    matched = defaultdict(set)
    for row in verified_factors(inputs, params["symbol"], params["period"], None, rejected=reasons):
        matched[row["timestamp"]+width].add(row["factor_name"])
    counts = {name: {"stored": sum(name in s for s in names.values()),
                     "matched": sum(name in s for s in matched.values())} for name in sorted(MICRO)}
    unmatched = factor_gaps(names, matched, reasons, MICRO)
    return times, names, digest(revisions), verified_closes(times, names, matched, MICRO), counts, unmatched


def signals(conn, params, grace):
    rows = conn.execute(text("""
        SELECT id, floor(extract(epoch from triggered_at AT TIME ZONE 'UTC'))::bigint,
               trigger_value::jsonb
        FROM signal_trigger_logs
        WHERE symbol=:symbol AND triggered_at>to_timestamp(:start) AT TIME ZONE 'UTC'
          AND triggered_at<=to_timestamp(:end) AT TIME ZONE 'UTC' ORDER BY triggered_at,id
    """), params)
    counts, versions = Counter(), []
    for key, at, hit in rows:
        state = signal_evidence(at, hit, params["source"], params["period"], at+grace, params["now"])
        counts[state] += 1
        versions.append((key, at, hit))
    return counts, digest(versions)


def audit(period, windows, grace, through=None):
    width = TIMEFRAMES[period]
    now = int(time.time())
    end = through if through is not None else now//width*width
    start = end-windows*width
    if (not 0 < windows <= 1440 or start < 0 or end % width or end > now or not 0 <= grace < width
            or end-start > 7*86400):
        raise ValueError("Invalid window")
    source, client = get_primary_source(), get_clickhouse_client()
    output = []
    with read_engine().connect() as conn:
        conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        symbols = configured_symbols(conn, source)
        catalog = products(conn)
        for symbol in symbols:
            items = [p for p in catalog.values() if p["market"] == "CRYPTO"
                     and p["venue"] == source and p["series"] == symbol]
            if len(items) != 1:
                output.append(dict(product=digest([source, symbol]), error="AMBIGUOUS_OR_MISSING_PRODUCT"))
                continue
            product = items[0]
            params = dict(symbol=symbol, source=source, period=period, start=start, end=end, now=now)
            raw, versions = series(client, source, symbol, start, end, now)
            streams = {k: group_minutes(v, width, final_only=k in ("book", "derivatives"))
                       for k, v in raw.items()}
            streams["online_factors"], names, versions["factors"], streams["factor_inputs"], inputs, unmatched = factors(conn, params)
            events, versions["signals"] = signals(conn, params, grace)
            # The modal set describes this window only. Never infer required or historical
            # definitions from today's catalog or promote this count to research success.
            sizes = Counter(len(group) for group in names.values())
            sets = Counter(tuple(sorted(group)) for group in names.values())
            modal = sets.most_common(1)[0][0] if sets else ()
            variations = [[t, len(group)] for t, group in names.items() if tuple(sorted(group)) != modal]
            streams["aligned"] = {}
            streams["aligned_modal_set"] = {}
            streams["aligned_verified"] = {}
            for close in range(start+width, end+1, width):
                stamps = [streams[k].get(close) for k in ("bars", "flow", "book", "derivatives", "online_factors")]
                if all(stamps):
                    streams["aligned"][close] = -1 if min(stamps) < close else max(stamps)
                    if tuple(sorted(names[close])) == modal:
                        streams["aligned_modal_set"][close] = streams["aligned"][close]
                        verified = streams["factor_inputs"].get(close)
                        if verified is not None:
                            streams["aligned_verified"][close] = -1 if verified < close else streams["aligned"][close]
            output.append(dict(product=digest(product["id"]), revisions=versions, factor_counts=dict(sizes),
                               gaps=close_gaps(streams, unmatched, {t for t, _ in variations},
                                               start+width, end, width, grace, now),
                               microstructure=inputs,
                               modal_factor_count=len(modal), modal_factor_set=digest(modal), variations=variations,
                               events=dict(events), streams={k: summarize(v, start+width, end, width, grace, now)
                                                           for k, v in streams.items()}))
    return dict(observed_at=now, source=source, period=period, windows=windows, grace=grace,
                first_close=start+width, last_close=end, products=output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--period", choices=tuple(TIMEFRAMES), default="15m")
    parser.add_argument("--windows", type=int, default=96)
    parser.add_argument("--grace", type=int, default=15)
    parser.add_argument("--through", help="Last close in UTC, ending in Z")
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    try:
        end = None
        if args.through:
            stamp = datetime.strptime(args.through, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            end = int(stamp.timestamp())
        report = audit(args.period, args.windows, args.grace, end)
        print(json.dumps(report, allow_nan=False))
        return 0 if report["products"] and all("error" not in r for r in report["products"]) else 2
    except Exception as error:
        parser.exit(1, f"Read-only audit failed ({type(error).__name__}). Check the window and Quant access.\n")


if __name__ == "__main__":
    raise SystemExit(main())
