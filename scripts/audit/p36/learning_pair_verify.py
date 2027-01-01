"""Reconstruct the later development pair and its closing decision, without inference."""
from copy import deepcopy
from decimal import Decimal
from datetime import datetime
import json
import re
import sys

from guard import PRIVATE, ROOT, digest, load, require, seal, stamp
from learning_verify import verify_stream
from preflight import fingerprint
from replay import DEV, Window, load_window, market, replay_guard, tool
from verify_plans import wire_hash

PAIR = "learning-pair-1"


def first_change(original, revised, start):
    for a,b in zip(original,revised):
        if a["at"]!=b["at"]:
            return None
        if any(a.get(k)!=b.get(k) for k in ("action","next","plan","quantity","stop","version")):
            return dict(minute=(stamp(a["at"])-start)//60,original=a["action"],revised=b["action"])
    return None


def unseal(path,summary,plan,start_ms,ids):
    req=load(path)
    raw=load(path.with_suffix(".response"))
    r=raw["reply"]
    body=req["body"]
    require(req["started"]>=start_ms and req["lock"]==plan["lock"] and req["hash"]==wire_hash(body)==summary["request"]
            and r["requestId"] not in ids and summary["ref"]==digest(r["requestId"].encode())
            and summary["receipt"]==wire_hash(r) and r["actualModel"]==plan["route"]["model"]==body["model"]
            and not r.get("error") and not body.get("reasoning_effort") and r["usage"]==summary["usage"]
            and summary["elapsedMs"]==raw["elapsed"] and r.get("costUsd")==summary["costUsd"]
            and summary==load(path.with_suffix(".summary")),"UNVERIFIED_CALL")
    ids.add(r["requestId"])
    return body,r


def require_pair(a,b,lesson):
    clean=deepcopy(b)
    m=json.loads(clean["messages"][1]["content"])
    require(m.pop("amendment",None)==lesson and m["stage"]=="development_trade" and
            m["replay"]["mode"]=="projection" and not m["replay"]["previous"],"AMENDMENT")
    clean["messages"][1]["content"]=json.dumps(m,ensure_ascii=False,separators=(",",":"))
    require(clean==a,"UNREGISTERED_DIFFERENCE")


def verify(index):
    require(index in (3,4,5),"DEVELOPMENT_ONLY")
    name=f"{PAIR}-{index+1}"
    reg=load(ROOT/(PAIR+".json"))
    plan=reg["plan"]
    started=datetime.fromisoformat(reg["registered"]).timestamp()*1000
    result=load(ROOT/(name+"-result.json"))
    proof=load(PRIVATE/"learning-1"/"review.json")["choice"]
    lesson=proof["lesson"]
    require(result["registration"]==fingerprint(PAIR+".json") and not result["holdoutAuthorized"]
            and not plan["holdoutAuthorized"] and result["index"]==index
            and result["version"]==plan["version"]==proof["version"]==wire_hash(lesson)
            and all(fingerprint(file)==value for file,value in plan["files"].items()),"REGISTRATION")
    t=DEV[index]
    require(stamp(plan["windows"][index-3])==t and DEV[0]+14400<=t,"EARLY_OR_WRONG_WINDOW")
    plan["window"]=t
    ids=set()
    checks={}
    initial={}
    sealed_at=0
    with replay_guard(learning=True) as policy:
        for arm in ("v0","v2"):
            path=PRIVATE/(name+"-"+arm)
            stream=result[arm]
            requests=sorted(path.glob("*.request"),key=lambda x:load(x)["started"])
            require(stream["spent"]["calls"]<=plan["budgetPerArm"]["calls"] and
                    stream["spent"]["tokens"]<=plan["budgetPerArm"]["tokens"],"OVER_BUDGET")
            for i,(f,a) in enumerate(zip(requests,stream["attempts"],strict=True)):
                body,_=unseal(f,a,plan,started,ids)
                m=json.loads(body["messages"][1]["content"])
                require(m["stage"]=="development_trade" and "record" not in m,"LEAKED_REVIEW")
                if i==0:
                    initial[arm]=body
                sealed_at=max(sealed_at,load(f)["started"]+a["elapsedMs"])
            checks[arm]=verify_stream(path.name,index,plan,stream,policy,lesson if arm=="v2" else None)
        require_pair(initial["v0"],initial["v2"],lesson)
        path=PRIVATE/(name+"-judge")
        view=Window(t,tuple(x.visible() for x in load_window(t).rows))
        review=result["review"]
        tokens=elapsed=0
        tools=[]
        expected=[]
        replies=[]
        requests=sorted(path.glob("*.request"),key=lambda x:load(x)["started"])
        for f,a in zip(requests,review["attempts"],strict=True):
            body,r=unseal(f,a,plan,sealed_at,ids)
            tokens+=r["usage"]["input"]+r["usage"]["output"]
            elapsed+=a["elapsedMs"]
            m=json.loads(body["messages"][1]["content"])
            require(m["stage"]=="development_validation_review" and m["market"]==market(view)
                    and m["observedAt"]==t+14400 and m["amendment"]==lesson and m["windowStart"]==t
                    and not m["liveMode"]["enabled"] and m["liveMode"]["authority"]=="none"
                    and [x["function"]["name"] for x in body["tools"]]==["read_minutes"]
                    and digest(body["messages"][0]["content"].split("\nStyle: ")[0].encode())==plan["review"],
                    "REVIEW_STAGE")
            require([json.loads(x["content"]) for x in body["messages"][2:] if x["role"]=="tool"]==expected,"TOOL")
            for call in r.get("toolCalls") or []:
                require(call["name"]=="read_minutes","TOOL")
                out=tool(view,json.loads(call["arguments"]))
                expected.append(out)
                tools.append(wire_hash([call,out]))
            if not r.get("toolCalls"):
                replies.append(r)
                expected=[]
            for arm,key in (("v0","original"),("v2","revised")):
                require(wire_hash(m[key])==result[arm]["trading"]["reviewDigest"],"DIFFERENT_PATH")
            change=first_change(m["original"]["decisions"],m["revised"]["decisions"],t)
            require(change==m["firstComparableDifference"],"DECISION_CHANGE")
        require(1<=len(replies)<=2 and not expected and tools==review["tools"] and
                review["spent"]==dict(calls=len(requests),tokens=tokens) and
                tokens<=plan["reviewBudget"]["tokens"] and len(requests)<=plan["reviewBudget"]["calls"],"VERDICT_MISSING")
        decision=json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",replies[-1]["text"].strip()))
        decision.pop("claim")
        decision.pop("rationale")
        decision["minute"]=decision.pop("changeMinute")
        decision["matched"]=bool(decision["applied"] and change and change["original"]=="pass"
            and change["revised"]=="wait" and decision["minute"]==change["minute"])
        require(decision==result["verdict"],"VERDICT_DRIFT")
        checks["review"]=dict(calls=len(requests),tokens=tokens,ms=elapsed,tools=len(tools))
        differences={k:str(Decimal(checks["v2"][k]["netPct"])-Decimal(checks["v0"][k]["netPct"]))
                     for k in ("base","conservative")}
        return dict(result=fingerprint(name+"-result.json"),index=index,**checks,first=change,verdict=decision,
                    deltaPp=differences,holdoutAuthorized=False)


if __name__=="__main__":
    index=int(sys.argv[1])
    evidence=verify(index)
    seal(ROOT/f"{PAIR}-{index+1}-check.json",evidence)
    print(evidence["verdict"],evidence["first"],evidence["deltaPp"])
