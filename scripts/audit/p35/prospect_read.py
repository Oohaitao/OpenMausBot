"""Time-ordered BTC facts for the original objective. No command accepts a raw time or product."""
from hashlib import sha256
import json
import math
import sys
import time

from feed import bounds, derivatives, get_clickhouse_client, minute_rows, query, book
from reserve import PROMOTION, digest, stamp, load, root, private, verify
from investment.scenario import Sample, bucket, GROUPS

NAME = "prospect-1"
CLOCK = "124d8e0cfc0931c1cc69643e0ed6a5cbbe8b9d655cf84c4e2f6a2e2598e13243"


def development():
    a,t,_ = bounds("W11",0)
    start,end = t-10800,t+2700
    verify(a<start and end<bounds("W11",3)[-1], "development range")
    return dict(i=0,start=start,cuts=[start+60*m for m in (76,121,166)],exit=end-540,end=end)


def access(name,i,j,now=None):
    verify(type(i)==int and type(j)==int and 0<=i<3 and 0<=j<3,"unregistered cut")
    if name=="development":
        verify(i==0,"development only")
        return development()
    schedule = root/"prospect-calendar.json"
    verify(name in (NAME,NAME+"-v1") and digest(schedule)==CLOCK,"unknown calendar")
    grid=load(schedule)["grid"]
    s=grid[i]
    current=min(time.time(),now if now is not None else time.time())
    verify(current>=s["cuts"][j],"cutoff has not passed")
    filing,opened=root/(name+".json"),private/(name+"-start.json")
    verify(filing.exists() and opened.exists(),"not registered")
    meta,receipt=load(filing),load(opened)
    verify(meta["grid"]==grid and meta["name"]==name and meta["files"]["prospect-calendar.json"]==CLOCK
           and meta["files"]["promotion.json"]==digest(root/"promotion.json")==PROMOTION
           and digest(filing)==receipt["digest"] and stamp(meta["registered"])*1000<receipt["at"]
           and meta["files"]["prospect_read.py"]==digest(root/"prospect_read.py"),"different registration")
    for p in range(3*i+j):
        k,h=divmod(p,3)
        stage=load(private/f"{name}-{k}-{h}.closed")
        verify(stage["index"]==p and stage["cut"]==grid[k]["cuts"][h] and
               all(digest(private/f"{name}-{k}-{h}-{arm}.seal")==v for arm,v in stage["seals"].items()),
               "earlier decisions not frozen")
    return s


def signature(x):
    return sha256(json.dumps(x,separators=(",",":"),allow_nan=False,default=str).encode()).hexdigest()


def view(db,start,end,cut):
    verify(start%180==0 and end%180==0 and 0<end-start<=18000 and end<=cut, "invalid sampling")
    return tuple(minute_rows(db,k,start,end,cut) for k in ("klines","flow"))


def candles(ks,fs,period,cut):
    n=period//60
    verify(period in (180,900) and len(ks)==len(fs)>0 and len(ks)%n==0 and ks[0][0]%(period*1000)==0,
           "off grid or incomplete")
    def available(r):
        return max((r[1]+999)//1000,(int(r[2])+999999999)//1000000000)
    for i,(p,f) in enumerate(zip(ks,fs,strict=True)):
        verify(p[0]==f[0]==ks[0][0]+60000*i and p[-1]==1 and
               all(r[0]+60000<=r[1] and 0<int(r[2]) and available(r)<=cut for r in (p,f)),
               "missing or late version")
    rows=[]
    for i in range(0,len(ks),n):
        a,b=ks[i:i+n],fs[i:i+n]
        v,q,buy,sell=(math.fsum(r[j] for r in items) for items,j in ((a,7),(a,8),(b,3),(b,4)))
        verify(v>0 and math.isclose(buy+sell,v,rel_tol=1e-9,abs_tol=1e-8),"inconsistent trade totals")
        t=a[0][0]//1000
        rows.append(dict(t=t,close_at=t+period,o=a[0][3],h=max(p[4] for p in a),l=min(p[5] for p in a),
                         c=a[-1][6],v=v,q=q,taker_buy_volume=buy,taker_sell_volume=sell,taker_buy_ratio=buy/v,
                         source="binance",sources=["binance"],quote_unit="USDT",session="CONTINUOUS",
                         available_at=max(map(available,a)),flow_available_at=max(map(available,b))))
    return rows


def market_quotes(db,start,end,cut):
    verify(start<end<=cut,"invalid quote range")
    values=book(db,start,end,cut)
    rows=query(db,f"""SELECT toUnixTimestamp(ts),toUnixTimestamp64Milli(last_observed_at)
        FROM market_orderbook_1m FINAL WHERE source='binance' AND symbol='BTC'
        AND ts>=fromUnixTimestamp({start}) AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
    out=[]
    for k,t in rows:
        if k not in values or values[k][5]!=1:
            continue
        bid,ask,bd,ad,lag,_,ms=values[k]
        verify(k*1000<=t<(k+60)*1000 and t+lag<=ms<=cut*1000 and
               (not out or out[-1].observed_ms//60000<t//60000),"invalid book")
        out.append(Sample(observed_ms=t,visible_ms=ms,bid=bid,ask=ask,
                          bid_depth=round(bd,8),ask_depth=round(ad,8)))
    return out


def price_rows(bars):
    return [[p["close_at"],max(p["available_at"],p["flow_available_at"]),p["o"],p["h"],p["l"],p["c"],
             round(p["v"],6),round(p["taker_buy_ratio"],5),
             round(p["v"]*20/math.fsum(q["v"] for q in bars[i-20:i]),5) if i>=20 else None,
             round(p["q"]/p["v"],2)] for i,p in enumerate(bars)]


def preview(db,s,j):
    start,cut=s["start"],s["cuts"][j]
    end=cut-60
    data=view(db,start,end,cut)
    short,slow=(candles(*data,k,cut) for k in (180,900))
    qs=market_quotes(db,end-960,end,cut)
    verify(qs and qs[-1].observed_ms//60000*60==end-60,"missing latest quote")
    last=qs[-1]
    levels=derivatives(db,start,end,cut)
    verify(all(not p or start<=p["t"]<=p["available"]<=cut for p in levels),"bad derivatives clock")
    name=bucket(qs)
    costs=[round(10+2*float(v),3) for v in GROUPS[name][:2]]
    facts=dict(cut=cut,activate=cut+120,exit=s["exit"],expiry=min(s["exit"],cut+2640),
               three=price_rows(short),fifteen=price_rows(slow),metrics=levels,
               quote=dict(observed=last.observed_ms,visible=last.visible_ms,bid=float(last.bid),ask=float(last.ask),
                          depthBid=float(last.bid_depth),depthAsk=float(last.ask_depth)),
               costAtCurrentDepth=costs,bucket=name,
               recentBook=[[q.observed_ms,q.visible_ms,float(q.mid),
                   round(float((q.bid_depth-q.ask_depth)/(q.bid_depth+q.ask_depth)),4)] for q in qs])
    return dict(facts=facts,prefix=signature([*data,levels,[q.model_dump(mode="json") for q in qs]]))


if __name__=="__main__":
    verify(len(sys.argv)==4,"explicit registered cut required")
    name,i,j=sys.argv[1],int(sys.argv[2]),int(sys.argv[3])
    s=access(name,i,j)
    print(json.dumps(preview(get_clickhouse_client(),s,j),allow_nan=False,separators=(",",":")))
