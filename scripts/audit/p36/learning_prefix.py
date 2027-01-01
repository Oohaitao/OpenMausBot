"""Reconstruct a development prefix solely from claimed attempts. Never extend a missing decision."""
from collections import Counter
from datetime import datetime
from decimal import Decimal as D
import json
from guard import PRIVATE, ROOT, load, require, digest
from decision import parse
from learning import point
from learning_pair_verify import PAIR, require_pair, unseal
from replay import replay_guard, DEV, load_window, market, Window, tool
from verify_plans import wire_hash


def prefix(policy,index,arm,ids):
    require(index in (3,4,5) and arm in ("v0","v2"),"DEVELOPMENT_ONLY")
    reg=load(ROOT/(PAIR+".json"))
    plan=reg["plan"]
    start=datetime.fromisoformat(reg["registered"]).timestamp()*1000
    lesson=load(PRIVATE/"learning-1"/"review.json")["choice"]["lesson"]
    require(wire_hash(lesson)==plan["version"] and plan["policyVersion"]==policy.version,"WRONG_CANDIDATE")
    tape=load_window(DEV[index])
    path=PRIVATE/f"{PAIR}-{index+1}-{arm}"
    inputs=sorted(path.glob("*.request"),key=lambda x:load(x)["started"])
    require(inputs,"MISSING_ARM")
    chain=[]
    answers=[]
    corrections=[]
    calls=[]
    pending=[]
    tools=0
    claim=None
    first=None
    state=point(policy,index,chain,"trade")
    for i,f in enumerate(inputs):
        if not f.with_suffix(".summary").exists():
            require(i==len(inputs)-1,"UNKNOWN_RESUBMISSION")
            claim=dict(request=load(f)["hash"],response=f.with_suffix(".response").exists())
            break
        summary=load(f.with_suffix(".summary"))
        body,r=unseal(f,summary,plan,start,ids)
        if i==0:
            first=body
        calls.append(summary)
        m=json.loads(body["messages"][1]["content"])
        at=m["observedAt"]
        require(state["id"] and at==state["summary"]["at"] and m["replay"]==state["replay"] and
                m.get("amendment")== (lesson if arm=="v2" else None) and m["stage"]=="development_trade"
                and not m["liveMode"]["enabled"] and m["liveMode"]["authority"]=="none","PREFIX_INPUT")
        view=Window(tape.start,tuple(x.visible() for x in tape.rows[:state["n"]]))
        require(m["market"]==market(view) and pending==[json.loads(x["content"]) for x in body["messages"][2:]
                if x["role"]=="tool"],"TOOL_OR_MARKET")
        for call in r.get("toolCalls") or []:
            require(call["name"]=="read_minutes","TOOL")
            pending.append(tool(view,json.loads(call["arguments"])))
            tools+=1
        if r.get("toolCalls"):
            continue
        pending=[]
        step=dict(id=state["id"],at=at,receipt=summary["receipt"],text=r["text"])
        after=point(policy,index,[*chain,step],"trade")
        if after.get("error"):
            corrections.append(dict(at=at,reason=after["error"],receipt=step["receipt"]))
            require(len(corrections)<=2 and (len(corrections)<2 or i==len(inputs)-1),"CORRECTION_DRIFT")
            continue
        answers.append(parse(step["text"])["action"])
        chain.append(step)
        state=after
    budget=plan["budgetPerArm"]
    tokens=sum(r["usage"]["input"]+r["usage"]["output"] for r in calls)
    require(len(inputs)<=budget["calls"] and tokens<=budget["tokens"],"BUDGET")
    events=state["summary"]["events"]
    end=state["replay"]
    return first,dict(calls=len(calls),tokens=tokens,elapsedMs=sum(a["elapsedMs"] for a in calls),
        tools=tools,unfinishedTools=len(pending),unknown=claim,corrections=corrections,
        receipts=digest(calls),proof=state["summary"]["proof"],decisions=len(chain),actions=dict(Counter(answers)),
        events=dict(Counter(e["type"] for e in events)),active=state["summary"]["active"],
        nextMinute=state["n"] if state["id"] else None,reason=end["event"],
        markedNetPct=str((D(end["totalMarginEquity"])-10000)/100),complete=not state["id"] and claim is None)


def reconstruct(index):
    ids=set()
    with replay_guard(learning=True) as policy:
        a,v0=prefix(policy,index,"v0",ids)
        b,v2=prefix(policy,index,"v2",ids)
        require_pair(a,b,load(PRIVATE/"learning-1"/"review.json")["choice"]["lesson"])
        return dict(index=index,v0=v0,v2=v2,holdoutAuthorized=False,independentScore=None)
