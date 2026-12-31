"""P3.5-06. Session selection reads clocks only. No December prices or answers here."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from hashlib import sha256
from io import BytesIO
import json
import math
import statistics
import sys
import time
from zipfile import ZipFile

import numpy as np
import requests

from inventory import get_clickhouse_client, query, iso
from verify import stamp, private, load, digest, root, verify

PROMOTION = "f336ebe87df2b8961ea008cb2d805f1b1005c36af9a8a6d548903f91271b3509"
LOCATION = "https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/1m/"
GRID = 480 * 60
USED = 430 * 60


def dates(pool):
    if pool == "context":
        return [f"{y}-{m:02}" for y in (2024, 2025) for m in range(1, 13)]
    verify(pool == "external", "unregistered archive")
    return [f"2026-{m:02}" for m in range(1, 11)]


def schedule():
    file = root / "promotion.json"
    verify(digest(file) == PROMOTION, "changed criteria")
    rules = load(file)
    verify(rules["partition"] == digest(root/"partition.json"), "changed reserve")
    start, end = map(stamp, rules["protectedInterval"])
    return list(range(start, end, GRID))


def independent(starts):
    return all(b > a + USED for a, b in zip(starts, starts[1:]))


def split(n):
    verify(n >= 3, "missing time block")
    return [i*3//n for i in range(n)]


def eligible(t, seen):
    return t in schedule() and all(i in seen for i in range(t, t+USED, 60))


def choose(seen):
    return [s for s in schedule() if eligible(s, seen)]


def clocks():
    left, right = schedule()[0], schedule()[-1]+GRID
    db = get_clickhouse_client()
    rows=query(db, f"""SELECT toUnixTimestamp(ts),toUnixTimestamp64Milli(last_observed_at),
        toUnixTimestamp64Milli(ingested_at),toString(version),sample_count
        FROM market_orderbook_1m FINAL WHERE symbol='BTC' AND source='binance'
          AND ts>=fromUnixTimestamp({left}) AND ts<fromUnixTimestamp({right}) ORDER BY ts""")
    seen={t for t,u,v,version,n in rows if n==1 and t*1000<=u<(t+60)*1000 and
          u<=v<=u+60000 and max(v,(int(version)+999999)//1000000)<=(t+120)*1000 and int(version)>0}
    starts=choose(seen)
    verify(independent(starts), "overlap")
    result=[]
    for s in schedule():
        absent=[i for i in range(430) if s+i*60 not in seen]
        result.append(dict(start=iso(s),missing=len(absent),firstGapMinute=absent[0] if absent else None,
                           include=s in starts))
    return dict(utc=iso(time.time()),prior=PROMOTION,source="Binance BTCUSDT perpetual",
                clockSignature=sha256(json.dumps(rows,separators=(",",":")).encode()).hexdigest(),
                calendar=result,starts=starts,blocks=split(len(starts)),
                rule="Every UTC 8h slot wholly within the reserve. Require 430 consecutive timely single-sample book clocks, 180 input minutes, 240 outcome minutes and ten exit/receipt minutes. Check no price, size, direction, label, signal, return or answer here. No replacement or padding after selection.")


def request(url):
    r=requests.get(url,timeout=45,allow_redirects=False)
    verify(r.status_code==200, "archive HTTP "+str(r.status_code))
    return r.content, int(parsedate_to_datetime(r.headers["Last-Modified"]).timestamp())


def raw(month, external):
    verify(month in dates("external" if external else "context"), "out-of-range month")
    if external:
        # The held-out robustness audit is post-seal only.
        verify((private/"reserve-1-completed.json").exists(),"sealed decisions required")
    label=f"BTCUSDT-1m-{month}.zip"
    target=private/label
    index=private/(label+".proof")
    if not index.exists():
        verify(not target.exists(), "partial archive")
        data,modified=request(LOCATION+label)
        body,verified=request(LOCATION+label+".CHECKSUM")
        parts=body.decode("ascii").split()
        verify(parts==[sha256(data).hexdigest(),label], "publisher checksum")
        proof=dict(file=label,sha256=parts[0],modified=iso(modified),checksumModified=iso(verified),
                   retrieved=iso(time.time()))
        with target.open("xb") as f:
            f.write(data)
        with index.open("x") as f:
            json.dump(proof,f)
    proof=load(index)
    data=target.read_bytes()
    verify(proof["file"]==label and sha256(data).hexdigest()==proof["sha256"], "archive changed")
    if not external:
        verify(max(stamp(proof[k]) for k in ("modified","checksumModified"))<stamp("2026-11-25T00:00Z"),
               "not available before calibration")
    return data,proof


def monthly(month, external):
    data, proof=raw(month,external)
    with ZipFile(BytesIO(data)) as z:
        name=proof["file"][:-4]+".csv"
        verify(z.namelist()==[name], "archive members")
        with z.open(name) as f:
            verify(f.readline().decode("ascii").strip().split(",")[:7]==
                   ["open_time","open","high","low","close","volume","close_time"],"archive header")
            a=np.loadtxt(f,delimiter=",",usecols=(0,1,2,3,4,5,6))
    y,m=map(int,month.split("-"))
    first=int(datetime(y,m,1,tzinfo=timezone.utc).timestamp())
    stop=int(datetime(y+(m==12),m%12+1,1,tzinfo=timezone.utc).timestamp())
    verify(np.isfinite(a).all() and np.array_equal(a[:,0],np.arange(first,stop,60)*1000)
           and np.array_equal(a[:,6],a[:,0]+59999) and np.all(a[:,3]>0) and np.all(a[:,5]>=0)
           and np.all(a[:,2]>=np.maximum(a[:,1],a[:,4])) and np.all(a[:,3]<=np.minimum(a[:,1],a[:,4])),
           "invalid minute grid")
    return proof,[sample(row) for row in a[:,4].reshape(-1,480).tolist()]


def bp(x,ref):
    return (x/ref-1)*10000


def past_stats(path):
    verify(len(path)==180 and all(x>0 and math.isfinite(x) for x in path),"bad prefix")
    change=bp(path[-1],path[0])
    rms=math.sqrt(math.fsum(bp(b,a)**2 for a,b in zip(path,path[1:])))
    direction="up" if change>50 else "down" if change < -50 else "range"
    return direction+("_fast" if rms>=80 else "_slow")


def sample(prices):
    verify(len(prices)==480 and all(x>0 and math.isfinite(x) for x in prices),"bad archive")
    past=prices[:180]
    future=prices[180:420]
    return {"state":past_stats(past),"end":bp(future[-1],past[-1]),
            "up":bp(max(future),past[-1]),"down":-bp(min(future),past[-1])}


def profiles(rows):
    cells=defaultdict(list)
    for row in rows:
        cells[row["state"]].append(row)
    return {state:dict(n=len(group),positive=sum(r["end"]>0 for r in group),
        endMean=round(statistics.mean(r["end"] for r in group),4),
        **{k:[round(float(v),4) for v in np.percentile([r[k] for r in group],[25,50,75])]
           for k in ("end","up","down")}) for state,group in sorted(cells.items())}


def pack(table,state):
    item=table[state]
    return {**item,"state":state}


def archive(external=False):
    months=dates("external" if external else "context")
    with ThreadPoolExecutor(max_workers=3) as pool:
        info=list(pool.map(lambda m:monthly(m,external),months))
    allrows=[r for _,rows in info for r in rows]
    data=dict(source=LOCATION,checked=[r for r,_ in info],sessions=len(allrows),
              definition="UTC 8h blocks. Past 180 minute closes: change above 50bp, below -50bp or range, root sum of squared one-minute changes at least 80bp for fast. Next 240 close prices: terminal change and maximum excursions up/down in bp from last input. Quartiles, not fills or annualized probabilities.",
              cells=profiles(allrows))
    if external:
        prior=load(root/"past-market.json")
        data["prior"]=digest(root/"past-market.json")
        data["quarters"]={}
        for quarter in range(4):
            group=[r for _,rows in info[3*quarter:3*quarter+3] for r in rows]
            data["quarters"][str(quarter+1)]=profiles(group)
        data["coverage"]={}
        for state,c in prior["cells"].items():
            group=[x for x in allrows if x["state"]==state]
            data["coverage"][state]=dict(n=len(group),**{k:sum(c[k][0]<=x[k]<=c[k][2] for x in group)
                                                        for k in ("end","up","down")})
    return data


if __name__=="__main__":
    options={"--clocks":clocks,"--context":archive,"--external":lambda:archive(True)}
    verify(len(sys.argv)==2 and sys.argv[1] in options, "unknown mode")
    print(json.dumps(options[sys.argv[1]](),indent=2,allow_nan=False))
