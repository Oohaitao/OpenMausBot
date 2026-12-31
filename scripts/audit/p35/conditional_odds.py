"""Conditional trade geometry from previously published, disjoint Binance 4h sessions.

Minute closes represent reference prices only. No queue, depth, real fill or profit claim.
The archive never includes a studied episode. Both time slices of an episode stay together.
"""
from datetime import datetime, timezone
from decimal import Decimal as D
from hashlib import sha256
from io import BytesIO
import json
import math
from zipfile import ZipFile

import numpy as np

from reserve import raw, dates, verify, stamp, root, private, digest, load
from flow_windows import BEG


def months():
    return dates("context")+dates("external")


def read_grid(month,data,proof):
    with ZipFile(BytesIO(data)) as z:
        name=proof["file"][:-4]+".csv"
        verify(z.namelist()==[name],"archive member")
        with z.open(name) as f:
            verify(f.readline().decode("ascii").strip().split(",")[:11]==
                   ["open_time","open","high","low","close","volume","close_time",
                    "quote_volume","count","taker_buy_volume","taker_buy_quote_volume"],"header")
            rows=np.loadtxt(f,delimiter=",",usecols=(0,1,2,3,4,5,6,7,9))
    y,m=map(int,month.split("-"))
    first=int(datetime(y,m,1,tzinfo=timezone.utc).timestamp())
    end=int(datetime(y+(m==12),m%12+1,1,tzinfo=timezone.utc).timestamp())
    ts,o,h,l,c,v,finish,usd,buy=rows.T
    verify(np.isfinite(rows).all() and np.array_equal(ts,np.arange(first,end,60)*1000)
           and np.all(finish==ts+59999) and np.all(l>0) and np.all(h>=np.maximum(o,c))
           and np.all(l<=np.minimum(o,c)) and np.all((0<=buy)&(buy<=v)) and np.all(usd>=0),
           "invalid bars")
    avg=np.divide(usd,v,out=np.zeros_like(v),where=v>0)
    verify(np.all((v==0)|((l-.01<=avg)&(avg<=h+.01))),"invalid VWAP")
    return np.stack([avg,h,l,v,buy,c],axis=-1).reshape(-1,240,6)


def calendar_group(allowed):
    bins=[]
    for m in allowed:
        verify(m in months(),"outside training archive")
        b,p=raw(m,m.startswith("2026"))
        verify(max(stamp(p[k]) for k in ("modified","checksumModified"))<BEG,"unavailable edition")
        rows=read_grid(m,b,p)
        bins.append(rows[(rows[:,:,3]>0).all(axis=1)])
    return np.concatenate(bins)


def layout(prefix):
    verify(prefix.shape==(90,6) and np.isfinite(prefix[:,:5]).all()
           and (prefix[:,:4]>0).all() and (prefix[:,4]>=0).all() and (prefix[:,4]<=prefix[:,3]).all(),
           "bad observed prefix")
    p,h,l,v,b,_=prefix.T
    low,high=l.min(),h.max()
    return dict(rv=round(float(np.linalg.norm(np.diff(np.log(p))))*10000,4),
                change90=round(10000*float(p[-1]/p[0]-1),4),
                change15=round(10000*float(p[-1]/p[-16]-1),4),
                location=round(float((p[-1]-low)/max(.1,high-low)),4),
                relativeVolume=round(float(5*v[-15:].sum()/v[:-15].sum()),4),
                buyer15=round(float(b[-15:].sum()/v[-15:].sum()),4),
                high30=float(h[-30:].max()),low30=float(l[-30:].min()))


def vector(r):
    # Fixed scales, no fitting to the test cases. Use volume ratio, not the absolute level.
    return [math.log(max(5,r["rv"]))/.5,r["change90"]/55,r["change15"]/25,
            r["location"]/.35,math.log(max(.01,r["relativeVolume"]))/.8,(r["buyer15"]-.5)/.1]


def curves(rows,step):
    verify(step in (0,1),"outside review")
    j=90+30*step
    features=np.array([vector(layout(r[j-90:j])) for r in rows])
    # Normalize to final observed minute VWAP. Close path for the next 140 or 110 minutes.
    return features,rows[:,j:230,5]/rows[:,j-1:j,0]


def fingerprint(xs):
    return sha256(np.ascontiguousarray(xs,dtype="<f8").tobytes()).hexdigest()


def prior(write=False):
    index=root/"flow-history.json"
    groups=[]
    for era,series in enumerate((dates("context"),dates("external"))):
        for step in (0,1):
            file=private/f"curves-{era}-{step}.npz"
            if write:
                if step==0:
                    rows=calendar_group(series)
                x,y=curves(rows,step)
                if not file.exists():
                    with file.open("xb") as f:
                        np.savez(f,features=x,future=y)
                with np.load(file,allow_pickle=False) as stored:
                    verify(np.array_equal(x,stored["features"]) and np.array_equal(y,stored["future"]),
                           "stored cohort drift")
            else:
                with np.load(file,allow_pickle=False) as stored:
                    x,y=stored["features"],stored["future"]
            groups.append(dict(era=era,step=step,months=[series[0],series[-1]],n=len(x),
                               features=fingerprint(x),future=fingerprint(y)))
    proofs=[load(private/f"BTCUSDT-1m-{m}.zip.proof") for m in months()]
    verify(all(max(stamp(p[k]) for k in ("modified","checksumModified"))<BEG for p in proofs),"late history")
    info=dict(source="Public Binance USD-M BTCUSDT 1m archive. No zero-volume minute in an admitted 4h session.",
        instrument="BTCUSDT",group=groups,proofs=proofs,method=digest(root/"conditional_odds.py"),
        design="Two disjoint cohorts, 80 nearest past ninety-minute VWAP, range, volume and aggressor paths per cohort. Match before observing test outcomes. Distances fixed in vector. Full timing, direction and one-way failure rules in path. Minute close proxy only.")
    if not write:
        verify(info==load(index),"cohort changed")
    return info


def tick(x):
    return math.floor(x*10+.5)/10


def tickets(mid,r,history=None):
    """Independent geometric menu. 'tail' is the only historically priced trigger."""
    width=min(100,max(48,math.ceil(.8*r["rv"])))
    goal=max(75,math.ceil(1.55*width))
    out=[]
    for side,sign in (("long",1),("short",-1)):
        def append(name,delta,life):
            gate=tick(mid*(1+sign*delta/10000)) if delta else 0
            direction="now" if not delta else "above" if sign*delta>0 else "below"
            drift=20 if delta>=0 else 12
            limit=tick((gate or mid)*(1+sign*drift/10000))
            stop=tick(limit*(1-sign*width/10000))
            take=tick(limit*(1+sign*goal/10000))
            a,b=D(str(limit)),D(str(stop))
            maximum=min(int(2000000/a),int(25000/(abs(a-b)+a*D(".0044"))))
            net=[[round(10000*abs(take-limit)/limit-cost,1),round(10000*abs(stop-limit)/limit+cost,1)]
                 for cost in (18,44)]
            out.append(dict(id=side+"-"+name,side=side,price=gate,direction=direction,
                      source=("ask" if sign>0 else "bid") if delta else "none",
                      limit=limit,stop=stop,take=take,life=life,maxLots=maximum,net=net))
        append("now",0,3)
        edge=r["high30"] if sign>0 else r["low30"]
        append("break",max(8,sign*10000*(edge/mid-1)),60)
        append("pull",-max(22,math.ceil(.6*r["rv"])),60)
        if history:
            append("tail",-history[side],60)
    return out


def path(values,item,slip):
    """One cold close proxy per minute. First eligible *later* sample or no entry."""
    verify(values.ndim==2 and values.shape[1] in (140,110) and np.isfinite(values).all()
           and (values>0).all() and slip in (4,17),"invalid proxy")
    idx=np.arange(values.shape[1])[None,:]
    minutes=idx+1
    sign=1 if item["side"]=="long" else -1
    stop=(values-item["stop"])*sign<=0
    take=(values-item["take"])*sign>=0
    now=item["direction"]=="now"
    alive=(minutes>2.5)&(minutes<2.5+item["life"])
    if now:
        hit=np.ones(len(values),dtype=bool)
        allowed=alive&~(stop|take)
    else:
        intact=~np.maximum.accumulate((stop|take)&alive,axis=1)
        matches=alive&intact&((values-item["price"])*(1 if item["direction"]=="above" else -1)>0)
        hit=matches.any(axis=1)
        k=matches.argmax(axis=1)[:,None]
        allowed=alive&intact&hit[:,None]&(idx>k)&(idx<k+3)
    price=values*(1+sign*slip/10000)
    ok=allowed&((price-item["limit"])*sign<=0)&((price-item["stop"])*sign>0)&((price-item["take"])*sign<0)
    eligible=ok.any(axis=1)
    enter=np.where(eligible,ok.argmax(axis=1),-1)
    leave=((idx>enter[:,None])&(stop|take|(minutes==values.shape[1]))).argmax(axis=1)
    rows=np.arange(len(enter))
    reason=np.where(stop[rows,leave],"stop",np.where(take[rows,leave],"take","time"))
    move=(values[rows,leave]/values[rows,enter]-1)*sign*10000
    return dict(hit=hit,entry=enter,exit=np.where(eligible,leave,-1),kind=np.where(eligible,reason,"cash"),
                net=np.where(eligible,move-10-2*slip,0))


def evaluate(result):
    net=result["net"][result["entry"]>=0]
    f=lambda v: round(float(v),2)
    return dict(n=len(result["hit"]),hit=int(result["hit"].sum()),eligible=len(net),
        wins=int((net>0).sum()),stop=int((result["kind"]=="stop").sum()),take=int((result["kind"]=="take").sum()),
        time=int((result["kind"]=="time").sum()),netMean=f(net.mean()) if len(net) else None,
        quartiles=[f(x) for x in np.percentile(net,[25,50,75])] if len(net) else None,
        allMean=f(result["net"].mean()))


def closest(table,info,step):
    out=[]
    for era in range(2):
        meta=table["group"][2*era+step]
        with np.load(private/f"curves-{era}-{step}.npz",allow_pickle=False) as stored:
            x,y=stored["features"],stored["future"]
        verify(meta["features"]==fingerprint(x) and meta["future"]==fingerprint(y),"changed reference points")
        d=np.linalg.norm(x-vector(info),axis=1)
        pick=np.argsort(d,kind="stable")[:80]
        out.append((y[pick],round(float(d[pick[-1]]),2),fingerprint(pick)))
    return out


def estimate(table,info,mid,step):
    earlier,recent=closest(table,info,step)
    gates={name:max(15,math.ceil(float(np.percentile(((1-earlier[0][:,2:62])*sign*10000).max(axis=1),75))))
           for name,sign in (("long",1),("short",-1))}
    plans=tickets(mid,info,gates)
    signals=[]
    values=[item[0]*mid for item in (earlier,recent)]
    for p in plans:
        def stats(slip):
            a,b=(path(x,p,slip) for x in values)
            return evaluate({k:np.concatenate([a[k],b[k]]) for k in a}),[evaluate(v) for v in (a,b)]
        base,pair=stats(4)
        stress,_=stats(17)
        signals.append([p["id"],base["hit"],base["eligible"],base["wins"],base["stop"],base["take"],base["time"],
                        base["netMean"],base["quartiles"],base["allMean"],
                        *[[v["eligible"],v["netMean"]] for v in pair],
                        stress["eligible"],stress["netMean"],stress["allMean"]])
    return dict(menu=plans,odds=signals,gates=gates,maxDistance=[earlier[1],recent[1]],
                sources=[earlier[2],recent[2]])


if __name__=="__main__":
    print(json.dumps(prior(True),indent=2,allow_nan=False))
