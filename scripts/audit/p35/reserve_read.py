"""Only the decision prefix. No original answer, withheld return, later memory or strategy."""
from decimal import Decimal as D
from hashlib import sha256
import json
import math
import sys

from feed import get_clickhouse_client, derivatives
from reserve import (PROMOTION, past_stats, pack, private, verify, root, load, digest,
                     stamp, independent)
from scenario_review import quotes

NAME="reserve-1"
BOOK="bc98444db401750eff6a927cf708f10b9d54b53e6249ef0530bb500bdfe10a78"
PRIOR="fd6a199121625ba696ded04982da1a9f244094a41ed82a91105c9a5d5a86e3d7"


def validate_files():
    verify(digest(root/"reserve-clocks.json")==BOOK and digest(root/"past-market.json")==PRIOR
           and digest(root/"promotion.json")==PROMOTION,"inputs changed")
    grid=load(root/"reserve-clocks.json")
    starts=grid["starts"]
    verify(independent(starts) and len(starts)==12 and
           starts==[stamp(s["start"]) for s in grid["calendar"] if s["include"] and not s["missing"]],
           "invalid roster")
    return starts


def permitted(index,run=NAME):
    verify(run in (NAME,"reserve-1-v1") and 0<=index<12,"invalid index")
    starts=validate_files()
    f=root/(run+".json")
    receipt=load(private/(run+"-start.json"))
    reg=load(f)
    verify(reg["name"]==run and reg["starts"]==starts and receipt["digest"]==digest(f)
           and stamp(reg["registered"])*1000<receipt["at"], "missing registration")
    if index:
        for arm in (["V1"] if run.endswith("-v1") else ["V0","V2"]):
            verify((private/f"{run}-{index-1:02}-{arm}.seal").exists(),"gap in ordered seals")
    return starts[index]


def price_summary(qs,start):
    # These extrema are of sampled mids only, not market candle highs and lows.
    verify(len(qs)==180 and all(q.observed_ms//60000*60==start+i*60 and
           q.visible_ms<=(start+180*60)*1000 for i,q in enumerate(qs)), "incomplete observed prefix")
    values=[]
    for j in range(0,180,15):
        part=qs[j:j+15]
        mids=[q.mid for q in part]
        depth=sum((q.bid_depth-q.ask_depth)/(q.bid_depth+q.ask_depth) for q in part)/D(15)
        values.append([start+(j+15)*60,*map(float,[mids[0],max(mids),min(mids),mids[-1]]),round(float(depth),4)])
    return values


def frame(db,start):
    cutoff=start+180*60
    qs=quotes(db,start,cutoff)
    rows=price_summary(qs,start)
    metrics=derivatives(db,start,cutoff,cutoff)
    verify(all(not x or start<=x["t"]<=x["available"]<=cutoff for x in metrics),"late metric")
    now=qs[-1]
    prices=[float(q.mid) for q in qs]
    state=past_stats(prices)
    history=load(root/"past-market.json")
    verify(len(history["checked"])==24 and all(stamp(x[k])<start for x in history["checked"]
             for k in ("modified","checksumModified")), "late reference")
    serial=[q.model_dump(mode="json") for q in qs]
    evidence={"symbol":"Binance BTCUSDT perpetual","asOf":cutoff,
        "series":"15m bins of single minute quotes. UTC end, first/max/min/last sampled mid, mean five-level depth imbalance. Not candles, trades or buyer fraction.",
        "rows":rows,"recentMid":[round(x,4) for x in prices[-15:]],
        "quote":{"observedMs":now.observed_ms,"availableMs":now.visible_ms,"bid":float(now.bid),"ask":float(now.ask),
                 "fiveBidBTC":float(now.bid_depth),"fiveAskBTC":float(now.ask_depth)},
        "lastSixCloseMinuteMetrics":metrics,
        "limits":"Null = not visible. No verified trades, volume, order queue or news. Funding indicative. OI does not identify positioning direction."}
    return dict(evidence=evidence,history=pack(history["cells"],state),
                prefix=sha256(json.dumps([serial,metrics],separators=(",",":")).encode()).hexdigest(),
                rms=round(math.sqrt(math.fsum(((b/a-1)*10000)**2 for a,b in zip(prices,prices[1:]))),6))


if __name__=="__main__":
    verify(len(sys.argv)==3 and sys.argv[1] in (NAME,NAME+"-v1"),"explicit registered prefix only")
    start=permitted(int(sys.argv[2]),sys.argv[1])
    print(json.dumps(frame(get_clickhouse_client(),start),allow_nan=False,separators=(",",":")))
