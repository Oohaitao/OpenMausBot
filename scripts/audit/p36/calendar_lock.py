"""Register UTC partitions before any market read. Only dates and hashes leave this module."""
import re

from guard import ROOT, MANDATES, digest, guarded, iso, load, mandate_file, reading, require, seal, stamp

WINDOW = 4 * 3600
CLOCK = load(ROOT / "clock.json")


def check_clock(c):
    a, b = stamp(c["startInclusive"]), stamp(c["endExclusive"])
    require(c["id"] == "P3.6-01" and c["symbol"] == "BTC" and c["venue"] == "binance"
            and c["tables"] == ["market_klines_1m", "market_flow_1m"]
            and c["minutes"] == 43200 and b-a == 43200*60
            and b == stamp(c["registeredAt"]) // 60 * 60, "INVALID_CLOCK")
    return a, b


def overlap(a, b, x, y):
    return x < b and a < y


def spaced(m):
    return list(range(m)) if m <= 12 else [i * (m-1) // 11 for i in range(12)]


# The evaluator only indexes possible overlap, never parses answers or market values.
# Exclude the entire UTC day for an ambiguous date. Numeric times have minute precision.
DATE = re.compile(rb"(?<!\d)2026-12-(?:0[1-9]|1[0-5])(?!\d)")
EPOCH = re.compile(rb"(?<![0-9A-Za-z.])179\d{7}(?:\d{3}){0,3}(?![0-9A-Za-z])")


def time_index(a, until):
    with reading(mandate_file()) as db:
        head, count = db.execute("SELECT version,receipts FROM head WHERE singleton=1").fetchone()
        meta = db.execute("""SELECT json_extract(value,'$.kind'),json_extract(value,'$.recallSuppressed'),
            json_extract(value,'$.input'),json_extract(value,'$.result')
            FROM receipt JOIN (SELECT pos,max(version) AS version FROM receipt WHERE version<=?
              GROUP BY pos) USING(pos,version)""", (head,)).fetchall()
        require(len(meta) == count, "MISSING_RECEIPTS")
        keys = set()
        for kind, suppressed, x, y in meta:
            if kind in ("tool", "model"):
                require(not suppressed, "UNVERIFIED_EXCLUSION")
                keys.update(k for k in (x, y) if k)
        snapshots = {v for v, in db.execute("SELECT DISTINCT json_extract(value,'$.snapshot') FROM work") if v}
        drills = [v for v, in db.execute("""SELECT json_extract(value,'$.cutoff') FROM
            json_each((SELECT value FROM state WHERE name='drills'))""")]
        require(all(t >= until for t in drills), "EARLIER_DRILL")
    times = set()
    dates = set()
    for key in sorted(keys | snapshots):
        require(re.fullmatch("[a-f0-9]{64}", key), "BAD_METADATA_REF")
        raw = (MANDATES / "objects" / key).read_bytes()
        require(digest(raw) == key, "UNVERIFIED_ORIGINAL")
        for hit in EPOCH.finditer(raw):
            t = int(hit[0][:10])
            if a <= t < until:
                times.add(t//60*60)
        for hit in DATE.finditer(raw):
            day = stamp(hit[0].decode()+"T00:00:00Z")
            if overlap(a, until, day, day+86400):
                dates.add(day)
    return dict(receiptObjects=len(keys), snapshotObjects=len(snapshots), drills=len(drills),
                references=digest(sorted(keys | snapshots)), minutes=sorted(times), days=sorted(dates))


def build():
    a, b = check_clock(CLOCK)
    inputs = {}
    intervals = []

    def prior(name):
        path = ROOT.parent / (name + ".json")
        inputs[name] = digest(path.read_bytes())
        return load(path)

    def exclude(s, end, reason):
        require(type(s) is int and type(end) is int and s < end, "INVALID_EXCLUSION")
        intervals.append((s, end, reason))

    old = prior("p35/partition")
    seen = stamp(old["book"]["earliestLookback"])
    exclude(seen, b, "MANDATE_LOOKBACK_OR_LATER")
    exclude(*map(stamp, old["historicalReserve"]), "P35_RESERVE")
    for w in old["development"]:
        exclude(stamp(w["start"]), stamp(w["end"]) + 60, "P35_DEVELOPMENT")
    for w in prior("p3/round-1")["windows"]:
        exclude(w["start"], w["reviewCutoff"] + 60, "P3_INPUT_OR_REVIEW")
    for group, duration in (("reserve", 2*WINDOW), ("flow", WINDOW)):
        register = prior("p35/" + group + "-clocks")
        require(register["starts"] == prior("p35/" + group + "-1")["starts"], "OLD_BATCH_MISMATCH")
        for t in register["starts"]:
            exclude(t, t+duration, "P35_" + group.upper())
    prospect = prior("p35/prospect-calendar")
    for r in prospect["exclusion"]["ranges"]:
        exclude(r["start"], r["end"]+60, "P35_PREVIOUS_INPUT")
    for w in prospect["grid"]:
        exclude(w["start"], w["end"]+60, "P35_PROSPECT_SEALED")
    previous = time_index(a, seen)
    for t in previous["minutes"]:
        exclude(t, t+60, "PREVIOUS_TIME_TAG")
    for day in previous["days"]:
        exclude(day, day+86400, "PREVIOUS_DATE_TAG")

    first, last = (a+WINDOW-1)//WINDOW*WINDOW, b//WINDOW*WINDOW
    edges = [dict(start=iso(s), endExclusive=iso(e), minutes=(e-s)//60, role="coverage",
                  reasons=["PARTIAL"] + sorted({r for lo, hi, r in intervals if overlap(s, e, lo, hi)}))
             for s, e in [(a, first), (last, b)] if s < e]
    windows, dev, candidates = [], [], []
    for t in range(first, last, WINDOW):
        reasons = sorted({r for lo, hi, r in intervals if overlap(t, t+WINDOW, lo, hi)})
        row = dict(start=iso(t), role="excluded", reasons=reasons)
        windows.append(row)
        if not reasons:
            if len(dev) < 6:
                row["role"] = "development"
                dev.append(row["start"])
            else:
                candidates.append(row)
    require(len(dev) == 6, "INSUFFICIENT_DEVELOPMENT")
    selected = spaced(len(candidates))
    for i, w in enumerate(candidates):
        w.update(role="holdout" if i in selected else "unselected", index=i)
    return dict(clock=digest((ROOT/"clock.json").read_bytes()), calendars=inputs, previous=previous,
                minutesPerWindow=240, warmupMinutes=60, edges=edges, development=dev,
                researchEndExclusive=iso(stamp(dev[-1])+WINDOW), M=len(candidates), N=len(selected),
                holdout=[candidates[i]["start"] for i in selected], windows=windows)


if __name__ == "__main__":
    with guarded() as policy:
        calendar = build()
        calendar["policyVersion"] = policy.version
    seal(ROOT/"calendar.json", calendar)
    print({k: calendar[k] for k in ("development", "M", "N", "holdout", "previous")})
