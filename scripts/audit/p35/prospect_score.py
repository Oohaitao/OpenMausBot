"""Post-publication evaluator; no business writer, order client, or inference."""
from collections import defaultdict
from decimal import Decimal as D, ROUND_HALF_UP
from hashlib import sha256
import json
import math
import subprocess
import sys
import time

import numpy as np
from advance import assess, basis, status
from conditional_odds import calendar_group
from flow_external import monthly
from flow_score import final_gate
from prospect_execution import checked, owner, native, study, ticket_for
from prospect_lag import first_breaks, stage, train
from prospect_read import access, get_clickhouse_client, preview, NAME, CLOCK, minute_rows, signature
from reserve import PROMOTION, dates, digest, load, stamp, root, private, verify
from reserve_score import combine, describe, js_hash, original


def bounds_ready(name,now):
    schedule=root/"prospect-calendar.json"
    verify(name in (NAME,NAME+"-v1") and digest(schedule)==CLOCK,"different study")
    grid=load(schedule)["grid"]
    verify(len(grid)==3 and max(x["end"] for x in grid)<=min(now,time.time()),"wait for all outcome windows")
    return grid


def sequence(rows,arms):
    prior={}
    expected=[]
    for step in range(3):
        for arm in arms:
            old=prior.get(arm)
            if old and not old["follow"]:
                continue
            verify(len(rows)>len(expected),"missing review")
            r=rows[len(expected)]
            verify((r["step"],r["arm"],r["previous"])==(step,arm,old["seal"] if old else None)
                   and r["follow"]==(step<2 and r["choice"]=="wait" and not r["error"]),"wrong review")
            prior[arm]=r
            expected.append(r)
    verify(expected==rows,"extra decisions")
    return prior


def recheck_watch(f,w):
    q=f["quote"]
    row=f["three"][-1]
    slow=f["fifteen"][-1]
    value={"mid":(q["bid"]+q["ask"])/2,"close3":row[5],"buyer3":row[7],"volume3":row[8],
           "close15":slow[5],"buyer15":slow[7]}[w["field"]]
    verify(value is not None and w["op"] in ("gt","lt"),"unobservable watch")
    return value,(value-w["value"])*(1 if w["op"]=="gt" else -1)>0


def recheck_plan(r,f):
    active=r["instruction"]
    alt=r["alternative"]
    issue=r["error"]
    verify((active is not None)==(r["choice"] in ("act","commit") and not issue)
           and (not alt or not issue and not active and r["arm"]!="V0" and r["choice"]=="wait"),"invalid entry")
    p=r["decision"]["ticket"] if r["decision"] else None
    ticket=active or alt
    if not ticket:
        verify(not r["affected"] and (not p or issue),"unearned credit or lost choice")
        return None
    mode=p["mode"]
    verify(ticket_for(f,r["step"],p)==ticket and (r["arm"]!="V0" or mode=="now") and
           (r["arm"]=="V2" or mode!="calibrated") and
           (not active or (r["choice"]=="act")==(mode=="now")),"changed terms")
    if mode!="calibrated" or not active:
        verify(not r["affected"],"ineligible attribution")
        return None
    old=ticket_for(f,r["step"],{**p,"mode":"range"})
    verify((old["limit"]!=active["limit"])==r["affected"],"unchanged terms")
    if r["affected"]:
        return dict(field="limit",counterfactual=old["limit"],chosen=active["limit"],
                    evidence=digest(root/"prospect-lag.json"))
    return None


def audit_calls(name,spec,data):
    used=set()
    sessions=set()
    prev=data["start"]["at"]
    charges=[]
    for r in data["rows"]:
        i,j,a=r["i"],r["step"],r["arm"]
        key=f"{name}-{i}-{j}-{a}"
        seal=private/(key+".seal")
        fixed=load(seal)
        verify(r["t"]==spec["grid"][i]["cuts"][j] and r["seal"]==digest(seal) and r["sealed"]==fixed["at"]
               and r["clock"]==load(private/(key+".clock")) and all(r[k]==v for k,v in fixed["content"].items())
               and 1<=len(r["attempts"])<=3,"unsealed choice")
        for n,part in enumerate(r["attempts"]):
            prefix=f"{key}.{n}"
            req=private/(prefix+".request")
            out=private/(prefix+".result")
            sent,returned=load(req),load(out)
            reply=returned["reply"]
            verify(sent["id"]==reply["id"] and prefix not in used and digest(req)==part["sent"]
                   and digest(out)==part["file"] and spec["route"]==sent["route"]==reply["route"]
                   and sent["request"]==reply["request"]==r["input"] and prev<=part["start"]==sent["started"]
                   ==reply["started"] and r["t"]*1000<=part["start"]<=part["end"]==reply["ended"]
                   and part["elapsedMs"]==part["end"]-part["start"] and part["wait"]==returned["wait"]
                   and part["usage"]==reply["usage"] and part["session"]==reply.get("session")
                   and part["response"]==sha256(reply["text"].encode()).hexdigest()==reply["response"],
                   "request or cost changed")
            used.add(prefix)
            charges.append(part)
            prev=part["end"]
            if k:=part["session"]:
                verify(k not in sessions,"session reuse")
                sessions.add(k)
            if part["error"]:
                continue
            verify(n==len(r["attempts"])-1 and reply["turns"]==1 and reply["usage"]["cachedInput"]==0 and
                   reply["selected"]==spec["route"]["model"] and reply["actualModel"] in (None,reply["selected"])
                   and set(reply["steps"])<={"user_input","agent_response","finish","checkpoint","reasoning","thinking"},
                   "not an isolated answer")
            raw=json.loads(reply["text"])
            verify(raw["choice"]==r["choice"] and all(raw[k]==v for k,v in r["decision"].items()
                   if k!="explanation"),"modified decision")
        verify(prev<=r["sealed"] and (r["decision"] is None)==bool(r["attempts"][-1]["error"]),"missing reply")
        prev=r["sealed"]
    for extension in ("request","result"):
        verify(used=={p.stem for p in private.glob(f"{name}-[0-2]-*.{extension}")},"lost attempts")
    costs=data["total"]
    verify(prev<=data["completed"]["at"] and data["completed"]["sessions"]==len(sessions) and
           data["completed"]["root"]==js_hash([r["seal"] for r in data["rows"]]) and
           costs["positions"]==len(data["rows"]) and costs["requests"]==len(charges) and
           costs["failed"]==sum(bool(a["error"]) for a in charges) and
           costs["inferenceMs"]==sum(a["end"]-a["start"] for a in charges) and
           costs["hostMs"]==sum(a["wait"] for a in charges) and
           costs["unknown"]==sum(a["usage"] is None for a in charges),"broken cost chain")
    for source,target in (("input","input"),("output","output"),("cachedInput","cached")):
        verify(sum((a["usage"] or {}).get(source,0) for a in charges)==costs[target],"unaccounted usage")


def fixed(name):
    grid=bounds_ready(name,time.time())
    reg,out=(root/(name+x+".json") for x in ("","-results"))
    spec,data=load(reg),load(out)
    verify(spec["grid"]==grid and spec["name"]==name and spec["route"]==data["route"]
           and data["start"]==load(private/(name+"-start.json")) and digest(reg)==data["start"]["digest"]
           and data["completed"]==load(private/(name+"-completed.json")) and
           stamp(spec["registered"])*1000<data["start"]["at"] and spec["inherited"]==digest(root/"promotion.json")
           ==PROMOTION and original(reg)==reg.read_bytes() and original(out)==out.read_bytes(),"publish decisions")
    head=subprocess.check_output(["git","rev-parse","HEAD"]).decode().strip()
    remote=subprocess.check_output(["git","ls-remote","origin","refs/heads/main"],timeout=45).decode().split()[0]
    verify(remote==head,"not published")
    for file,value in spec["files"].items():
        verify(digest(root/file)==value,"changed source: "+file)
    verify(load(root/"prospect-lag.json")==train(),"could not reconstruct calibrated limits")
    if name!=NAME:
        gate=load(root/(NAME+"-score.json"))["gate"]
        verify(gate["pass"] and gate["needV1"] and spec["v1"]==digest(root/(NAME+"-score.json")),"too early for V1")
    rows=data["rows"]
    verify([r["i"] for r in rows]==sorted(r["i"] for r in rows) and {r["i"] for r in rows}=={0,1,2} and
           len(data["stages"])==9 and data["completed"]["sequence"]==js_hash([v["digest"] for v in data["stages"]]),
           "incomplete sessions")
    last=data["start"]["at"]
    for s in grid:
        i=s["i"]
        expected=["V1"] if name!=NAME else (["V0","V2"] if i%2==0 else ["V2","V0"])
        verify(spec["slots"][i]["order"]==expected,"changed order")
        sequence([r for r in rows if r["i"]==i],expected)
        for j,cut in enumerate(s["cuts"]):
            k=i*3+j
            record=data["stages"][k]
            p=private/f"{name}-{i}-{j}.closed"
            batch=[r for r in rows if (r["i"],r["step"])==(i,j)]
            verify(access(name,i,j)==s and digest(p)==record["digest"] and record["index"]==k and
                   record["cut"]==cut and load(p)==dict(index=k,cut=cut,at=record["at"],
                   seals={r["arm"]:r["seal"] for r in batch}) and record["at"]>=last and
                   all(last<=r["attempts"][0]["start"]<=r["sealed"]<=record["at"] for r in batch),
                   "overlap or premature step")
            last=record["at"]
    verify(last<=data["completed"]["at"],"incomplete clock")
    audit_calls(name,spec,data)
    return spec,data,digest(out)


def collect_lag():
    """Already published B-grade sessions, not independent of prior diagnostics."""
    cells=train()["cells"]
    nov,late=monthly()
    rows=[]
    sessions=0
    for month in [*dates("external"),"2026-11"]:
        grid=late if month=="2026-11" else calendar_group([month])
        sessions+=len(grid)
        for c in cells:
            j=c["step"]
            sign=1 if c["side"]=="long" else -1
            hits={i:offset for i,_,_,offset in first_breaks(grid,j,sign)}
            for i,b in enumerate(grid):
                past=b[stage(j)-75:stage(j),5]
                rv=np.linalg.norm(np.diff(np.log(past)))*10000
                change=(past[-1]/past[0]-1)*10000
                regime=("up" if change>35 else "down" if change< -35 else "range")+(
                    "_fast" if rv>=40 else "_slow")
                diff=hits.get(i,math.inf)
                rows.append((month,regime,c["side"]+str(j),int(i in hits),int(diff+4<=4),
                             int(diff+4<=c["tolerance"]),int(diff+17<=c["tolerance"])))
    def describe_set(vals):
        return dict(n=len(vals),breaks=sum(v[3] for v in vals),plain=sum(v[4] for v in vals),
                    lag=sum(v[5] for v in vals),pressure=sum(v[6] for v in vals))
    def group(index):
        bins=defaultdict(list)
        for r in rows:
            bins[r[index]].append(r)
        return {k:describe_set(v) for k,v in sorted(bins.items())}
    return dict(sessions=sessions,months=group(0),regimes=group(1),cells=group(2),total=describe_set(rows),
        november=nov["sha256"],method="First qualifying 3m range break per side and cut. Next 1m close proxy plus 4bp vs 4 and calibrated tolerance. Pressure adds 17bp instead. Regime from last 75 one-minute closes: +/-35bp change and 40bp realized volatility. Six dependent tests per session. No depth, eligibility, path, executable quote or profit inferred.")

def counterplans(f):
    """Fixed two-lot comparison only. Different timing paths cannot be accumulated."""
    rows={}
    mid=(D(str(f["quote"]["ask"]))+D(str(f["quote"]["bid"])))/2
    for side,sign in [("long",1),("short",-1)]:
        for mode in ["now","range","calibrated"]:
            p=dict(side=side,lots=2,mode=mode,trigger=0,limit=0,stop=0,take=0)
            basis_price=mid if mode=="now" else D(str(ticket_for(f,0,p)["price"]))
            def shift(bp):
                return float((basis_price*(10000+sign*bp)/10000).quantize(D(".1"),rounding=ROUND_HALF_UP))
            p.update(stop=shift(-70),take=shift(110))
            if mode=="now":
                p["limit"]=shift(22)
            rows[side+"-"+mode]=ticket_for(f,0,p)
    return rows


def crossings(minute,case,v):
    """Flag touches of stops or targets inside completed minutes. They do not generate orders."""
    if not case or not v["fills"]:
        return []
    a=v["fills"][0]["at"]
    b=v["fills"][-1]["at"] if not D(v["exposure"]) else math.inf
    return [[t//1000,k] for t,_,_,_,h,l,*_ in minute if t//1000<=b and t//1000+60>a
            for k in ("stop","take") if l<=case[k]<=h]


def score(name):
    spec,d,key=fixed(name)
    who=owner()
    db=get_clickhouse_client()
    core,comparisons,detail,seq,mask,effects=[],[],[],[],[],[]
    for s in spec["grid"]:
        i=s["i"]
        rows=[r for r in d["rows"] if r["i"]==i]
        final=sequence(rows,spec["slots"][i]["order"])
        frames={j:preview(db,s,j) for j in {r["step"] for r in rows}}
        for r in rows:
            f=frames[r["step"]]
            verify(r["prefix"]==f["prefix"],"changed data")
            if r["step"]:
                old=next(q for q in rows if q["arm"]==r["arm"] and q["seal"]==r["previous"])
                verify(recheck_watch(f["facts"],old["decision"]["watch"])==(r["observed"],r["met"]),
                       "wrong watch result")
            if impact:=recheck_plan(r,f["facts"]):
                effects.append(dict(i=i,step=r["step"],**impact))
        m=minute_rows(db,"klines",s["start"],s["end"]-60,s["end"])
        def path(j,t,label,main):
            tape=study(db,s,frames[j]["facts"],t,f"{name}-{i}-{label}")
            result=checked(tape,who)
            (core if main else comparisons).extend((tape,v) for v in result.values())
            entry=dict(label=label,step=j,instruction=t,tape=basis(tape),
                       scenarios={k:{**describe(v),"intraminute":crossings(m,t,v)} for k,v in result.items()})
            return result,entry
        by_arm={}
        trial={}
        for a,r in final.items():
            trial[a],item=path(r["step"],r["instruction"],a,True)
            by_arm[a]=dict(**item,final=r["choice"],error=r["error"])
        other=[]
        if name==NAME:
            for label,ticket in counterplans(frames[0]["facts"]).items():
                other.append(path(0,ticket,label,False)[1])
        for r in rows:
            if r["alternative"]:
                other.append(path(r["step"],r["alternative"],r["arm"]+"-watch-"+str(r["step"]),False)[1])
        seq.append(trial)
        mask.append(all(not r["error"] for r in rows))
        detail.append(dict(i=i,eligiblePair=mask[-1],arms=by_arm,comparisonOnly=other,minutes=signature(m)))
    unknown=sum(status(v)=="unknown" for _,v in core)
    result=dict(name=name,registration=digest(root/(name+".json")),decisions=key,root=d["completed"]["root"],
        thresholds=PROMOTION,nautilus=native(core),comparisonOnly=native(comparisons),matched=sum(mask),
        unresolved=unknown,effects=effects,paths=detail,estimatesOnly=True)
    if name==NAME:
        result["external"]=collect_lag()
    if unknown:
        result["gate"]={"pass":False,"needV1":False,"reason":"unresolved exposure"}
        return result
    actual,paired=combine(seq,mask)
    result.update(portfolios=actual,paired=paired)
    if name==NAME:
        result.update(gate=final_gate(actual,paired,len(seq),len(effects)),
                      pairedGate=assess(paired,len(seq),len(effects),0))
    return result


if __name__=="__main__":
    verify(len(sys.argv)==2,"registered name only")
    print(json.dumps(score(sys.argv[1]),indent=2,allow_nan=False))
