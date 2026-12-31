"""Open outcomes only after all matched choices have immutable, published fingerprints."""
from hashlib import sha256
import json
import subprocess
import sys

from advance import (assess, portfolio, build, verify_eligibility, checked_tape, status,
                     TradeStudy, timestamp, FRACTION, basis)
from reserve import PROMOTION, stamp, verify, load, digest, private, root
from reserve_read import NAME, frame, permitted, validate_files
from scenario_review import (SCOPE, quotes, get_clickhouse_client, history, audited, native, summarize)


def js_hash(data):
    return sha256(json.dumps(data,separators=(",",":")).encode()).hexdigest()


def original(path):
    return subprocess.check_output(["git","show","HEAD:"+str(path.relative_to(root.parents[2]))])


def fixed(name):
    verify(name in (NAME,NAME+"-v1"),"unknown comparison")
    reg,dec=(root/(name+s+".json") for s in ("","-results"))
    r,d=load(reg),load(dec)
    verify(d["start"]==load(private/(name+"-start.json")) and d["start"]["digest"]==digest(reg)
           and d["completed"]==load(private/(name+"-completed.json")) and
           stamp(r["registered"])*1000<d["start"]["at"] and r["inherited"]==PROMOTION and
           d["route"]==r["route"] and original(reg)==reg.read_bytes() and original(dec)==dec.read_bytes(),
           "unpublished or incomplete choices")
    sources=dict(r["files"])
    if name==NAME:
        patch=root/"reserve-ordering.json"
        info=load(patch)
        receipt=load(private/"reserve-ordering-start.json")
        verify(info["original"]==digest(reg) and receipt["digest"]==digest(patch)
               and original(patch)==patch.read_bytes() and
               set(info["changes"])=={"reserve-judge.ts","reserve_read.py","reserve_score.py"}
               and d["rows"][1]["sealed"]<stamp(info["registered"])*1000<receipt["at"]
               <=d["rows"][2]["attempts"][0]["start"], "unregistered ordering repair")
        sources.update(info["changes"])
    for file,expected in sources.items():
        verify(digest(root/file)==expected,"changed control: "+file)
    if name!=NAME:
        verify(r["v1"]==digest(root/(NAME+"-score.json")) and
               load(root/(NAME+"-score.json"))["gate"]["needV1"],"premature ablation")
    starts=validate_files()
    order=[(i,a) for i,s in enumerate(r["slots"]) for a in s["order"]]
    verify(order==[(x["i"],x["arm"]) for x in d["rows"]] and
           len(order)==len(set(order))==len(starts)*(2 if name==NAME else 1),"changed sequence")
    sessions=set()
    calls=inputs=outputs=errors=missing=0
    last=d["start"]["at"]
    for row in d["rows"]:
        stem=f'{name}-{row["i"]:02}-{row["arm"]}'
        seal=private/(stem+".seal")
        receipt=load(seal)
        verify(row["seal"]==digest(seal) and row["sealed"]==receipt["at"] and
               all(row[k]==v for k,v in receipt["content"].items()) and
               row["t"]==starts[row["i"]]+10800 and 1<=len(row["attempts"])<=3,"seal changed")
        for j,a in enumerate(row["attempts"]):
            file=private/f"{stem}.{j}.result"
            req=private/f"{stem}.{j}.request"
            reply,sent=load(file)["reply"],load(req)
            verify(a["sent"]==digest(req) and a["file"]==digest(file) and
                   sent["id"]==reply["id"] and sent["started"]==reply["started"]==a["start"]>=last and
                   reply["ended"]==a["end"] and sent["route"]==reply["route"]==r["route"] and
                   row["input"]==reply["request"]==sent["request"] and reply["usage"]==a["usage"]
                   and sha256(reply["text"].encode()).hexdigest()==a["response"],"request changed")
            last=a["end"]
            calls+=1
            if reply.get("session"):
                verify(reply["session"] not in sessions,"shared session")
                sessions.add(reply["session"])
            if a["usage"] is None:
                missing+=1
            else:
                inputs+=a["usage"]["input"]
                outputs+=a["usage"]["output"]
            if a["error"]:
                errors+=1
                continue
            verify(j==len(row["attempts"])-1 and reply["turns"]==1 and reply["usage"]["cachedInput"]==0
                   and reply["selected"]==r["route"]["model"] and
                   set(reply["steps"])<={"user_input","agent_response","finish","checkpoint","reasoning","thinking"},
                   "bad transport")
            answer=json.loads(reply["text"])
            verify(answer["choice"]==row["choice"] and answer["select"]==row["decision"]["select"] and
                   answer["side"]==row["decision"]["side"] and answer["outlook"]==row["decision"]["outlook"],
                   "changed intent")
            verify((row["instruction"] is not None)==
                   (answer["choice"] in ("act","commit") and not row["error"]), "invalid action conversion")
            priced=row["instruction"] or row["alternative"]
            if priced:
                verify(answer["lots"]==priced["lots"] and answer["side"]==priced["side"],"silent resize")
                if answer["select"]=="custom":
                    verify(all(answer[k]==priced[k] for k in ("limit","price","stop","take","life"))
                           and answer["trigger"]==priced["direction"], "custom terms changed")
        verify(last<=row["sealed"] and (row["attempts"][-1]["error"] is None)==(row["decision"] is not None),
               "unsealed, dropped or invented answer")
        last=row["sealed"]
    total=d["total"]
    verify(js_hash([row["seal"] for row in d["rows"]])==d["completed"]["root"] and
           d["completed"]["at"]>=last and len(sessions)==d["completed"]["sessions"] and
           [calls,inputs,outputs,errors,missing]==[total[k] for k in ("requests","input","output","failed","unknown")],
           "inconsistent cost or root")
    return r,d,digest(dec)


def affected(f,row):
    """Evidence must change an actual decision field, not just a narrative."""
    t=row["instruction"]
    if not t or row["arm"]!="V2" or row["decision"]["select"]!=t["side"]+"-history":
        verify(not row["affected"],"unearned lesson")
        return None
    side=1 if t["side"]=="long" else -1
    mid=f["evidence"]["recentMid"][-1]
    prior=f["history"]["down" if side==1 else "up"][1]
    old=int(mid*(1-side*max(35,.6*f["rms"])/10000)*10+.5)/10
    change=int(mid*(1-side*prior/10000)*10+.5)/10
    verify(t["price"]==change and (old!=change)==row["affected"],"empirical field mismatch")
    if change==old:
        return None
    return dict(field="trigger",priorAdverseMedianBps=prior,currentOnly=old,chosen=change,
                source=digest(root/"past-market.json"))


def ledger(tape,owner):
    x=checked_tape(tape)
    out=audited(tape,owner)
    verify(x==out["inputs"]==basis(tape) and set(out["scenarios"])==set(FRACTION),
           "replay identity mismatch")
    for v in out["scenarios"].values():
        verify_eligibility(tape,v)
    return out["scenarios"]


def describe(v):
    return {**summarize(v),"status":status(v),"orderCount":len(v["orders"]),
            "duplicates":v["duplicates"],"marks":len(v["equity"]),
            "ordersSignature":js_hash([x["key"] for x in v["orders"]])}


def cash(s,e):
    return dict(equity=[[s,"10000"],[e,"10000"]],pnl="0",exposure="0",duplicates=0,unresolved=[])


def combine(seq,mask):
    actual={a:{k:portfolio([x[a][k] for x in seq]) for k in FRACTION} for a in seq[0]}
    paired={a:{k:portfolio([x[a][k] if ok else cash(x[a][k]["equity"][0][0],x[a][k]["equity"][-1][0])
                     for x,ok in zip(seq,mask,strict=True)]) for k in FRACTION} for a in seq[0]}
    return actual,paired


def score(name,owner):
    reg,d,dec=fixed(name)
    db=get_clickhouse_client()
    n=len(reg["starts"])
    seq=[]
    paired=[]
    traces=[]
    effects=[]
    paths=[]
    missing=0
    for i in range(n):
        start=permitted(i,name)
        f=frame(db,start)
        cutoff=start+10800
        q=quotes(db,start+164*60,start+430*60)
        verify(len(q)==266 and all(x.observed_ms//60000*60==start+(164+j)*60 for j,x in enumerate(q)),
               "incomplete book")
        trial={}
        desc={}
        pair=True
        for row in [r for r in d["rows"] if r["i"]==i]:
            arm=row["arm"]
            verify(arm not in trial and f["prefix"]==row["prefix"] and
                   not (row["error"] and row["instruction"]),"decision drift")
            pair=pair and not row["error"]
            if item:=affected(f,row):
                effects.append(dict(i=i,**item))
            order=build(row["instruction"],cutoff+120,cutoff+14400,f["evidence"]["recentMid"][-1],name+"-"+str(i)+"-"+arm)
            items=sorted([*q,*([order] if order else [])],key=timestamp)
            tape=TradeStudy(scope=SCOPE,start=start+164*60,end=start+430*60,events=items)
            results=ledger(tape,owner)
            trial[arm]=results
            paths.extend((tape,v) for v in results.values())
            missing+=sum(status(v)=="unknown" for v in results.values())
            desc[arm]=dict(choice=row["choice"],issue=row["error"],instruction=row["instruction"],tape=basis(tape),
                           scenarios={k:describe(v) for k,v in results.items()})
        seq.append(trial)
        paired.append(pair)
        traces.append(dict(i=i,cutoff=cutoff,regime=f["history"]["state"],validPair=pair,
                           quoteCount=len(q),arms=desc))
    counts=native(paths)
    result=dict(study=name,registration=digest(root/(name+".json")),decisions=dec,root=d["completed"]["root"],
                thresholds=PROMOTION,nautilus=counts,unresolved=missing,paths=traces,
                effects=effects,matched=sum(paired),estimatesOnly=True,
                eligibleCosts="Fixed starting equity. Intraperiod mid marks plus actual spread and scenario slippage, assumed taker commissions, no crossed settlement. No official PnL.")
    if missing:
        result.update(gate={"pass":False,"needV1":False,"reason":"incomplete or missing position evidence"})
        return result
    actual,robust=combine(seq,paired)
    result.update(portfolios=actual,matchedContributions=robust)
    if name==NAME:
        sensitivity=assess(robust,n,len(effects),0)
        result.update(gate=assess(actual,n,len(effects),int(not sensitivity["pass"])),
                      pairedGate=sensitivity)
    return result


if __name__=="__main__":
    verify(len(sys.argv)==2 and sys.argv[1] in (NAME,NAME+"-v1"),"explicit post-seal comparison only")
    print(json.dumps(score(sys.argv[1],history()["owner"]),indent=2))
