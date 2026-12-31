"""Time-only cross-source coverage. No prices, signals, account values or test answers."""
from datetime import datetime
import hashlib
import json
from pathlib import Path

from inventory import HORIZON, RAW, SUFFIX, create_engine, env, get_clickhouse_client, iso, query, source

root = Path(__file__).parent
partition_bytes = (root / "partition.json").read_bytes()
signature = hashlib.sha256(partition_bytes).hexdigest()
if signature != "5f12267b9d54800cea878237d06fc1232b55449699d71eb859603831fc8b5018":
    raise ValueError("unregistered dates")
parts = json.loads(partition_bytes)


def timestamp(utc):
    return int(datetime.fromisoformat(utc.replace("Z", "+00:00")).timestamp())


left, right = map(timestamp, parts["historicalReserve"])


def timing(db, table):
    rows = " UNION ALL ".join(source(table, s) + f"""
           AND source='binance' AND symbol='BTC'
           AND (ts<fromUnixTimestamp({left}) OR ts>=fromUnixTimestamp({right}))""" for s in SUFFIX)
    return dict(query(db, f"""SELECT t,min(available) AS first FROM ({rows})
        WHERE ok GROUP BY t ORDER BY t"""))


def disjoint(anchors):
    # Equal-width [lookback, terminal cutoff] spans, earliest finish first.
    ends = []
    for t in sorted(anchors):
        if not ends or t - 27000 > ends[-1]:
            ends.append(t + 2760)
    return len(ends)


def joint(db):
    k, flow, book, oi = [timing(db, table) for table in RAW]
    common = {t: max(k[t], flow[t]) for t in k.keys() & flow.keys()}
    if any(left <= t < right for t in common):
        raise ValueError("reserve")
    # Availability is an upper bound. No values, identities, costs or market outcomes are inspected.
    # First reduce to aligned 15-minute periods, then test 30 periods at each cutoff.
    period = {}
    for t in sorted(common):
        if (t + 60) % 900 == 0:
            period[t+60] = max(common.get(j, 10**18) for j in range(t-840, t+1, 60))
    raw, full = set(), set()
    for t in period:
        if t + 60 >= HORIZON or not (t+60 < left or t-27000 >= right):
            continue
        cutoff = (t + 60) * 1000
        if all(period.get(j, 10**18) <= cutoff for j in range(t-29*900, t+1, 900)):
            raw.add(t)
            if book.get(t-60, 10**18) <= cutoff and all(
                    oi.get(j-60, 10**18) <= cutoff for j in range(t-5*900, t+1, 900)):
                full.add(t)

    def report(available):
        anchors = sorted(t for t in available if all(t+900*j in available for j in range(4)))
        return dict(cutoffs=len(available), fourCutoffs=len(anchors), nonOverlappingUpperBound=disjoint(anchors),
                    first=iso(anchors[0]) if anchors else None, last=iso(anchors[-1]) if anchors else None,
                    distinctUTCDays=len({t//86400 for t in anchors}),
                    developmentCovered=[w["id"] for w in parts["development"] if timestamp(w["close"]) in anchors])

    return dict(commonMinuteClocks=len(common), bothWithinMinuteAfterClose=sum(
        v <= (t + 120)*1000 for t, v in common.items()), barsAndFlow=report(raw),
        includingCloseBookAndSixDerivatives=report(full))


def auxiliary(db):
    tables = [("decision_context_snapshots FINAL", "ts", "ingested_at"),
              ("market_liquidation_snapshot", "snapshot_time", "created_at"),
              ("market_news", "event_time", "ingested_at"),
              ("equity_market.market_funding_windows", "starts_at", "received_at")]
    result = {}
    for table, t, u in tables:
        n, a, b, x, y = query(db, f"""SELECT count(),min(toUnixTimestamp({t})),max(toUnixTimestamp({t})),
            min(toUnixTimestamp({u})),max(toUnixTimestamp({u})) FROM {table}
            WHERE {t}<fromUnixTimestamp({HORIZON}) AND {u}<fromUnixTimestamp({HORIZON})""")[0]
        result[table.split()[0]] = dict(rows=n, first=iso(a), last=iso(b), firstReceipt=iso(x), lastReceipt=iso(y))
    for table in ("trade_decisions", "trade_reflections", "analysis_results", "agent_llm_traces"):
        result[table] = dict(rows=query(db, "SELECT count() FROM " + table)[0][0])
    engine = create_engine(env['DATABASE_URL'], connect_args={'connect_timeout': 5})
    with engine.connect() as conn:
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        conn.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
        for table, time, sql in [
                ("factor_effectiveness", "extract(epoch from created_at)", ""),
                ("signal_trigger_logs", "extract(epoch from triggered_at)", ""),
                ("news_factor_snapshots", "available_at", ""),
                ("quant_market_instruments", "received_at", ""),
                ("factor_values", "extract(epoch from created_at)", f"AND timestamp < {HORIZON}")]:
            n, a, b = conn.exec_driver_sql(f"""SELECT count(*), min({time}), max({time}) FROM {table}
                    WHERE {time} < {HORIZON} {sql}""").one()
            result[table] = dict(rows=n, firstTimestamp=iso(float(a)) if n else None,
                                 lastTimestamp=iso(float(b)) if n else None)
    return result


if __name__ == "__main__":
    client = get_clickhouse_client()
    print(json.dumps(dict(partition=signature, before=iso(HORIZON), jointExcludesHistoricalReserve=True,
                          notes="Clock-only upper bounds on 4 usable development-style cutoffs, including complete "
                          "lookback and last review. Earliest recorded valid clock across archives. No value "
                          "validation, independent-task, source continuity, fee or execution guarantee. "
                          "Auxiliary metadata only; factor effectiveness and news not used.",
                          clocks=joint(client), auxiliary=auxiliary(client)), indent=2))
