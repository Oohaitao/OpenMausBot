"""Calibrate the time and price lost between a confirmed break and a later quote.
Only old, published BTCUSDT minute archives. No prospective session or outcome access.
"""
import json
import math
import sys
from functools import lru_cache
import numpy as np
from conditional_odds import calendar_group, prior
from prospect_read import signature
from reserve import dates, root, verify, digest, stamp


def stage(j):
    verify(type(j)==int and 0<=j<=2,"invalid decision")
    return 75+45*j


def first_breaks(grid,j,sign):
    t=stage(j)
    verify(grid.shape[1:]==(240,6) and sign in (-1,1),"wrong grid")
    reference=grid[:,t-15:t]
    gate=reference[:,:,1].max(axis=1) if sign>0 else reference[:,:,2].min(axis=1)
    done=np.zeros(len(grid),dtype=bool)
    shots=[]
    for m in range(t+6,t+45,3):
        v=grid[:,m-3:m,3].sum(axis=1)
        prior_volume=grid[:,m-63:m-3,3].sum(axis=1)
        buyers=grid[:,m-3:m,4].sum(axis=1)/v
        hit=(~done & ((grid[:,m-1,5]-gate)*sign>0) & (v*20>prior_volume)
             & ((buyers>.55) if sign>0 else (buyers<.45)))
        for i in np.flatnonzero(hit):
            shots.append((int(i),m,float(gate[i]),float(sign*(grid[i,m,5]/gate[i]-1)*10000)))
        done |= hit
    return sorted(shots)


def summarize(grid,j,sign):
    rows=first_breaks(grid,j,sign)
    distances=sorted(x[3] for x in rows)
    verify(len(rows)>0,"empty cohort")
    # Preserve negative (favorable) moves. Missing confirmed breaks are separate cash paths.
    def pct(x):
        return [round(float(v),6) for v in np.quantile(x,[.25,.5,.75])]
    follow=[(grid[i,m+15,5]/grid[i,m,5]-1)*sign*10000 for i,m,_,_ in rows]
    return dict(n=len(grid),signals=len(rows),headroom=pct(distances),minutes=pct([m-stage(j) for _,m,_,_ in rows]),
                move15=pct(follow),hash=signature(rows))


def check_limits(info):
    rows=info["cells"]
    verify([(v["step"],v["side"]) for v in rows]==[(j,a) for j in range(3) for a in ("long","short")],
           "missing, repeated or reordered cohort")
    for row in rows:
        early,recent=row["early"],row["recent"]
        verify(early["n"]==4381 and recent["n"]==1824 and
               row["tolerance"]==max(1,math.ceil(early["headroom"][2]+4)), "modified calibration")


@lru_cache(maxsize=1)
def train():
    data=prior()
    verify(all(max(stamp(p[k]) for k in ("modified","checksumModified"))<stamp("2026-12-30T19:00Z")
               for p in data["proofs"]),"not available at development cutoff")
    first=calendar_group(dates("context"))
    later=calendar_group(dates("external"))
    result=[]
    for j in range(3):
        for name,sign in (("long",1),("short",-1)):
            early=summarize(first,j,sign)
            recent=summarize(later,j,sign)
            result.append(dict(step=j,side=name,early=early,recent=recent,
                               tolerance=max(1,math.ceil(early["headroom"][2]+4))))
    info=dict(source=digest(root/"flow-history.json"),method=digest(root/"prospect_lag.py"),cells=result,
        definition="Same Binance futures contract. At elapsed minutes 75, 120, 165 take the highest high / lowest low of the last 5 closed 3m bars. First strict 3m closing break from +6m to +42m with volume above prior 20-bar mean and taker buy share >55% for longs, <45% for shorts. Minutes to confirmation, signed next 1m close displacement from trigger and following 15m move in bp: quartiles conditional on a break. Dependent cuts. No execution or profit implied.",
        price="Optional limit tolerance in bp = max(1,ceil(2024-25 signed displacement Q75 + 4bp allowance)). Jan-Oct 2026 is a separate descriptive check, never used to fit that limit. Prices rounded to nearest tick. No forced use.")
    check_limits(info)
    return info


if __name__=="__main__":
    verify(sys.argv[1:]==["--freeze"],"explicit freeze")
    info=train()
    with (root/"prospect-lag.json").open("x") as f:
        print(json.dumps(info,indent=2,allow_nan=False),file=f)
    for r in info["cells"]:
        print(r["step"],r["side"],r["early"]["signals"],r["recent"]["signals"],r["tolerance"],r["recent"]["headroom"])
