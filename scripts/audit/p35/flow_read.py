"""Study-only time gate. Each prefix separately tied to a published registration."""
from hashlib import sha256
import json
import sys
import numpy as np
from flow_windows import pg_read, bounds
from feed import derivatives, get_clickhouse_client
from scenario_review import quotes
from conditional_odds import layout, prior, estimate
from reserve import private, root, digest, load, verify, stamp, PROMOTION

NAME="flow-1"
SCHEDULE="fe45ab62f4894b93589d0af8f449d97aaea1d34bf782979bc48b63873f195c07"


def precheck(starts,i,phase):
    verify(type(i)==int and 0<=i<len(starts)==6 and phase in (0,1),"unregistered stage")
    return bounds(starts[i],phase)


def trace(i,phase):
    return ([(i-1,0),(i-1,1)] if i else [])+([(i,0)] if phase else [])


def permitted(run,i,phase):
    verify(run in (NAME,NAME+"-v1") and digest(root/"flow-clocks.json")==SCHEDULE,"unknown series")
    starts=load(root/"flow-clocks.json")["starts"]
    precheck(starts,i,phase)
    reg=root/(run+".json")
    mark=load(private/(run+"-start.json"))
    spec=load(reg)
    verify(spec["name"]==run and spec["starts"]==starts and mark["digest"]==digest(reg)
           and spec["inherited"]==PROMOTION==digest(root/"promotion.json")
           and stamp(spec["registered"])*1000<mark["at"],"registration required")
    arms=["V1"] if run.endswith("-v1") else ["V0","V2"]
    for j,k in trace(i,phase):
        for arm in arms:
            stem=private/f"{run}-{j:02}-0-{arm}.seal"
            record=load(stem)["content"]
            verify(record["i"]==j and record["arm"]==arm and record["step"]==0,"earlier response changed")
            if k and record["follow"]:
                check=load(private/f"{run}-{j:02}-1-{arm}.seal")["content"]
                verify(check["i"]==j and check["arm"]==arm and check["step"]==1 and
                       check["previous"]==digest(stem),"review absent")
    if phase:
        verify(any(load(private/f"{run}-{i:02}-0-{a}.seal")["content"]["follow"] for a in arms),
               "no due review")
    return starts[i]


def observed(start,end,cutoff):
    verify(end-start in (5400,7200) and cutoff==end+30,"bad trade interval")
    return pg_read(f"""SELECT timestamp,ceil(extract(epoch from created_at)*1000)::bigint,
        taker_buy_volume,taker_sell_volume,taker_buy_count,taker_sell_count,taker_buy_notional,
        taker_sell_notional,vwap,high_price,low_price,large_buy_notional,large_sell_notional
        FROM market_trades_aggregated WHERE symbol='BTC' AND exchange='binance'
        AND timestamp>{1000*start} AND timestamp<={1000*end}
        AND ceil(extract(epoch from created_at)*1000)<={1000*cutoff} ORDER BY timestamp""")


def inputs(ticks,end,cutoff):
    verify(len(ticks)==360 and all(t==(end-5385+i*15)*1000 and t<=u<=cutoff*1000
           for i,(t,u,*_) in enumerate(ticks)),"missing, unordered or late trade")
    a=np.asarray(ticks,dtype=float)
    _,_,buy,sell,nb,ns,bd,sd,p,high,low,lb,ls=a.T
    verify(np.isfinite(a).all() and (a>=0).all() and (buy+sell>0).all() and (nb+ns>0).all()
           and (low>0).all() and ((low-.01<=p)&(p<=high+.01)).all() and
           (lb<=bd+.01).all() and (ls<=sd+.01).all()
           and np.max(np.abs((bd+sd)/(buy+sell)-p))<.1,"invalid aggregate")
    def total(x):
        return x.reshape(-1,4).sum(axis=1)
    v=total(buy+sell)
    # Last column intentionally unused. There is no known official closing price in this feed.
    return np.stack([total(bd+sd)/v,high.reshape(-1,4).max(1),low.reshape(-1,4).min(1),
                     v,total(buy),np.zeros(len(v))],axis=-1)


def series(ticks):
    views=[]
    for start in range(0,len(ticks),60):
        cols=np.array(ticks[start:start+60],dtype=float).T
        t,u,buy,sell,nb,ns,bd,sd,_,high,low,lb,ls=cols
        vol=(buy+sell).sum()
        large=(lb+ls).sum()
        views.append([int(t[-1]//1000),int(u.max()),round(float((bd+sd).sum()/vol),2),
                      float(high.max()),float(low.min()),round(float(vol),4),round(float(buy.sum()/vol),5),
                      int(nb.sum()),int(ns.sum()),round(float(lb.sum()/large),5) if large>0 else None])
    return views


def prefix_hash(items):
    return sha256(json.dumps(items,separators=(",",":"),default=str,allow_nan=False).encode()).hexdigest()


def bands(db,start,phase):
    end,cutoff,activate,exit_at,_=bounds(start,phase)
    all_ticks=observed(start,end,cutoff)
    verify(len(all_ticks)==360+phase*120,"incomplete flow")
    ticks=all_ticks[-360:]
    minutes=inputs(ticks,end,cutoff)
    levels=derivatives(db,end-5400,end,cutoff)
    verify(all(not x or end-5400<=x["t"]<=x["available"]<=cutoff for x in levels),"metric time")
    qs=quotes(db,end-16*60,end)
    verify(len(qs)==16 and all(q.observed_ms//60000*60==end-(16-i)*60 and
           q.observed_ms<=q.visible_ms<=cutoff*1000 for i,q in enumerate(qs)),"unavailable input quote")
    p=qs[-1]
    m=layout(minutes)
    facts=dict(symbol="Binance BTCUSDT perpetual",cutoff=cutoff,activate=activate,timeExit=exit_at,
               series=series(ticks),metrics=levels,features=m,
               quote=dict(observedMs=p.observed_ms,visibleMs=p.visible_ms,bid=float(p.bid),ask=float(p.ask),
                          fiveBidBTC=float(p.bid_depth),fiveAskBTC=float(p.ask_depth)),
               # Shorter subdivisions help distinguish a continuing impulse from absorption.
               last15=[list(map(float,[round(float(row[0]),2),round(float(row[3]),4),
                                       round(float(row[4]/row[3]),4),q.mid,
                                       round(float((q.bid_depth-q.ask_depth)/(q.bid_depth+q.ask_depth)),4)]))
                       for row,q in zip(minutes[-15:],qs[-15:],strict=True)])
    method=estimate(prior(),m,float(p.mid),phase)
    return dict(facts=facts,method=method,
                prefix=prefix_hash([ticks,levels,[q.model_dump(mode="json") for q in qs]]))


if __name__=="__main__":
    verify(len(sys.argv)==4,"explicit stage only")
    name,i,phase=sys.argv[1],int(sys.argv[2]),int(sys.argv[3])
    start=stamp("2026-12-23T16:30Z") if name=="development" and i==0 else permitted(name,i,phase)
    print(json.dumps(bands(get_clickhouse_client(),start,phase),separators=(",",":"),allow_nan=False))
