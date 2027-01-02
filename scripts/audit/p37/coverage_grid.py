"""Inventory first, then fingerprint only permitted closed minutes. No data cache."""
from collections import Counter
from contextlib import contextmanager
from itertools import groupby
import time

from access import BLOCKED, CADENCE, END, HERE, REG_END, START, allowed, history, static_profile
from guard import digest, guarded, iso, load, require, stamp
from quality import BAR, FLOW, check_grid, check_site, query

DAY = 86400
INITIAL = HERE/"registration.json"
INCREMENT = HERE/"increment-1.json"
THROUGH = stamp(load(INCREMENT)["endExclusive"])
GRID = HERE/"coverage.json"


def additions(last, now):
    require(type(last) is int and last%DAY == 0, "INVALID_CURSOR")
    return list(range(last, int(now)//DAY*DAY, DAY))


@contextmanager
def registered():
    inc = load(INCREMENT)
    require(inc["prior"] == digest(INITIAL.read_bytes()) and stamp(inc["startInclusive"]) == END and
            stamp(inc["registeredAt"]) <= time.time() and
            additions(END,stamp(inc["registeredAt"])) == list(range(END,THROUGH,DAY)), "INVALID_EXTENSION")
    token = REG_END.set(THROUGH)
    try:
        yield
    finally:
        REG_END.reset(token)


def periods(day, seconds=CADENCE):
    require(day%DAY == 0 and type(seconds) is int and seconds > 0 and seconds%60 == 0, "INVALID_CADENCE")
    for t in range(day,day+DAY,seconds):
        yield t, min(t+seconds,day+DAY)


def excluded(t):
    return next((key for a,b,key in BLOCKED if a <= t < b), None)


def spans(start, end):
    for key, items in groupby(range(start,end,60),excluded):
        a = next(items)
        yield a, a+60*(1+sum(1 for _ in items)), key


def inventory(start,end):
    rows = []
    for name in (BAR,FLOW):
        # No payload, metadata, or derived market values for any excluded key.
        keys = query(f"""SELECT toUnixTimestamp64Milli(ts) FROM {name}
            WHERE source='binance' AND symbol='BTC' AND ts>=fromUnixTimestamp({start})
            AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
        check_grid((row[0] for row in keys), start,end)
        rows.append(digest(keys))
    require(rows[0]==rows[1], "KEY_MISMATCH")
    return dict(start=iso(start),endExclusive=iso(end),minutes=(end-start)//60,bothSources=rows[0])


def segments(day):
    require(START <= day < REG_END.get() and day%DAY == 0,"UNREGISTERED_DAY")
    return [(a,b) for a,b,key in spans(day,day+DAY) if not key]


def versions(rows):
    return digest([row.proof for row in rows])


def inspect(day):
    available={}
    exclusions=[]
    for a,b,key in spans(day,day+DAY):
        if key:
            exclusions.append([iso(a),iso(b),key])
        else:
            require(allowed(a,b), "FORBIDDEN_INTERVAL")
            available.update((r.t,r) for r in history(a,b))
    counts=Counter()
    patrols=[]
    for a,b in periods(day):
        closed=0
        proof=[]
        for t in range(a,b,60):
            key=excluded(t)
            require((t in available)==(key is None),"COVERAGE_ERROR")
            counts[key or "available"]+=1
            closed+=key is None
            proof.append(key or available[t].proof)
        patrols.append([a,b,closed,digest(proof)])
    require(sum(counts.values())==1440 and len(patrols)>1,"DAY_INCOMPLETE")
    # Each quarter-hour carries its own digest of ordered data versions or exclusion codes.
    return dict(day=iso(day),coverage=counts,excluded=exclusions,patrols=len(patrols),
                grid=digest(patrols),minutesPerPatrol=[r[2] for r in patrols],
                availableVersion=versions(available.values()),
                ingestedAfterNextMinute=sum(row.late for row in available.values()),
                atClose=sum(max(row.bar_at,row.flow_at)==(row.t+60)*1000 for row in available.values()))


def check_rows(day,rows):
    item=load(GRID)["days"][(day-START)//DAY]
    require(item["day"]==iso(day) and item["availableVersion"]==versions(rows)
            and [r.t for r in rows]==[t for a,b in segments(day) for t in range(a,b,60)],"SOURCE_CHANGED")


def verify():
    with guarded() as policy, registered():
        check_site()
        binding = static_profile(policy)
        require(binding["interval"]==CADENCE,"CADENCE_CHANGED")
        initial,delta=inventory(START,END),inventory(END,THROUGH)
        days=[inspect(day) for day in range(START,THROUGH,DAY)]
        require(len(days[:30])==30 and initial["minutes"]==43200,"INVALID_BASELINE")
        grid=dict(base=initial,increment=delta,registration=digest(INITIAL.read_bytes()),
                  append=digest(INCREMENT.read_bytes()),policy=policy.version,cadenceSeconds=CADENCE,
                  market="Binance BTC UTC",source=[BAR,FLOW],visibility="closed-minute reconstruction only",
                  convention="UTC start inclusive, end exclusive. Counts are ordered by patrol from 00:00.",days=days)
    return grid


if __name__=="__main__":
    import json
    result=verify()
    # Keep the 96 integers on one line, with one immutable record per exchange date.
    out=json.dumps({k:v for k,v in result.items() if k!="days"},indent=2)[:-2]+',\n  "days": [\n'
    out+=',\n'.join('    '+json.dumps(day,separators=(',',':')) for day in result["days"])+'\n  ]\n}\n'
    if GRID.exists():
        require(GRID.read_text()==out,"FROZEN_GRID_DRIFT")
    else:
        with GRID.open("x") as f:
            f.write(out)
    require(load(GRID)==result,"GRID_SERIALIZATION")
    for rows in (result["days"][:30],result["days"][30:]):
        total=sum((Counter(row["coverage"]) for row in rows),Counter())
        print(len(rows),sum(row["patrols"] for row in rows),total,
              sum(row["ingestedAfterNextMinute"] for row in rows),
              sum(row["atClose"] for row in rows))
