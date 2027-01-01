"""Reconstruct a development prefix solely from claimed attempts. Never extend a missing decision."""
from collections import Counter
from datetime import datetime
from decimal import Decimal as D
import json
from guard import PRIVATE, ROOT, load, require, digest, iso, stamp
from decision import parse
from learning import point
from learning_pair_verify import PAIR, require_pair, unseal, first_change
from learning_attribution import summarize, split, trades, pp
from learning_exits import commands
from settlement import reconcile
from replay import replay_guard, DEV, load_window, market, Window, tool
from verify_plans import wire_hash


def settled_prefix(path,tape,policy,chain,state):
    # Stop the instruction list at the last known flat checkpoint. Do not
    # liquidate an open position or assume a missing decision was a pass.
    require(not state["summary"]["active"],"ACTIVE_CHECKPOINT")
    trace=[dict(receipt=x["receipt"],n=(x["at"]-tape.start)//60,action=parse(x["text"])["action"])
           for x in chain]
    events=state["summary"]["events"]
    signed=list(commands(path,{"trading":{"trace":trace}},tape.start,{"base":{"events":events}}))
    run=reconcile(tape,policy,signed)[0]
    require([(e.type,e.at,e.version) for e in run.events]==
            [(e["type"],e["at"],e["version"]) for e in events] and
            all(e.at<=state["summary"]["at"] for e in run.events) and
            run.equity==D(state["replay"]["cash"]),"CLOSED_TRADES_DRIFT")
    alternatives=[]
    for e in run.events:
        if e.type!="exited" or e.reason!="exit":
            continue
        prior=[c for c in signed if c["at"]<e.at]
        minute=(e.at-tape.start)//60
        paths=reconcile(tape,policy,prior)
        require(all(p.marks[:minute]==run.marks[:minute] and p.events[-1].type=="exited" and
                    p.events[-1].reason!="exit" for p in paths),"ALTERNATIVE_DRIFT")
        # Report no alternative that was still open at the cutoff.
        known=all(p.events[-1].at<=state["summary"]["at"] for p in paths)
        alternatives.append(dict(exitMinute=minute,closedByCheckpoint=known,
            protectedExit=paths[0].events[-1].reason if known else None,
            holdMinusExitPp=pp(paths[0].equity-run.marks[minute].cash) if known else None))
    return trades(run),alternatives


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
    flat=state
    for i,f in enumerate(inputs):
        request=load(f)
        body=request["body"]
        require(request["lock"]==plan["lock"] and request["started"]>=start and
                request["hash"]==wire_hash(body) and body["model"]==plan["route"]["model"],"CLAIM_DRIFT")
        if i==0:
            first=body
        m=json.loads(body["messages"][1]["content"])
        at=m["observedAt"]
        require(state["id"] and at==state["summary"]["at"]==stamp(m["now"]) and m["replay"]==state["replay"] and
                m.get("amendment")== (lesson if arm=="v2" else None) and m["stage"]=="development_trade" and
                m["identity"]["botId"].startswith("4cdd601e") and m["instrument"]==state["rules"] and
                [t["function"]["name"] for t in body["tools"]]==["read_minutes"] and "record" not in m and
                not m["liveMode"]["enabled"] and m["liveMode"]["authority"]=="none","PREFIX_INPUT")
        displayed=m["capital"]["limits"]
        actual=policy.limits.model_dump()
        require(set(displayed)==set(actual) and all(displayed[k]==v if k.endswith("_leverage") else
                displayed[k].endswith("%") and D(displayed[k][:-1])==D(str(v))*100 for k,v in actual.items()),"RISK")
        view=Window(tape.start,tuple(x.visible() for x in tape.rows[:state["n"]]))
        require(m["market"]==market(view) and pending==[json.loads(x["content"]) for x in body["messages"][2:]
                if x["role"]=="tool"],"TOOL_OR_MARKET")
        if not f.with_suffix(".summary").exists():
            require(i==len(inputs)-1,"UNKNOWN_RESUBMISSION")
            claim=dict(request=request["hash"],response=f.with_suffix(".response").exists())
            break
        summary=load(f.with_suffix(".summary"))
        _,r=unseal(f,summary,plan,start,ids)
        calls.append(summary)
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
        if not state["summary"]["active"]:
            flat=state
    budget=plan["budgetPerArm"]
    tokens=sum(r["usage"]["input"]+r["usage"]["output"] for r in calls)
    require(len(inputs)<=budget["calls"] and tokens<=budget["tokens"],"BUDGET")
    events=state["summary"]["events"]
    end=state["replay"]
    closed,exits=settled_prefix(path,tape,policy,chain[:flat["summary"]["decisions"]],flat)
    decisions=[dict(at=iso(x["at"]),**parse(x["text"])) for x in chain]
    return first,closed,decisions,dict(calls=len(calls),tokens=tokens,elapsedMs=sum(a["elapsedMs"] for a in calls),
        tools=tools,unfinishedTools=len(pending),unknown=claim,corrections=corrections,
        receipts=digest(calls),proof=state["summary"]["proof"],decisions=len(chain),actions=dict(Counter(answers)),
        events=dict(Counter(e["type"] for e in events)),active=state["summary"]["active"],
        closedBaseTrades=summarize(closed,tape.start),lastFlatMinute=flat["n"],baseExitChecks=exits,
        nextMinute=state["n"] if state["id"] else None,reason=end["event"],
        markedNetPct=str((D(end["totalMarginEquity"])-10000)/100),complete=not state["id"] and claim is None)


def reconstruct(index):
    ids=set()
    with replay_guard(learning=True) as policy:
        a,x,original,v0=prefix(policy,index,"v0",ids)
        b,y,revised,v2=prefix(policy,index,"v2",ids)
        require_pair(a,b,load(PRIVATE/"learning-1"/"review.json")["choice"]["lesson"])
        return dict(index=index,v0=v0,v2=v2,first=first_change(original,revised,DEV[index]),
                    firstTradeDelta=split(x,y),holdoutAuthorized=False,independentScore=None)
