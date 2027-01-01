"""Independent calculation of all three historical report 362 rules.

No retained code is executed. Old, already inspected B archives only. Cash-relative
changes are in basis points of reference entry notional, never execution receipts.
"""
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
from statistics import mean, median
import subprocess

import numpy as np
from services.research_artifacts import encoded
from conditional_odds import read_grid
from reserve import dates, digest, load, private, root, verify

RULES={"momentum_long":20,"reversal_long":1,"drift_long":3}
PERIODS={"2024-2025":dates("context"),"2026-01..10":dates("external"),"2026-11-01..24":["2026-11"]}
REGIMES=[d+"_"+v for d in ("up","range","down") for v in ("fast","slow")]+["short_history"]


def private_input():
    # Only the numeric projection and original calculation result pass through the pipe.
    code="import {leadSample} from './scripts/audit/p35/lead-research.ts'; process.stdout.write(JSON.stringify(leadSample()))"
    return json.loads(subprocess.check_output(["node","--input-type=module","-e",code],cwd=root.parents[2]))


def picks(name,c,v,ratio):
    """Signal, next close, third close, then the next eligible signal. No future-dependent tie breaks."""
    first=RULES[name]
    chosen=[]
    i=first
    while i+3<len(c):
        if name=="momentum_long":
            take=c[i]>c[i-1] and v[i]/(sum(v[i-20:i])/20)>1.2 and ratio[i]>.55
        elif name=="reversal_long":
            take=c[i]/c[i-1]-1<-.001 and ratio[i]<.45
        else:
            take=c[i]>c[i-3]
        if take:
            chosen.append(i)
            i+=4
        else:
            i+=1
    return chosen


def historical(source):
    raw=source["bars"]
    verify(len(raw)==120 and all(b[0]-a[0]==900 for a,b in zip(raw,raw[1:])),"input discontinuity")
    c,v,ratio=([float(row[j]) for row in raw] for j in (1,2,3))
    old=source["expected"]
    verify(old["split_train_bars"]==84 and old["split_holdout_bars"]==36 and
           old["entry_delay_bars"]==1 and old["horizon_bars"]==3 and old["non_overlapping"] and
           set(old["rules"])==set(RULES),"wrong lead method")
    rules={}
    details={}
    for name,warmup in RULES.items():
        indices=picks(name,c,v,ratio)
        def stats(left):
            xs=[c[i+3]/c[i+1]-1 for i in indices if (i<84)==left]
            verify(xs,"empty retained cell")
            return dict(n=len(xs),mean=sum(xs)/len(xs),win_rate=sum(r>0 for r in xs)/len(xs),
                        best=max(xs),worst=min(xs),sum=sum(xs))
        a,b=stats(True),stats(False)
        rules[name]=dict(train=a,holdout=b,all_signal_count=len(indices))
        details[name]=dict(train=a["n"],test=b["n"],trainMeanGrossBp=round(a["mean"]*10000,6),
                           testMeanGrossBp=round(b["mean"]*10000,6),testPositive=round(b["win_rate"],6),
                           trainOutcomesCrossingSplit=sum(i<84<=i+3 for i in indices),
                           testLookingBackIntoTrain=sum(i-warmup<84<=i for i in indices))
    verify(rules==old["rules"],"retained figures do not match")
    # Keep the original fixed metadata. Recalculate all typed numeric statistics,
    # including integral floats, from the bound inputs, without guessing encodings.
    result_hash=sha256(encoded(dict(old,rules=rules))).hexdigest()
    verify(result_hash==source["expectedHash"],"recomputed statistics digest differs")
    return dict(rows=len(raw),report=362,typedDigestMatches=True,typedDigest=result_hash,rules=details)


def segments(grid,allowed):
    """Cut at any excluded four-hour block. Keep the UTC minute offset for fee-clock checks."""
    verify(len(allowed)==len(grid),"inconsistent block flags")
    edges=np.flatnonzero(np.diff(np.array([False,*allowed,False],dtype=int))).reshape(-1,2)
    return [(int(first)*240,grid[first:last].reshape(-1,6)) for first,last in edges]


def archive_runs(month):
    verify(any(month in months for months in PERIODS.values()),"outside previously used archive")
    h,r=root/"flow-history.json",root/"flow-1-external.json"
    verify(digest(h)=="c55aff335637ff2f531f6921bb4aaf2b1825279ee98ab9640ac4d24f4cef8766" and
           digest(r)=="a90ac7d9c4a94b8c655059aa71b9947e20595274dd659de76cb78a2e637bc75a","archive list changed")
    filename=f"BTCUSDT-1m-{month}.zip"
    proofs=[p for p in load(h)["proofs"]+[load(r)["source"]] if p["file"]==filename]
    verify(len(proofs)==1 and digest(private/filename)==proofs[0]["sha256"],"missing or changed original")
    grid=read_grid(month,(private/filename).read_bytes(),proofs[0])
    if month=="2026-11":
        grid=grid[:24*6]
    return segments(grid,(grid[:,:,3]>0).all(axis=1))


@dataclass(frozen=True)
class Event:
    i:int
    regime:str
    settlement:bool
    gross:float
    base:float
    pressure:float


def opportunities(offset,minutes,name):
    verify(len(minutes)%15==0 and offset%15==0,"period alignment")
    bars=minutes.reshape(-1,15,6)
    c=bars[:,-1,5].tolist()
    v=bars[:,:,3].sum(axis=1)
    ratio=(bars[:,:,4].sum(axis=1)/v).tolist()
    events=[]
    for i in picks(name,c,v.tolist(),ratio):
        k=(i+1)*15
        label="short_history"
        if k>=75:
            prices=minutes[k-75:k,5]
            change=(prices[-1]/prices[0]-1)*10000
            rv=np.linalg.norm(np.diff(np.log(prices)))*10000
            label=("up" if change>35 else "down" if change< -35 else "range")+("_fast" if rv>=40 else "_slow")
        start=offset+k+15
        settlement=any(t%480==0 for t in range(start,start+31,15))
        move=c[i+3]/c[i+1]
        gross=10000*(move-1)
        def net(slip):
            return gross-slip*(1+move)-5*((1+slip/10000)+move*(1-slip/10000))
        events.append(Event(i,label,settlement,gross,net(4),net(17)))
    return events


def summarize(events):
    n=len(events)
    def avg(field):
        return round(mean(getattr(x,field) for x in events),5) if n else None
    return dict(signals=n,grossMean=avg("gross"),baseMean=avg("base"),pressureMean=avg("pressure"),
                grossPositive=sum(x.gross>0 for x in events),basePositive=sum(x.base>0 for x in events),
                pressurePositive=sum(x.pressure>0 for x in events),
                lostAtBase=sum(x.gross>0>=x.base for x in events),
                baseMedian=round(median(x.base for x in events),5) if n else None)


def audit_period(months):
    by_month={}
    coverage={}
    for month in months:
        data=archive_runs(month)
        coverage[month]=dict(blocks=sum(len(run)//240 for _,run in data),continuousRuns=len(data))
        by_month[month]={k:[x for t,run in data for x in opportunities(t,run,k)] for k in RULES}
    def summary(name):
        all_events=[x for row in by_month.values() for x in row[name]]
        clean=[x for x in all_events if not x.settlement]
        per_month={m:summarize([x for x in val[name] if not x.settlement]) for m,val in by_month.items()}
        strata={s:summarize([x for x in clean if x.regime==s]) for s in REGIMES}
        verify(sum(r["signals"] for r in strata.values())==len(clean),"stratum not counted")
        return dict(all=summarize(all_events),includingSettlementClock=summarize([x for x in all_events if x.settlement]),
                    awayFromSettlementClock=summarize(clean),monthsAwayFromSettlementClock=per_month,
                    positiveBaseMonths=sum(x["signals"]>0 and x["baseMean"]>0 for x in per_month.values()),
                    strataAwayFromSettlementClock=strata)
    return dict(blocks=sum(x["blocks"] for x in coverage.values()),coverage=coverage,
                rules={k:summary(k) for k in RULES})


def main():
    original=historical(private_input())
    results={k:audit_period(group) for k,group in PERIODS.items()}
    verify([p["blocks"] for p in results.values()]==[4381,1824,144],"different cohort")
    return dict(source=digest(root/"lead-research-results.json"),script=digest(Path(__file__)),
                original=original,periods=results,
                basis="Descriptive, seen history only. 15m long rules, signal close +1 to +3. Entries suppressed until after exit within each rule. Reset at month and gaps. Cross-rule overlap. Prices are close proxies, not fills. Return bp on reference entry notional vs cash. Each side 5bp fees plus 4/17bp base/stressed slippage. Funding unverified; isolate 00/08/16 UTC including endpoints. Six regimes from last 75 completed minutes at signal: +/-35bp change, 40bp log-return norm. No optimization or promotion.")


if __name__=="__main__":
    print(json.dumps(main(),indent=2,allow_nan=False))
