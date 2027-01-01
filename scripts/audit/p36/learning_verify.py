"""Verify private replies, selected minutes and two independent account paths. Never dispatch."""
import json
import sys
from decimal import Decimal as D

from decision import parse
from guard import ROOT, PRIVATE, digest, require, load, seal, stamp
from learning import point
from replay import DEV, Window, load_window, replay_guard, market, tool
from settlement import reconcile, report
from verify_plans import wire_hash


def verify_stream(name,index,plan,result,policy,amendment=None):
    directory=PRIVATE/name
    tape=load_window(DEV[index])
    require(plan["policyVersion"]==policy.version and plan["window"]==tape.start,"SCOPE")
    attempts=result["attempts"]
    proof=result["trading"]
    rows={x["receipt"]:x for x in proof["trace"]}
    seen=set()
    chain=[]
    commands=[]
    tokens=ms=version=0
    tools=[]
    report_at_end=None
    expected_tools=[]
    last_time=0
    for f,a in zip(sorted(directory.glob("*.request"),key=lambda f:load(f)["started"]),attempts,strict=True):
        req=load(f)
        raw=load(f.with_suffix(".response"))
        r=raw["reply"]
        h=wire_hash(r)
        body=req["body"]
        require(r.get("requestId") and r["requestId"] not in seen and req["lock"]==plan["lock"] and
                not r.get("error") and r["actualModel"]==body["model"]==plan["route"]["model"] and
                not body.get("reasoning_effort") and req["hash"]==wire_hash(body)==a["request"] and
                a["receipt"]==h and a["ref"]==digest(r["requestId"].encode()) and a["usage"]==r["usage"] and
                a["elapsedMs"]==raw["elapsed"] and a["costUsd"]==r.get("costUsd"),"RECEIPT")
        seen.add(r["requestId"])
        tokens+=a["usage"]["input"]+a["usage"]["output"]
        ms+=a["elapsedMs"]
        m=json.loads(body["messages"][1]["content"])
        at=m["observedAt"]
        require(last_time<=at==stamp(m["now"]) and tape.start+3600<=at<=tape.start+14400 and at%60==0,"CUTOFF")
        last_time=at
        view=Window(tape.start,tuple(x.visible() for x in tape.rows[:(at-tape.start)//60]))
        require(m["market"]==market(view) and m["identity"]["botId"].startswith("4cdd601e")
                and not m["liveMode"]["enabled"] and m["liveMode"]["authority"]=="none"
                and [t["function"]["name"] for t in body["tools"]]==["read_minutes"],"ROLE_OR_MARKET")
        displayed=m["capital"]["limits"]
        actual=policy.limits.model_dump()
        require(set(displayed)==set(actual) and all(displayed[k]==v if k.endswith("_leverage") else
                displayed[k].endswith("%") and D(displayed[k][:-1])==D(str(v))*100 for k,v in actual.items()),"RISK")
        require([json.loads(x["content"]) for x in body["messages"][2:] if x["role"]=="tool"]==expected_tools,
                "TOOL_CONTINUATION")
        for call in r.get("toolCalls") or []:
            require(call["name"]=="read_minutes","UNREGISTERED_TOOL")
            out=tool(view,json.loads(call["arguments"]))
            tools.append(wire_hash([call,out]))
            expected_tools.append(out)
        if not r.get("toolCalls"):
            expected_tools=[]
        if m["stage"]=="development_review":
            require(at==tape.start+14400 and len(chain)==len(rows) and "amendment" not in m,"PREMATURE_REVIEW")
            report_at_end=point(policy,index,chain,"review")
            require(m["record"]==report_at_end,"REVIEW_DRIFT")
            continue
        require(m["stage"]=="development_trade" and m.get("amendment")==amendment and report_at_end is None,"STAGE")
        p=point(policy,index,chain,"trade")
        require(p["replay"]==m["replay"] and p["rules"]==m["instrument"] and p["summary"]["at"]==at,"STATE")
        if h not in rows:
            require(r.get("toolCalls") or proof.get("fix")==h,"UNACCOUNTED_RESPONSE")
            continue
        x=proof["trace"][len(chain)]
        ans=parse(r["text"])
        require(h==x["receipt"] and x["request"]==req["hash"] and ans["action"]==x["action"] and
                x["n"]==p["n"] and x["event"]==p["replay"]["event"],"TRACE")
        chain.append(dict(id=p["id"],at=at,text=r["text"],receipt=h))
        after=point(policy,index,chain,"trade")
        require(after["summary"]["proof"]==x["proof"],"REPLAY_DRIFT")
        if ans.get("signed"):
            c={k:v for k,v in ans.items() if k not in ("thesis","counter","claim","next")}
            if "plan" in c:
                if "version" in c:
                    c["replaces"]=c["version"]
                version+=1
                c["version"]=version
            for event in after["summary"]["events"]:
                if event["type"] in ("added","reduced") and event["signedBy"]==h:
                    version=event["version"]
            commands.append(dict(**c,at=at,receipt=h))
    require(len(seen)==len(attempts) and result["spent"]==dict(calls=len(attempts),tokens=tokens)
            and tools==result["tools"] and not expected_tools and len(chain)==len(rows),"COVERAGE")
    record=point(policy,index,chain,"review")
    require(record["proof"]==proof["proof"] and wire_hash(record)==proof["reviewDigest"],"TERMINAL")
    outcomes=[]
    for slip in (D(".0004"),D(".0017")):
        paths=reconcile(tape,policy,commands,slip=slip)
        if not outcomes:
            require(D(record["cashAfterFees"])==paths[0].equity and D(record["fees"])==paths[0].fees and
                    [(x["type"],x["at"],x["version"]) for x in record["events"]]==
                    [(e.type,e.at,e.version) for e in paths[0].events],"SETTLEMENT")
        outcomes.append(report(paths))
    return dict(base=outcomes[0],conservative=outcomes[1],calls=len(seen),tokens=tokens,ms=ms,tools=len(tools),
                proof=proof["proof"],signed=len(commands),decisions=len(chain))


def formation():
    name="learning-1"
    plan=load(ROOT/(name+".json"))["plan"]
    result=load(ROOT/(name+"-result.json"))
    require(result["registration"]==digest((ROOT/(name+".json")).read_bytes())
            and plan["initial"]==result["attempts"][0]["request"] and not result["holdoutAuthorized"],"PLAN")
    with replay_guard(learning=True) as policy:
        checked=verify_stream(name,0,plan,result,policy)
        receipt=load(PRIVATE/name/"review.json")
        require(receipt["receipt"]==result["review"]["receipt"]==result["attempts"][-1]["receipt"] and
                (receipt["choice"] or {}).get("version")==result["review"]["version"],"REVIEW")
    return checked


if __name__=="__main__":
    if sys.argv[1:]==["formation"]:
        result=formation()
        seal(ROOT/"learning-1-check.json",result)
        print(result["decisions"],result["signed"],result["base"]["netPct"],result["conservative"]["netPct"])
