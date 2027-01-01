"""Verify immutable request, usage and session receipts. Never parse rejected answer text."""
from collections import Counter
from hashlib import sha256
import json
from statistics import median
import sys

from verify import digest, load, private, root, verify

EARLY=("diagnostic-1","commitment-1","alternatives-1","reserve-1","flow-1","goal-1")
THIRD="prospect-1"


def read_attempts(name,sessions):
    verify(name in (*EARLY,THIRD),"unexpected scope")
    result=root/("results.json" if name=="diagnostic-1" else name+"-results.json")
    final=private/(name+"-completed.json")
    verify(final.exists() and result.exists(),"only closed, published decision sets")
    route=load(root/"partition.json")["route"]
    rows=load(result)["records" if name=="diagnostic-1" else "rows"]
    checks=[r["seal"] for r in rows]
    verify(sha256(json.dumps(checks,separators=(",",":")).encode()).hexdigest()==load(final)["root"],
           "seal order mismatch")

    def sources(ext):
        return {digest(p):p for p in private.glob(name+"-*."+ext) if not p.name.startswith(name+"-v1-")}
    requests,receipts,seals=sources("request"),sources("result"),sources("seal")
    verify(len(checks)==len(set(checks)) and set(checks)==set(seals),"unaccounted position")
    for row in rows:
        attempts=row["attempts"]
        verify(1<=len(attempts)<=3 and all(a["error"] for a in attempts[:-1]),"unexpected retry")
        for a in attempts:
            file=requests.pop(a.get("sent",a.get("requestFile")),None)
            reply=receipts.pop(a.get("file",a.get("resultFile")),None)
            verify(file and reply==file.with_suffix(".result"),"unmatched response")
            request=load(file)
            r=load(reply)["reply"]
            verify(request["route"]==route and request["request"]==row["input"] and
                   all(r[k]==v for k,v in request.items()) and r["started"]==a["start"]<=a["end"]==r["ended"] and
                   all(r.get(k)==a.get(k) for k in ("turns","session","usage","response","actualModel","receipt")),
                   "metadata changed")
            verify(set(r["steps"])<={"user_input","agent_response","finish"} and
                   (r.get("selected")==route["model"] or (a["error"] and r.get("selected") is None)),
                   "unexpected external step or model")
            if r.get("session"):
                verify(r["session"] not in sessions,"session reused")
                sessions.add(r["session"])
            if not a["error"]:
                verify(r.get("session") and not r["error"] and r["turns"]==1 and
                       r["usage"]["cachedInput"]==0,"changed original admission")
            if not r["error"] and r.get("turns") and r.get("usage"):
                multiple,cached=r["turns"]>1,r["usage"].get("cachedInput",0)>0
                if multiple or cached:
                    reason="multiple_turns_and_cache" if multiple and cached else (
                        "multiple_turns" if multiple else "cached_input")
                    verify(a["error"]==reason,"rejection changed")
    verify(not requests and not receipts,"unaccounted attempt")
    return [dict(arm=row.get("arm",name),attempts=row["attempts"]) for row in rows]


def summary(rows):
    calls=[a for row in rows for a in row["attempts"]]
    accepted=[a for a in calls if not a["error"]]
    rejected=[a for a in calls if a["error"]]
    retried=[a for row in rows for a in row["attempts"][1:]]
    def total(group,field):
        return sum((a["usage"] or {}).get(field,0) for a in group)
    def tokens(group):
        return total(group,"input")+total(group,"output")
    def elapsed(group):
        return sum(a["end"]-a["start"] for a in group)
    def per_valid(value):
        return round(value/len(accepted),2) if accepted else None
    paired=[]
    for row in rows:
        *previous,last=row["attempts"]
        if not last["error"]:
            for a in previous:
                cached=(a["usage"] or {}).get("cachedInput",0)
                if cached:
                    paired.append((a["turns"],abs(cached-last["usage"]["input"])))
    def differences(turns):
        diff=[d for t,d in paired if t==turns]
        return dict(pairs=len(diff),medianAbsoluteTokenDifference=median(diff) if diff else None,
                    within32=sum(d<=32 for d in diff))
    return dict(positions=len(rows),accepted=len(accepted),missing=len(rows)-len(accepted),
                requests=len(calls),retries=len(retried),rejected=len(rejected),reasons=dict(Counter(a["error"] for a in rejected)),
                withSession=sum(bool(a["session"]) for a in calls),unknownUsage=sum(a["usage"] is None for a in calls),
                reportedActualModel=sum(bool(a["actualModel"]) for a in calls),
                input=total(calls,"input"),output=total(calls,"output"),cachedPart=total(calls,"cachedInput"),
                tokens=tokens(calls),rejectedTokens=tokens(rejected),retryTokens=tokens(retried),
                requestMs=elapsed(calls),rejectedMs=elapsed(rejected),acceptedMs=elapsed(accepted),
                msPerValidIncludingFailures=per_valid(elapsed(calls)),tokensPerValidIncludingFailures=per_valid(tokens(calls)),
                medianAcceptedInput=median(a["usage"]["input"] for a in accepted) if accepted else None,
                pairedCacheComparedToAcceptedInput=dict(singleTurn=differences(1),twoTurns=differences(2)))


def audit(third=False):
    groups={}
    sessions=set()
    for name in EARLY+((THIRD,) if third else ()):
        groups[name]=read_attempts(name,sessions)
    totals={name:dict(total=summary(rows),arms={
        arm:summary([row for row in rows if row["arm"]==arm])
        for arm in sorted({row["arm"] for row in rows})}) for name,rows in groups.items()}
    return dict(studies=totals,
                all=summary([r for group in groups.values() for r in group]),
                promotion=summary([r for name,group in groups.items() if name in ("reserve-1","flow-1",THIRD) for r in group]),
                limits="Usage counts only. Cached input is part of input. Retried and rejected are overlapping sets. Unknown usage excluded from totals. Timing covers model requests. Length similarity is not evidence of source, content or contamination. No response rescored.")


if __name__=="__main__":
    verify(sys.argv[1:] in ([],["--third"]),"unsupported scope")
    print(json.dumps(audit(bool(sys.argv[1:])),indent=2,allow_nan=False))
