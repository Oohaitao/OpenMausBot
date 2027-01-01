"""Does a wider limit improve the result or just admit more entries?
Descriptive check on previously seen public archives only. No investment lead or holdout access.
"""
from datetime import datetime, timezone
import json
import subprocess
import sys
import numpy as np

from conditional_odds import calendar_group
from flow_external import monthly
from reserve import dates, digest, load, root, verify


def assumptions():
    verify(digest(root/"prospect-1.json")=="d2069d0cefbe05ae988cf2af26be52658cae92d4c672449063e5f7dcb5cc1ee0" and
           digest(root/"prospect-lag.json")=="907573837d5aac788e73c0e7818846aa43cf2c5c9b2b5d4779d053a83dc924c2",
           "changed basis")
    lag=load(root/"prospect-lag.json")["cells"]
    limits={row["side"]:row["tolerance"] for row in lag if row["step"]==0}
    verify(limits==dict(long=22,short=21),"wrong horizon")
    return dict(cut=75,approval=78,triggerLast=117,exit=230,stop=70,take=110,fee=5,range=4,now=22,
                calibrated=limits,base=4,pressure=17)


def cohort(name):
    if name=="november":
        return monthly()[1]
    verify(name in ("older","recent"),"previously published archive required")
    return calendar_group(dates("context" if name=="older" else "external"))


def evaluate(matrix,side,mode,slip):
    p=assumptions()
    verify(side in ("long","short") and mode in ("now","range","calibrated") and slip in (4,17)
           and matrix.shape[1:]==(240,6),"unexpected policy")
    sign=1 if side=="long" else -1
    a=p["cut"]
    immediate=mode=="now"
    anchor=matrix[:,a-1,5] if immediate else (matrix[:,a-15:a,1].max(axis=1)
        if sign>0 else matrix[:,a-15:a,2].min(axis=1))
    tol=p[mode] if mode!="calibrated" else p[mode][side]

    def shift(bp):
        ticks=np.rint(anchor*10).astype(np.int64)
        return ((ticks*(10000+sign*bp)+5000)//10000)/10

    stop,take,limit=shift(-p["stop"]),shift(p["take"]),shift(tol)
    n=len(matrix)
    hit=np.full(n,p["approval"] if immediate else 0,dtype=int)
    cancelled=np.zeros(n,dtype=bool)
    if not immediate:
        for k in range(81,p["triggerLast"]+1,3):
            price=matrix[:,k-1,5]
            cancelled|=(hit==0)&(((price-stop)*sign<=0)|((price-take)*sign>=0))
            v=matrix[:,k-3:k,3].sum(axis=1)
            buy=matrix[:,k-3:k,4].sum(axis=1)
            valid=((price-anchor)*sign>0)&(v*20>matrix[:,k-63:k-3,3].sum(axis=1))
            valid&=(buy/v-(.55 if sign>0 else .45))*sign>0
            hit[valid&~cancelled&(hit==0)]=k
    entry=np.zeros(n,dtype=int)
    leave=np.zeros(n,dtype=int)
    stop_out=np.zeros(n,dtype=bool)
    take_out=np.zeros(n,dtype=bool)
    for k in range(79,p["exit"]+1):
        raw=matrix[:,k-1,5]
        stressed=raw*(1+sign*slip/10000)
        opening=(hit>0)&(k>hit)&(k<hit+3)&(entry==0)
        eligible=((raw-stop)*sign>0)&((raw-take)*sign<0)&((stressed-limit)*sign<=0)
        eligible&=((stressed-stop)*sign>0)&((stressed-take)*sign<0)
        entry[opening&eligible]=k
        active=(entry>0)&(k>entry)&(leave==0)
        stop_out|=active&((raw-stop)*sign<=0)
        take_out|=active&((raw-take)*sign>=0)
        leave[active&(stop_out|take_out|(k==p["exit"]))]=k
    ok=entry>0
    verify(np.all(ok==(leave>0)) and np.all(leave[ok]>entry[ok]),"incomplete price proxy")
    positions=np.arange(n)
    start=matrix[positions,np.maximum(entry-1,0),5]
    end=matrix[positions,np.maximum(leave-1,0),5]
    gross=(end/start-1)*sign*10000*ok
    cost=(1+end/start)*slip*ok
    fee=p["fee"]*(1+sign*slip/10000+(end/start)*(1-sign*slip/10000))*ok
    return dict(hit=hit,open=entry,end=leave,net=gross-cost-fee,gross=gross,slip=cost,fees=fee,
                stopped=stop_out,taken=take_out,cancelled=cancelled)


def value(arr):
    return round(float(arr.mean()),6) if len(arr) else None


def summarize(x):
    sel=x["open"]>0
    raw=x["gross"]
    net=x["net"]
    return dict(hits=int((x["hit"]>0).sum()),invalid=int(x["cancelled"].sum()),entries=int(sel.sum()),
                wins=int((net>0).sum()),grossWins=int((raw>0).sum()),erased=int(((raw>0)&(net<=0)).sum()),
                stop=int(x["stopped"].sum()),take=int(x["taken"].sum()),
                time=int((sel&~x["stopped"]&~x["taken"]).sum()),allMean=value(net),
                **{k:value(x[k][sel]) for k in ("gross","slip","fees","net")})


def report(matrix):
    info={"sessions":len(matrix)}
    for side in ("long","short"):
        info[side]={}
        for sl,label in [(4,"base"),(17,"pressure")]:
            rows={key:evaluate(matrix,side,key,sl) for key in ("now","range","calibrated")}
            early,later=rows["range"],rows["calibrated"]
            verify(np.array_equal(early["hit"],later["hit"]) and
                   ((early["open"]==0)|((later["open"]>0)&(later["open"]<=early["open"]))).all(),"not nested")
            additional=(early["open"]==0)&(later["open"]>0)
            moved=(early["open"]>0)&(later["open"]<early["open"])
            change=later["net"]-early["net"]
            def counts(mask):
                return dict(n=int(mask.sum()),wins=int((change[mask]>0).sum()),losses=int((change[mask]<0).sum()),
                            meanDelta=value(change[mask]))
            info[side][label]=dict(**{k:summarize(x) for k,x in rows.items()},added=counts(additional),
                                   repriced=counts(moved),deltaAll=value(change))
    return info


def plan():
    return dict(terms=assumptions(),files={k:digest(root/k) for k in ("prospect-1.json","prospect-lag.json",
            "lag_economics.py","conditional_odds.py","flow_external.py","flow-history.json")},
        task="Descriptive pre-specified extension of the already seen public data. Test whether price availability alone supports taking risk. No new model calls, private data, prospective price or score access. No changes to paired study, admission or advancement. Never a source for this batch's prompts.",
        episodes="All previously disclosed nonoverlapping 4h sessions without zero-volume minutes. Report 2024-25, Jan-Oct 2026 and Nov 1-24 separately. The first cohort was used to estimate delay. All are exposed. Use the first cut only in each, six dependent side and timing paths per session, no selection or aggregation across alternatives.",
        rules="Last completed minute close proxy at minute 75 for immediate, 15m high/low range for both confirmed versions. Offset stop, target and worst entry as registered. Activate at minute 78. First strict completed 3m range break above prior 20 volumes on average with taker buyers >55% long or <45% short; crossing either exit first on a trigger close invalidates. At either of the next two full-minute closes attempt with the same indicated per-leg slippage. Exit on a subsequent 1m close at stop, target, or minute 230. Both fees on slipped prices. No usable minute means cash. No funding slots. Not a quote, executable fill, lead decision or portfolio result.",
        measure="By direction, period, base and pressure: raw vs net positives, cost-erased positives, termination, gross move and both cost components per entry, mean net including cash, number and marginal net change of newly eligible and repriced proxies. Basis points of unslipped entry notional. No promotion threshold. Report all signs, no retuning.")


if __name__=="__main__":
    path=root/"lag-economics.json"
    config=plan()
    if sys.argv[1:]==["--register"]:
        with path.open("x") as f:
            print(json.dumps(dict(registered=datetime.now(timezone.utc).isoformat(),**config),indent=2),file=f)
    else:
        verify(sys.argv[1:]==["--evaluate"],"explicit mode")
        spec=load(path)
        stamp=spec.pop("registered")
        published=subprocess.check_output(["git","show","origin/main:scripts/audit/p35/lag-economics.json"])
        verify(spec==config and published==path.read_bytes() and
               datetime.fromisoformat(stamp)<datetime.now(timezone.utc),"unregistered")
        print(json.dumps(dict(protocol=digest(path),reports={k:report(cohort(k))
                         for k in ("older","recent","november")}),indent=2,allow_nan=False))
