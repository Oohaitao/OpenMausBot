"""Separate post-commit evaluator for the fixed paired flow study. No model or order client."""
from hashlib import sha256
import json
import math
import sys

from flow_read import NAME, bands, permitted, get_clickhouse_client, bounds
from conditional_odds import closest, prior
from reserve import PROMOTION, stamp, verify, load, digest, private, root
from reserve_score import (js_hash, original, ledger, describe, combine, native, quotes,
                           SCOPE, history, TradeStudy, timestamp, status, basis, build, assess)


def choices(rows,arms):
    initial={r["arm"]:r for r in rows if r["step"]==0}
    verify(list(initial)==arms,"missing initial")
    sequence=[(a,0) for a in arms]+[(a,1) for a in arms if initial[a]["follow"]]
    verify([(r["arm"],r["step"]) for r in rows]==sequence,"lost, reordered or repeated review")
    final=dict(initial)
    for r in rows[len(arms):]:
        p=initial[r["arm"]]
        verify(not p["instruction"] and p["seal"]==r["previous"] and not r["follow"],"incorrect follow-up")
        final[r["arm"]]=r
    return final


def review(answer,f):
    k=answer["observe"]
    verify(k in ("buyer15","change15","relativeVolume","mid") and answer["operator"] in ("gt","lt"),
           "no measurable review")
    a=f["facts"]
    x=(a["quote"]["bid"]+a["quote"]["ask"])/2 if k=="mid" else a["features"][k]
    return x,(x-answer["threshold"])*(1 if answer["operator"]=="gt" else -1)>0


def recompute(f,r):
    issued=r["instruction"]
    ticket=issued or r["alternative"]
    verify((issued is not None)==(r["choice"] in ("act","commit") and not r["error"]) and
           not (r["alternative"] and (issued or r["choice"]!="wait" or r["arm"]=="V0")),"incorrect exposure")
    if not ticket:
        verify(not r["affected"],"unearned impact")
        return None
    label=r["decision"]["select"]
    side=ticket["side"]
    verify(not r["error"] and side==r["decision"]["side"] and
           (not issued or (r["choice"]=="act")== (ticket["direction"]=="now")) and
           (r["arm"]!="V0" or r["choice"]=="act"),"incorrect ticket")
    if label!="custom":
        named=next(x for x in f["method"]["menu"] if x["id"]==label)
        verify(r["arm"]!="V0" and (r["arm"]=="V2" or not label.endswith("-tail")) and
               ticket["lots"]<=named["maxLots"] and all(v==named[k] for k,v in ticket.items() if k!="lots"),
               "unrecognized terms")
    if not issued or label!=side+"-tail":
        verify(not r["affected"],"incorrect lesson")
        return None
    q=f["facts"]["quote"]
    mid=(q["ask"]+q["bid"])/2
    sign=1 if side=="long" else -1
    feature=f["facts"]["features"]
    prior_paths,_,signature=closest(prior(),feature,r["step"])[0]
    # Reconstruct the percentile and interpolation without the estimator.
    ds=sorted(max(sign*(1-float(x))*10000 for x in row[2:62]) for row in prior_paths)
    verify(len(ds)==80 and signature==f["method"]["sources"][0],"prior size")
    bp=max(15,math.ceil(.75*ds[59]+.25*ds[60]))
    current=max(22,math.ceil(.6*feature["rv"]))
    def price(distance):
        return math.floor(mid*(1-sign*distance/10000)*10+.5)/10
    verify(bp==f["method"]["gates"][side] and price(bp)==ticket["price"] and
           r["affected"]==(price(bp)!=price(current)),"not a verified price change")
    if r["affected"]:
        return dict(field="trigger",source=signature,priorAdverseBps=bp,geometric=price(current),chosen=price(bp))
    return None


def fixed(name):
    verify(name in (NAME,NAME+"-v1"),"unknown study")
    reg,out=(root/(name+s+".json") for s in ("","-results"))
    spec,data=load(reg),load(out)
    verify(spec["inherited"]==PROMOTION==digest(root/"promotion.json") and
           data["start"]==load(private/(name+"-start.json")) and data["start"]["digest"]==digest(reg) and
           data["completed"]==load(private/(name+"-completed.json")) and
           stamp(spec["registered"])*1000<data["start"]["at"] and data["route"]==spec["route"] and
           original(reg)==reg.read_bytes() and original(out)==out.read_bytes(),"publish all seals before evaluation")
    for file,hash_value in spec["files"].items():
        verify(digest(root/file)==hash_value,"source drift: "+file)
    if name!=NAME:
        verify(load(root/(NAME+"-score.json"))["gate"]["needV1"] and spec["v1"]==digest(root/(NAME+"-score.json")),
               "early V1")
    rows=data["rows"]
    verify([r["i"] for r in rows]==sorted(r["i"] for r in rows) and
           {r["i"] for r in rows}==set(range(len(spec["starts"]))) and
           data["completed"]["root"]==js_hash([r["seal"] for r in rows]),"changed study root")
    last=data["start"]["at"]
    count=inputs=outputs=missing=failures=cached=duration=0
    sessions=set()
    for row in rows:
        i,step,arm=(row[k] for k in ("i","step","arm"))
        t=permitted(name,i,step)
        key=f"{name}-{i:02}-{step}-{arm}"
        seal=private/(key+".seal")
        receipt=load(seal)
        verify(row["seal"]==digest(seal) and row["sealed"]==receipt["at"] and
               all(row[k]==v for k,v in receipt["content"].items()) and
               row["t"]==bounds(t,step)[1] and 1<=len(row["attempts"])<=3 and
               row["clock"]==load(private/(key+".clock")) and
               row["follow"]==(step==0 and row["choice"]=="wait" and not row["error"]),"answer changed")
        for j,a in enumerate(row["attempts"]):
            rfile=private/f"{key}.{j}.result"
            qfile=private/f"{key}.{j}.request"
            rec,sent=load(rfile),load(qfile)
            reply=rec["reply"]
            verify(a["sent"]==digest(qfile) and a["file"]==digest(rfile) and
                   sent["id"]==reply["id"] and sent["started"]==reply["started"]==a["start"]>=last and
                   reply["ended"]==a["end"] and sent["route"]==reply["route"]==spec["route"] and
                   row["input"]==reply["request"]==sent["request"] and reply["usage"]==a["usage"] and
                   a["elapsedMs"]==a["end"]-a["start"] and a["wait"]==rec["wait"] and
                   sha256(reply["text"].encode()).hexdigest()==a["response"],"request drift")
            last=a["end"]
            count+=1
            duration+=a["elapsedMs"]
            if s:=reply.get("session"):
                verify(s not in sessions,"duplicate session")
                sessions.add(s)
            if a["usage"] is None:
                missing+=1
            else:
                inputs+=a["usage"]["input"]
                outputs+=a["usage"]["output"]
                cached+=a["usage"].get("cachedInput",0)
            if a["error"]:
                failures+=1
                continue
            verify(j==len(row["attempts"])-1 and reply["turns"]==1 and reply["usage"]["cachedInput"]==0
                   and reply["selected"]==spec["route"]["model"] and
                   set(reply["steps"])<={"user_input","agent_response","finish","checkpoint","thinking","reasoning"},
                   "bad transport")
            ans=json.loads(reply["text"])
            verify(ans["choice"]==row["choice"] and all(ans[k]==v for k,v in row["decision"].items()
                   if k!="explanation"),"decision drift")
            if ticket:=row["instruction"] or row["alternative"]:
                verify(ans["lots"]==ticket["lots"] and ans["side"]==ticket["side"],"size changed")
                if ans["select"]=="custom":
                    verify(ans["trigger"]==ticket["direction"] and all(ans[k]==ticket[k] for k in
                           ("price","stop","take","life","limit")),"custom terms changed")
        verify(last<=row["sealed"] and (row["attempts"][-1]["error"] is None)==(row["decision"] is not None),
               "absent or late")
        last=row["sealed"]
    verify(data["completed"]["at"]>=last and data["completed"]["sessions"]==len(sessions) and
           [count,inputs,outputs,missing,failures,cached,duration]==[data["total"][k] for k in
               ("requests","input","output","unknown","failed","cached","inferenceMs")],"bad costs")
    for slot in spec["slots"]:
        choices([r for r in rows if r["i"]==slot["i"]],slot["order"])
    return spec,data,digest(out)


def study(db,start,step,ticket,label,f,dev=False):
    _,cutoff,activate,exit_at,end=bounds(start,step)
    if dev:
        verify(start==stamp("2026-12-23T16:30Z") and step==0,"development only")
        exit_at,end=start+125*60,start+135*60
    verify(cutoff==f["facts"]["cutoff"],"cutoff drift")
    qs=quotes(db,start+74*60,end)
    verify(len(qs)==(end-start)//60-74 and all(q.observed_ms//60000*60==start+(j+74)*60
           for j,q in enumerate(qs)),"incomplete independent quote evidence")
    q=f["facts"]["quote"]
    instruction=build(ticket,activate,exit_at,(q["ask"]+q["bid"])/2,label)
    values=sorted([*qs,*([instruction] if instruction else [])],key=timestamp)
    return TradeStudy(scope=SCOPE,start=start+74*60,end=end,events=values)


def final_gate(actual,paired,n,effects):
    main=assess(actual,n,effects,0)
    robust=assess(paired,n,effects,0)
    main["checks"]["completePairResult"]=robust["pass"]
    main["pass"]=main["pass"] and robust["pass"]
    main["needV1"]=main["needV1"] and main["pass"]
    return main


def score(name,owner):
    spec,answers,dec=fixed(name)
    db=get_clickhouse_client()
    paths=[]
    seq=[]
    mask=[]
    details=[]
    effects=[]
    for slot in spec["slots"]:
        i=slot["i"]
        t=spec["starts"][i]
        rows=[r for r in answers["rows"] if r["i"]==i]
        last=choices(rows,slot["order"])
        frames={step:bands(db,t,step) for step in {r["step"] for r in rows}}
        notes=[]
        for row in rows:
            arm,step=row["arm"],row["step"]
            f=frames[step]
            verify(f["prefix"]==row["prefix"],"changed evidence")
            if step:
                first=next(x for x in rows if x["seal"]==row["previous"])
                verify(first["arm"]==arm and review(first["decision"],f)==(row["observed"],row["met"]),
                       "review mismatch")
            if impact:=recompute(f,row):
                effects.append(dict(i=i,step=step,**impact))
            opts=f["method"]["odds"] if arm=="V2" else []
            notes.append(dict(arm=arm,step=step,choice=row["choice"],issue=row["error"],met=row["met"],
                active=row["instruction"] is not None,seenPositive=[v[0] for v in opts if v[7] and v[7]>0],
                positiveBoth=[v[0] for v in opts if all(pair[1] and pair[1]>0 for pair in v[10:12])],
                odds=opts))
        trial={}
        records={}
        for a,r in last.items():
            f=frames[r["step"]]
            tape=study(db,t,r["step"],r["instruction"],f"{name}-{i}-{a}",f)
            vals=ledger(tape,owner)
            paths.extend((tape,v) for v in vals.values())
            trial[a]=vals
            records[a]=dict(tape=basis(tape),final=r["choice"],step=r["step"],instruction=r["instruction"],
                          scenarios={k:describe(v) for k,v in vals.items()})
        seq.append(trial)
        mask.append(all(not r["error"] for r in rows))
        details.append(dict(i=i,eligiblePair=mask[-1],reviews=notes,arms=records))
    unknown=sum(status(v)=="unknown" for _,v in paths)
    result=dict(name=name,registration=digest(root/(name+".json")),decisions=dec,root=answers["completed"]["root"],
                thresholds=PROMOTION,nautilus=native(paths),matched=sum(mask),unresolved=unknown,effects=effects,
                paths=details,estimatesOnly=True)
    if unknown:
        result["gate"]=dict(needV1=False,reason="incomplete or missing exposure evidence")
        result["gate"]["pass"]=False
        return result
    actual,paired=combine(seq,mask)
    result.update(portfolios=actual,paired=paired)
    if name==NAME:
        result.update(gate=final_gate(actual,paired,len(seq),len(effects)),pairedGate=assess(paired,len(seq),len(effects),0))
    return result


if __name__=="__main__":
    verify(len(sys.argv)==2 and sys.argv[1] in (NAME,NAME+"-v1"),"explicit study")
    print(json.dumps(score(sys.argv[1],history()["owner"]),indent=2,allow_nan=False))
