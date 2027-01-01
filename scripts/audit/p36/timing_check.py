"""Verify timing signatures, then compare both monetary implementations at every minute."""
import json
import sys
from decimal import Decimal as D
from fractions import Fraction
from execution_cases import examples
from guard import PRIVATE,ROOT,digest,load,require,seal,stamp
from plans import CASH,SLIPS
from replay import DEV,load_window,replay_guard
from settlement import outcome,percent,reconcile,report
from timing import DELAY,START,pair
from verify_plans import verify_inputs,wire_hash


def signed_commands(tape,policy,name):
    proof=load(ROOT/(name+"-result.json"))
    path=ROOT/(name+".json")
    require(digest(path.read_bytes())==proof["registration"],"UNKNOWN_AUTONOMOUS_RUN")
    responses,_=verify_inputs(name,policy,tape,load(path)["plan"],proof)
    record=next(r["record"] for r in proof["results"] if r["mode"]=="projection")
    require(not record["active"],"LIVE_END")
    commands=[]
    for trace in proof["traces"]:
        if trace["mode"]!="projection":
            continue
        m,a=responses[trace["receipt"]]
        require(trace["asOf"]==m["observedAt"] and trace["action"]==a["action"],"DECISION_DRIFT")
        if a["action"] in ("pass","wait","observe"):
            require(not a.get("signed") and "plan" not in a,"UNSIGNED_ACTION")
            continue
        require(a["signed"] is True and trace["signed"] is True,"SIGNATURE")
        c={k:v for k,v in a.items() if k in ("action","version","plan","stop","signed")}
        if "plan" in c:
            if "version" in c:
                c["replaces"]=c["version"]
            c["version"]=next(e["version"] for e in record["events"] if e["type"]=="submitted"
                              and e["signedBy"]==trace["receipt"])
        commands.append(dict(**c,at=trace["asOf"],receipt=trace["receipt"]))
    return commands,record


def check_base(base,record):
    key=lambda e:(e["type"],e["version"],e["at"],e.get("reason") or "",bool(e.get("ambiguous")))
    require([key(x._asdict()) for x in base.events]==[key(x) for x in record["events"]],"LEAD_PATH_CHANGED")


def alternatives(policy,registration):
    plan=registration["plan"]
    path=ROOT/"timing-1-result.json"
    proof=load(path)
    require(digest((ROOT/"timing-1.json").read_bytes())==proof["registration"]
            and plan["policyVersion"]==policy.version and plan["cutoff"]==START,"TIMING_DRIFT")
    files=sorted((PRIVATE/"timing-1").glob("*.request"),key=lambda f:load(f)["started"])
    autonomous=min(load(f)["started"] for f in (PRIVATE/"plans-3").glob("*.request"))
    heard=set()
    tokens=tools=0
    for i,(file,summary) in enumerate(zip(files,proof["attempts"],strict=True)):
        req=load(file)
        response=load(file.with_suffix(".response"))
        body=req["body"]
        reply=response["reply"]
        m=json.loads(body["messages"][1]["content"])
        require(stamp(registration["registered"][:19]+"Z")*1000<=req["started"]
                and req["started"]+response["elapsed"]<=autonomous,"UNSEALED_ALTERNATIVE")
        require(summary["receipt"]==wire_hash(reply) and summary["request"]==req["hash"]==wire_hash(body)
                and (i or req["hash"]==plan["initial"]) and req["lock"]==plan["lock"] and
                summary["ref"]==digest(reply["requestId"].encode()) and reply["requestId"] not in heard
                and reply["actualModel"]==body["model"]==plan["route"]["model"]
                and reply["usage"]==summary["usage"] and not reply.get("error"),"BAD_RESPONSE")
        heard.add(reply["requestId"])
        require(m["identity"]["botId"].startswith("4cdd601e") and m["liveMode"]["enabled"] is False
                and m["liveMode"]["authority"]=="none" and m["observedAt"]==m["market"]["asOf"]==START
                and proof["input"]==wire_hash(m["market"]) and m["starts"]==plan["timing"]
                and [t["function"]["name"] for t in body["tools"]]==["read_minutes"],"BAD_ENVELOPE")
        tokens+=reply["usage"]["input"]+reply["usage"]["output"]
        for call in reply.get("toolCalls") or ():
            bounds=json.loads(call["arguments"])
            require(call["name"]=="read_minutes" and DEV[2]<=bounds["start"]<bounds["end"]<=START,"TOOL_LEAK")
            tools+=1
    require(len(files)==proof["spent"]["calls"] and tokens==proof["spent"]["tokens"]
            and tools==len(proof["tools"]) and proof["attempts"][-1]["receipt"]==proof["receipt"],
            "TIMING_TOTAL")
    a=pair(policy,load(files[-1].with_suffix(".response"))["reply"]["text"])
    if a is None:
        require(proof["choice"]=="pass","BAD_DECLINE")
        return [],[]
    require(proof["choice"]=="compare" and a["starts"]==plan["timing"],"BAD_PAIR")
    return tuple([dict(at=t,plan=a["plan"],version=1,signed=True,action="submit",receipt=proof["receipt"])]
                 for t in (START,START+DELAY))


def controls(account):
    tape=load_window(DEV[0])
    tests={}
    for label,slip in zip(("base","stress"),SLIPS,strict=True):
        tests[label]={key:report(reconcile(tape,account,cmds,slip=slip)) for key,cmds in examples(tape).items()}
    prior=load_window(DEV[1])
    commands,record=signed_commands(prior,account,"plans-2")
    compared=[]
    for i,slip in enumerate(SLIPS):
        paths=reconcile(prior,account,commands,slip=slip)
        if not i:
            check_base(paths[0],record)
        compared.append(report(paths))
    require(D(compared[0]["netPct"])==D("-0.126072006372"),"CONTROL_CHANGED")
    return dict(engineering=tests,priorAutonomousControl=compared,
                faultAttribution=outcome(0,0,0,True),checks="Two independent implementations compared every event, minute and fee.")


def compare(account):
    registration=load(ROOT/"timing-1.json")
    for f,h in registration["plan"]["files"].items():
        require(digest((ROOT/f).read_bytes())==h,"REGISTERED_FILE_CHANGED")
    early,wait=alternatives(account,registration)
    tape=load_window(DEV[2])
    lead,record=signed_commands(tape,account,"plans-3")
    results={}
    for label,slip in zip(("base","stress"),SLIPS,strict=True):
        views={}
        changes={}
        for k,cmds in (("lead",lead),("early",early),("wait",wait),("cash",[])):
            paths=reconcile(tape,account,cmds,slip=slip)
            if label=="base" and k=="lead":
                check_base(paths[0],record)
            views[k]=report(paths)
            changes[k]=paths[0].equity-CASH
        waiting,action=outcome(changes["lead"],changes["early"],changes["wait"])
        results[label]=dict(paths=views,waiting=waiting if early else "declined",autonomous=action,
            waitMinusEarlyPp=percent(Fraction(changes["wait"]-changes["early"])/Fraction(CASH)))
    return dict(row="P3.6-08",registration=digest((ROOT/"timing-1.json").read_bytes()),
                receipts={k:digest((ROOT/(k+"-result.json")).read_bytes()) for k in ("timing-1","plans-3")},
                controls=digest((ROOT/"execution-controls.json").read_bytes()),slippage=results)


if __name__=="__main__":
    with replay_guard() as policy:
        if sys.argv[1:]==["--controls"]:
            result=controls(policy)
            file=ROOT/"execution-controls.json"
        else:
            require(sys.argv[1:]==["--compare"],"EXPECT_MODE")
            result=compare(policy)
            file=ROOT/"execution-1-result.json"
    seal(file,result)
    print("Verified",file.name,digest(file.read_bytes()))
