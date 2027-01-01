"""Verify the withdrawal and the two actual decision packets without running a model."""
from copy import deepcopy
import json
import re
from guard import ROOT,PRIVATE,digest,load,require,stamp
from replay import DEV,load_window,replay_guard
from research_check import check_output,signal
from verify_plans import wire_hash

NAME="transfer-1"


def audit(policy):
    folder=PRIVATE/NAME
    frozen=load(ROOT/(NAME+".json"))
    p=frozen["plan"]
    proof=load(ROOT/(NAME+"-result.json"))
    old=load(ROOT/"research-retirement.json")
    require(all(x["status"]=="suspended" for x in old["withdrawn"]) and len(old["withdrawn"])==2 and
            all(x["visible"]==0 and x["blocked"]==2 for x in proof["checks"]),"NOT_RETIRED")
    require(digest((ROOT/(NAME+".json")).read_bytes())==proof["registration"] and
            proof["source"]==old["instruction"] and p["policyVersion"]==policy.version,"BINDING")
    files=sorted(folder.glob("*.request"),key=lambda f:load(f)["started"])
    previous=0
    tool_calls={}
    seen=set()
    linked=set()
    duration=token=0
    found={}
    actions={}
    windows={}
    correction={r["receipt"] for r in proof["fixes"]}
    for i,(f,item) in enumerate(zip(files,proof["attempts"],strict=True)):
        req=load(f)
        raw=load(f.with_suffix(".response"))
        reply=raw["reply"]
        body=req["body"]
        require(req["lock"]==p["lock"] and body["model"]==p["route"]["model"]==reply["actualModel"] and
                item["request"]==req["hash"]==wire_hash(body) and (i or req["hash"]==p["initial"])
                and wire_hash(reply)==item["receipt"] and not reply.get("error") and
                item["ref"]==digest(reply["requestId"].encode()) and reply["requestId"] not in seen,"BAD_TRACE")
        seen.add(reply["requestId"])
        token+=reply["usage"]["input"]+reply["usage"]["output"]
        duration+=raw["elapsed"]
        tag=f.stem.rsplit("-",1)[0]
        m=json.loads(body["messages"][1]["content"])
        start=m["market"]["start"]
        at=m["observedAt"]
        require(start in DEV[4:] and start+3600<=at<=start+14400 and at==stamp(m["now"])==m["market"]["asOf"]
                and previous<=at and m["identity"]["botId"].startswith("4cdd601e") and
                m["liveMode"]["enabled"] is False and m["liveMode"]["authority"]=="none","CLOCK_OR_LEAK")
        previous=at
        if start not in windows:
            windows[start]=load_window(start)
        rows=windows[start].rows[:(at-start)//60]
        require(rows[-1].t+60==at and rows[-1].close==float_to_d(m["market"]["last"]["close"]),"MARKET")
        require([x["function"]["name"] for x in body["tools"]]==["program" if tag=="open" else "skill"],"BROADER_TOOL")
        if tag=="open":
            require(wire_hash(m["lesson"])==old["instruction"],"CHANGED_LESSON")
        else:
            method,=m["capabilities"]["skills"]
            require(method["executable"] is True and method["definition"]==code and
                    (method["name"],method["version"])==identity,"INVISIBLE_OR_CHANGED")
        if tag not in found:
            found[tag]=body
        for t in body["messages"][2:]:
            if t["role"]=="tool":
                delivered=json.loads(t["content"])
                if "error" in delivered:
                    require(correction,"UNTRACKED_CORRECTION")
                    continue
                ref=delivered["ref"]
                require(ref in tool_calls and tool_calls[ref]["result"]==delivered["result"]
                        and tool_calls[ref]["as_of"]==at,"UNREAD_OR_WRONG_OUTPUT")
                linked.add(ref)
        if item["receipt"] in correction:
            continue
        if reply.get("toolCalls"):
            call,=reply["toolCalls"]
            ref=wire_hash([item["receipt"],call])
            result=load(folder/(ref+".tool"))
            x=result["result"]
            evidence=result["evidence"]
            require(evidence in proof["tools"] and call==result["call"] and evidence["receipt"]==wire_hash(x)
                    and evidence["reply"]==item["receipt"] and evidence["tag"]==tag and x["as_of"]==at
                    and x["status"]=="COMPLETED" and not x["orders_sent"] and not x["orders_authorized"],"OUTPUT")
            args=json.loads(call["arguments"])
            require(not any(args.get(k) for k in ("refs","fromMethod","source","sourceMode")),"WRONG_SOURCE")
            if tag=="open":
                code=args["code"]
                definition=json.loads(code.removeprefix("paired/1 "))
                identity=(args["saveAs"]["name"],args["saveAs"]["version"])
                origin=ref
                require(digest(code.encode())==proof["definition"] and
                        all(r["source"]!=proof["definition"] for r in old["withdrawn"]),"REACTIVATED")
            else:
                require(identity==(args["name"],args["version"]) and call["name"]=="skill","BAD_SKILL")
            require(x["code_hash"]==proof["definition"] and evidence["origin"]==origin,"MISSING_PROVENANCE")
            check_output(rows,definition,x["result"])
            tool_calls[ref]=x
            print(tag,x["result"]["events"],x["result"]["positive"],x["result"]["meanNetBps"])
        else:
            a=json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",reply["text"].strip()))
            row,=[r for r in proof["trace"] if r["receipt"]==item["receipt"]]
            require(row["action"]==a["action"] and row["input"]==wire_hash(m["market"]) and
                    row["asOf"]==at and row["tag"]==tag,"ACTION")
            actions[tag]=a
    require(token==proof["spent"]["tokens"] and len(files)==proof["spent"]["calls"] and
            linked==set(tool_calls) and len(linked)==len(proof["tools"])==proof["usage"]+1,"COST_OR_UNREAD")
    for comparison in proof["comparisons"]:
        n=comparison["window"]-1
        original="original-"+str(n)
        revised="revised-"+str(n)
        before,after=deepcopy(found[original]),deepcopy(found[revised])
        for body in (before,after):
            require(len(body["messages"])==2,"CROSS_ARM")
            body["messages"][1]["content"]=json.loads(body["messages"][1]["content"])
        amendment=after["messages"][1]["content"].pop("amendment")
        require(before==after and amendment=={k:actions["open"][k] for k in ("instruction","applies")} and
                comparison["changed"]==(actions[original]["action"]!=actions[revised]["action"]),"ARM_DRIFT")
        for label,out in zip((original,revised),comparison["decisions"],strict=True):
            require(out["action"]==actions[label]["action"],"WRONG_DECISION")
            if out["action"]=="monitor":
                bars=windows[DEV[n]].rows
                match=next(((bars[i-1].t+60,side) for i in range(61,241)
                    if (side:=signal(bars[:i],definition)[0]) in ("long","short")),None)
                require((out.get("at"),out.get("side"))==match if match else out.get("expired"),"FIRST_TRIGGER")
        print(n+1,comparison["changed"],comparison["decisions"])
    print("Verified",len(files),"requests",token,"tokens",duration,"ms",proof["status"])


def float_to_d(x):
    from decimal import Decimal
    return Decimal(str(x))


if __name__=="__main__":
    with replay_guard() as account:
        audit(account)
