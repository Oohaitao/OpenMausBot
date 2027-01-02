"""Read-only projection of the active account and the two closed-minute sources."""
from pathlib import Path
from contextvars import ContextVar
from decimal import Decimal as D
import json
import sys

from guard import PRIVATE, ROOT, digest, load, mandate_file, reading, require, stamp, unchanged
from admission import KEY_ONLY
from quality import check_site, BAR, FLOW, COLUMNS, fingerprint, query
from replay import Minute, aggregate
from plans import FEE, SLIPS

HERE = Path(__file__).resolve().parent
REG = load(HERE/"registration.json")
START, END = map(stamp, (REG["startInclusive"], REG["endExclusive"]))
PRODUCT = load(ROOT/"contract.json")["product"]
CADENCE = REG["cadenceSeconds"]


def exclusions():
    require(END == stamp(REG["registeredAt"])//86400*86400 and END-START == 30*86400
            and REG["source"] == [BAR, FLOW] and REG["symbol"] == "BTC" and REG["exchange"] == "binance"
            and stamp(REG["keyOnly"]) == KEY_ONLY and not REG["independent"], "REGISTRATION_DRIFT")
    prior = REG["exclusions"]
    require(all(digest((ROOT.parent/name).read_bytes()) == key for name, key in prior.items()),
            "PRIOR_PARTITION_DRIFT")
    old = load(ROOT/"extension-calendar.json")
    locked = {w["start"] for w in old["windows"] if w["status"] != "ADDITIONAL_DEVELOPMENT"}
    require(len(locked) == 20 and not old["holdoutAuthorized"] and
            set(old["holdout"]+load(ROOT/"calendar.json")["holdout"]) <= locked, "HOLDOUT_DRIFT")
    for t in sorted(map(stamp, locked)):
        yield t, t+14400, "sealed_development_reserve"
    p35 = ROOT.parent/"p35"
    yield *map(stamp, load(p35/"partition.json")["historicalReserve"]), "sealed_historical_reserve"
    for w in load(p35/"prospect-calendar.json")["grid"]:
        yield w["start"], w["end"]+60, "sealed_prospective"
    yield KEY_ONLY, KEY_ONLY+60, "key_only"


BLOCKED = tuple(exclusions())
REG_END = ContextVar("registered_end", default=END)


def allowed(a, b):
    return (type(a) is type(b) is int and START <= a < b <= REG_END.get() and a%60 == b%60 == 0
            and not any(a < y and x < b for x, y, _ in BLOCKED))


def static_profile(policy):
    with reading(mandate_file()) as db:
        raw, = db.execute("SELECT json_extract(value, '$[#-1]') FROM state WHERE name='revisions'").fetchone()
    revision = json.loads(raw)
    p = revision["profile"]
    market = p["market"]
    require(p["memory"] and market["interval"] == CADENCE and market["pool"] == policy.pool
            and market["products"] in ([], [PRODUCT]), "MANDATE_DRIFT")
    # No accounts, balances, holdings, owner identifiers or business events.
    return dict(profile={k:p[k] for k in ("agent","goal","constraints","timezone","style") if p.get(k) is not None},
                products=market["products"], interval=market["interval"], revision=revision["version"],
                risk=policy.limits.model_dump(), version=policy.version, state=unchanged())


def source(table, a, b):
    require(table in (BAR,FLOW) and allowed(a,b), "FORBIDDEN_RANGE")
    closed = "is_closed" if table == BAR else "1"
    return query(f"""SELECT toUnixTimestamp64Milli(ts),version,toUnixTimestamp64Milli(ingested_at),
        {closed},{fingerprint(table)},{','.join(COLUMNS[table])}
        FROM {table} WHERE source='binance' AND symbol='BTC'
        AND ts>=fromUnixTimestamp({a}) AND ts<fromUnixTimestamp({b}) ORDER BY ts""")


def minute(b, f):
    from quality import matches
    require(b[0] == f[0] and b[0]%60000 == 0 and min(b[1],f[1]) > 0 and b[3] == f[3] == 1
            and min(b[2],f[2]) >= b[0]+60000, "INVALID_RECEIPT")
    m = Minute(b[0]//1000, *(D(str(x)) for x in b[5:11]), b[11], *(D(str(x)) for x in f[5:10]),
               b[3], b[1], f[1], b[2], f[2], digest([b[:5],f[:5]]))
    require(allowed(m.t,m.t+60) and 0 < m.low <= min(m.open,m.close) <= max(m.open,m.close) <= m.high
            and min(m.trades,m.volume,m.quote,m.buy,m.sell,m.buy_quote,m.sell_quote) >= 0
            and all(x.is_finite() for x in (m.open,m.high,m.low,m.close,m.volume,m.quote,m.buy,m.sell,
                                             m.buy_quote,m.sell_quote,m.delta))
            and all(matches(float(x),float(y),float(z),sign) for x,y,z,sign in (
                (m.buy,m.sell,m.volume,1),(m.buy_quote,m.sell_quote,m.quote,1),(m.buy,m.sell,m.delta,-1))),
            "INVALID_MINUTE")
    return m


def history(a,b):
    require(allowed(a,b), "FORBIDDEN_RANGE")
    pairs = tuple(minute(k,f) for k,f in zip(source(BAR,a,b),source(FLOW,a,b),strict=True))
    require([p.t for p in pairs] == list(range(a,b,60)), "GAP_OR_DUPLICATE")
    return pairs


def bars(visible, now, period, count):
    require(type(period) is type(count) is int and 60 <= period <= 86400 and period%60 == 0
            and 0 < count <= 2000 and now%60 == 0, "INVALID_PERIOD_OR_LOOKBACK")
    if not visible:
        return []
    require(visible[-1].t+60 == now and visible[0].t+len(visible)*60 == now, "CUTOFF_MISMATCH")
    last = now//period*period
    start = max(last-count*period,(visible[0].t+period-1)//period*period)
    result = []
    for t in range(start,last,period):
        offset = (t-visible[0].t)//60
        rows = visible[offset:offset+period//60]
        require(allowed(t,t+period) and len(rows)*60 == period and
                all(m.t == t+i*60 for i,m in enumerate(rows)) and t+period <= now,"UNAVAILABLE_BAR")
        k,f = aggregate(rows,BAR),aggregate(rows,FLOW)
        volume = float(k["volume"])
        result.append(dict(t=t, close_at=t+period, available_at=t+period, flow_available_at=t+period,
                           source="binance",sources=["binance"],quote_unit="USDT",
                           o=float(k["open"]),h=float(k["high"]),l=float(k["low"]),c=float(k["close"]),
                           v=volume,q=float(k["quote"]),taker_buy_volume=float(f["buy"]),
                           taker_sell_volume=float(f["sell"]),taker_buy_ratio=float(f["buy"])/volume if volume else None,
                           delta=float(f["delta"]),buy_quote=float(f["buy_quote"]),sell_quote=float(f["sell_quote"])))
    return result


def market(visible,now):
    latest = bars(visible,now,60,1)
    return dict(asOf=now,start=visible[0].t if visible else now,source=PRODUCT,
                reconstruction="closed minutes; not proof of real-time delivery",
                last=latest[0] if latest else None,recent=bars(visible,now,CADENCE,4))


def market_tool(visible,now,job,interval=CADENCE,lookback=200):
    op = job["kind"]
    require(op in ("evidence","fields","study","discover"), "UNKNOWN_TOOL")
    if op=="discover":
        return dict(products=[PRODUCT] if not job.get("offset") else [],as_of=now)
    require(not job.get("source") and not job.get("sourceMode") and not job.get("factorHistory")
            and job.get("products",[job.get("product")]) == [PRODUCT] and job.get("group","bars") == "bars"
            and job.get("include",["bars"]) in (["bars"],[]) and
            all(0 <= job.get(field,now) <= now for field in ("start","end","availableAfter")), "UNAVAILABLE_SCOPE")
    span = job.get("interval",interval)
    n = job.get("lookback",lookback)
    data = bars(visible,now,span,n)
    if op == "evidence" or not data:
        return dict(as_of=now,product=PRODUCT,interval=span,requested=n,returned=len(data),
                    status="AVAILABLE" if data else "NO_VISIBLE_ROWS",bars=data)
    from investment.api import FieldQuery, Study
    from investment.program import query_fields
    from investment.research import study
    product = dict(id=PRODUCT,base="BTC",symbol="BTCUSDT",market="CRYPTO",venue="binance",
                   kind="PERPETUAL",currency="USDT")
    snapshot = dict(as_of=now,id=digest(data),scope=dict(interval=span,products=[PRODUCT],include=["bars"],
                    lookback=n,feeBps=float(FEE*10000),slippageBps=float(SLIPS[0]*10000)),
                    instruments=[dict(product=product,data={"bars":data},gaps=n-len(data),requested=n,
                                      units={"time":"UTC seconds","volume":"BTC","price":"USDT"})])
    if op == "fields":
        return query_fields(snapshot, FieldQuery(snapshot=snapshot,**job))
    require(job["horizon"]<=2000,"INVALID_HORIZON")
    return study(snapshot,Study(snapshot=snapshot,**job))


# The first admission check may revisit only these two already used sources.
def admission(task):
    from guard import guarded
    with guarded() as policy:
        check_site()
        frame = static_profile(policy)
        if task["kind"]=="guard":
            return frame
        now = task["now"]
        require(now in (START+17*3600,START+86400), "ADMISSION_CUTOFF")
        a = START+16*3600
        visible = history(a,now)
        archive = load(PRIVATE/"metadata.json")
        report = load(ROOT/"quality-rejected.json")["sources"]
        from quality import A
        i=(a-A)//60
        for table, name in [(BAR,"klines"),(FLOW,"flow")]:
            require(digest(archive[table]) == report[name]["digest"], "ARCHIVE_CHANGED")
        require([m.proof for m in visible] == [digest([archive[BAR][j],archive[FLOW][j]])
                for j in range(i,i+len(visible))], "SOURCE_CHANGED")
        if task["kind"]=="frame":
            return dict(frame,market=market(visible,now),end=START+86400,proof=digest([m.proof for m in visible]))
        require(task["kind"]=="tool","UNKNOWN_REQUEST")
        return market_tool(visible,now,task["job"])


if __name__=="__main__":
    try:
        print(json.dumps(admission(json.load(sys.stdin)),allow_nan=False,separators=(",",":")))
    except ValueError as error:
        code=str(error)
        raise SystemExit(code if code.isidentifier() and code.isupper() else "DENIED_INPUT") from None
