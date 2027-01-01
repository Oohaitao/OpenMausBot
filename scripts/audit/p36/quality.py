"""Read only the registered ClickHouse minutes. No raw price or flow leaves ClickHouse."""
from collections import defaultdict
import math
import os
import re

from calendar_lock import CLOCK, WINDOW, check_clock
from guard import PRIVATE, ROOT, digest, guarded, iso, load, require, seal, stamp

BAR, FLOW = "market_klines_1m", "market_flow_1m"
COLUMNS = {
    BAR: ("open", "high", "low", "close", "volume", "quote_volume", "trade_count", "is_closed"),
    FLOW: ("taker_buy_volume", "taker_sell_volume", "taker_buy_notional", "taker_sell_notional",
           "cvd_delta", "buy_trade_count", "sell_trade_count"),
}
CHECKS = ("bounds", "amounts", "volumeError", "notionalError", "deltaError")
ERRORS = ("early", "invalidVersion", "openBar", "conflict", "offGrid", "outside", "duplicate") + CHECKS
COUNTERS = ("expected", "klines", "flow", "paired") + ERRORS
A, B = check_clock(CLOCK)
PLAN = load(ROOT/"calendar.json")
PRECISION = "4f00bb6d0f2563f9fc738ee276dfd25bf541c07828d7be42fd69db96a99685e7"
CALENDAR = "e1a7f397217ed9981d748fc4641ac8e7009adde15d19ab816a4c339cfeedc8b4"
SITE = "bc14a02170b5d0a4d73cf1d4f3be27a9f92e843abe76811d4e089941c45e6339"


def verify_binding(policy, selected):
    from database.connection import read_engine
    from investment.facts import select_account, _group, account_limits
    from investment.authorization import read_grant, binding
    with read_engine().connect() as conn:
        conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        group = select_account(_group(conn, policy.owner, policy.pool), selected)
        grant = read_grant(policy.owner, policy.pool)
        require(not grant["enabled"] and binding(conn, policy.owner, group)[1] == grant["binding"]
                and account_limits(conn, group) == policy.limits.model_dump(), "WRONG_EXECUTION_BINDING")


def check_grid(times, start, end):
    require(list(times) == list(range(start*1000, end*1000, 60000)), "MINUTE_GRID")


def validate_counts(counts):
    require(all(type(counts.get(k)) is int for k in COUNTERS)
            and counts["expected"] == counts["klines"] == counts["flow"] == counts["paired"] > 0
            and not any(counts[k] for k in ERRORS), "QUALITY_REJECTED")


def matches(buy, sell, total, sign):
    return (all(math.isfinite(v) for v in (buy, sell, total)) and min(buy, sell) >= 0
            and sign in (-1, 1) and abs(buy + sign*sell - total)
            <= max(1e-8, 8 * 2**-52 * max(buy, sell, abs(total))))


def query(sql):
    from database.clickhouse_connection import get_clickhouse_client
    db = get_clickhouse_client()
    return db.query(sql, settings={"readonly": 1, "max_threads": 4}).result_rows


def check_site():
    require(digest((ROOT/"precision.json").read_bytes()) == PRECISION
            and digest((ROOT/"calendar.json").read_bytes()) == CALENDAR, "REGISTRATION_DRIFT")
    require(digest(str(query("SELECT serverUUID()")[0][0]).encode()) == SITE, "CLICKHOUSE_SITE_CHANGED")
    require(PLAN["clock"] == digest((ROOT/"clock.json").read_bytes()), "CLOCK_DRIFT")
    require(all(digest((ROOT.parent/(name+".json")).read_bytes()) == h
                for name, h in PLAN["calendars"].items()), "PRIOR_CALENDAR_DRIFT")


def selection(table, start, end, *, final=True):
    require(table in COLUMNS and type(start) is type(end) is int and A <= start < end <= B
            and start % 60 == end % 60 == 0, "SOURCE_OR_RANGE_FORBIDDEN")
    return f"""FROM {table} {'FINAL' if final else ''}
        WHERE source='binance' AND symbol='BTC' AND ts>=fromUnixTimestamp({start})
        AND ts<fromUnixTimestamp({end})"""


def fingerprint(table):
    # Original binary64 bit patterns, not a rounded SQL rendering.
    cols = [f"reinterpretAsUInt64({k})" if i < (6 if table == BAR else 5) else k
            for i, k in enumerate(COLUMNS[table])]
    fields = ",".join(["source", "symbol", "toUnixTimestamp64Milli(ts)", "version",
                       "toUnixTimestamp64Milli(ingested_at)", *cols])
    return f"lower(hex(SHA256(toString(tuple({fields})))))"


def metadata(table, start, end):
    closed = "is_closed" if table == BAR else "1"
    return query(f"""SELECT toUnixTimestamp64Milli(ts),version,toUnixTimestamp64Milli(ingested_at),
                    {closed}, {fingerprint(table)} {selection(table,start,end)} ORDER BY ts""")


def conflicts(table):
    # A ReplacingMergeTree FINAL result alone cannot expose a tied competing version.
    columns = ",".join(COLUMNS[table])
    return query(f"""SELECT toUnixTimestamp64Milli(ts),count(),uniqExact(version),
        uniqExact(tuple({columns})),uniqExact(tuple(version,ingested_at,{columns})),
        max(version) {selection(table,A,B,final=False)} GROUP BY ts ORDER BY ts""")


def pair_source():
    return f"""FROM (SELECT ts,source,symbol,{','.join(COLUMNS[BAR])}
            {selection(BAR,A,B)}) AS b
        INNER JOIN (SELECT ts,source,symbol,{','.join(COLUMNS[FLOW])}
            {selection(FLOW,A,B)}) AS f USING (source,symbol,ts)"""


def residual_exceeded(x, y, z, op):
    return (f"abs({x}{op}{y}-{z}) > greatest(1e-8,"
            f"1.7763568394002505e-15 * greatest(abs({x}),abs({y}),abs({z})))")


def quality_flags(*, admitted_only=False):
    scope = "WHERE b.ts != toDateTime('2026-12-26 11:50:00','UTC')" if admitted_only else ""
    return query(f"""SELECT toUnixTimestamp64Milli(b.ts),
        NOT (arrayAll(x->isFinite(x) AND x>0,[open,high,low,close])
            AND low<=least(open,close) AND high>=greatest(open,close)),
        NOT (arrayAll(x->isFinite(x) AND x>=0,[volume,quote_volume,taker_buy_volume,taker_sell_volume,
            taker_buy_notional,taker_sell_notional]) AND isFinite(cvd_delta)),
        {residual_exceeded("taker_buy_volume","taker_sell_volume","volume","+")},
        {residual_exceeded("taker_buy_notional","taker_sell_notional","quote_volume","+")},
        {residual_exceeded("taker_buy_volume","taker_sell_volume","cvd_delta","-")}
        {pair_source()} {scope} ORDER BY b.ts""")


def receipt_issues(t, ver, received, closed):
    # A writer timestamp is not evidence that the database received a complete minute.
    return [name for name, invalid in [
        ("early", received < t+60000), ("invalidVersion", not 0 < ver < 2**64),
        ("openBar", closed != 1), ("offGrid", t % 60000 != 0)] if invalid]


def verify_sources(inventory):
    # Re-check even if a checkout has lost its local row metadata.
    require(inventory == load(ROOT/"quality-rejected.json")["sources"], "FROZEN_SOURCE_CHANGED")


def validate_report(result):
    require(result["totals"]["expected"] == CLOCK["minutes"], "UNEXPECTED_COVERAGE")
    validate_counts(result["totals"])
    for d in result["days"].values():
        validate_counts(d)
    require(result["totals"]["closedPairs"] == CLOCK["minutes"], "INCOMPLETE_CLOSURES")


def collect():
    check_site()
    days = defaultdict(lambda: dict.fromkeys((*COUNTERS, "lateKlines", "lateFlow", "closedKlines",
                                           "closedFlow", "closedPairs"), 0))
    receipts = []
    rejected = set()
    day = lambda ms: iso(ms//1000)[:10]
    for t in range(A, B, 60):
        days[day(t*1000)]["expected"] += 1
    tapes, inventory = {}, {}
    for table, key, late in [(BAR, "klines", "lateKlines"), (FLOW, "flow", "lateFlow")]:
        rows = metadata(table, A, B)
        raw = conflicts(table)
        by_key = {}
        for t, ver, received, closed, proof in rows:
            d = days[day(t)]
            d[key] += 1
            d[late] += int(received > t+120000)
            issues = receipt_issues(t, ver, received, closed)
            for reason in issues:
                d[reason] += 1
            if issues:
                rejected.add(t)
                receipts.append(dict(table=table, minute=iso(t//1000), reasons=issues,
                                     ingestedMinusCloseMs=received-t-60000, versionMinusCloseNs=ver-(t+60000)*1000000,
                                     rowDigest=proof))
            else:
                d["closedKlines" if table == BAR else "closedFlow"] += 1
            d["outside"] += int(not A*1000 <= t < B*1000)
            d["duplicate"] += int(t in by_key)
            require(re.fullmatch("[0-9a-f]{64}", proof), "BAD_ROW_DIGEST")
            by_key[t] = [ver, received, closed, proof]
        for t, n, versions, payloads, variants, latest in raw:
            days[day(t)]["conflict"] += int(payloads != 1 or variants != versions
                                            or t not in by_key or by_key[t][0] != latest)
        require([r[0] for r in raw] == list(by_key), "RAW_FINAL_MISMATCH")
        inventory[key] = dict(physical=sum(r[1] for r in raw), effective=len(rows),
                              multipleVersions=sum(r[2]>1 for r in raw), digest=digest(rows))
        tapes[table] = rows

    verify_sources(inventory)
    flags = quality_flags()
    for t, *errors in flags:
        d = days[day(t)]
        d["paired"] += 1
        d["closedPairs"] += int(t not in rejected)
        for name, error in zip(CHECKS, errors, strict=True):
            d[name] += int(bool(error))
    totals = {k: sum(row[k] for row in days.values()) for k in next(iter(days.values()))}
    # Freeze only timestamps, original versions, receipt times, closure and hashed rows locally.
    PRIVATE.mkdir(mode=0o700, exist_ok=True)
    require(PRIVATE.is_dir() and not PRIVATE.is_symlink() and PRIVATE.stat().st_mode & 0o077 == 0, "PRIVATE_PATH")
    seal(PRIVATE/"metadata.json", tapes)
    (PRIVATE/"metadata.json").chmod(0o600)
    print("Quality totals", totals, flush=True)
    print("Original version inventory", inventory, flush=True)
    for rows in (*tapes.values(), flags):
        check_grid((r[0] for r in rows), A, B)
    from quality_counter import independent
    checked = independent()
    require(checked == {date: [d[k] for k in ("paired", "closedKlines", "closedFlow", "closedPairs", *CHECKS)]
                        for date, d in days.items()},
            "INDEPENDENT_QUALITY_MISMATCH")
    for table in COLUMNS:
        require(metadata(table, A, B) == tapes[table], "VERSION_DRIFT")
    windows = {}
    for w in PLAN["windows"]:
        lo = (stamp(w["start"])-A)//60
        windows[w["start"]] = digest([rows[lo:lo+WINDOW//60] for rows in tapes.values()])
    by_role = {}
    for role in ("development", "holdout", "unselected", "excluded", "coverage"):
        selected = [w for w in PLAN["windows"]+PLAN["edges"] if w["role"] == role]
        minutes = {t for w in selected for t in range(stamp(w["start"])*1000,
                   stamp(w["start"])*1000+w.get("minutes", 240)*60000, 60000)}
        by_role[role] = dict(minutes=len(minutes), invalidReceipts=len(rejected & minutes))
    require(sum(r["minutes"] for r in by_role.values()) == CLOCK["minutes"], "ROLE_COUNT")
    return dict(clock=PLAN["clock"], calendar=CALENDAR, policyVersion=PLAN["policyVersion"],
                precision=PRECISION, sources=inventory, totals=totals, receiptFailures=receipts,
                independent="Deployed receipt predicate, decimal residuals, OHLC, signs and joint key counts match",
                partitions=by_role, days=days, windowDigests=windows)


def main():
    import account_risk
    os.umask(0o077)
    with guarded(PLAN["policyVersion"]) as policy:
        verify_binding(policy, account_risk.verify_paused(policy))
        account_risk.main()
        result = collect()
        account_risk.main()
    try:
        validate_report(result)
    except ValueError as err:
        seal(ROOT/"quality-rejected.json", {"accepted": False, "reason": str(err), **result})
        raise SystemExit("P3.6-01 rejected. See quality-rejected.json.") from None
    seal(ROOT/"quality.json", {"accepted": True, **result})
    print("Reproduced quality record", digest((ROOT/"quality.json").read_bytes()))


if __name__ == "__main__":
    main()
