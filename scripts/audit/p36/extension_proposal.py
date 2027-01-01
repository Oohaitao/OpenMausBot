"""New post-close formation question on the last development record only. Never replay an inference."""
import json
import sys

from formation_verify import portable, registered
from guard import ROOT, PRIVATE, require, load, seal, digest
from memory_audit import published
from paired_receipts import static, decode
from paired_verify import settled_session, start_time
from learning_pair_verify import unseal
from preflight import fingerprint
from replay import DEV, replay_guard, load_window, Window, market, tool
from trade_memory import point
from verify_plans import wire_hash

NAME="extension-proposal"


def source(policy):
    calendar=published("extension-calendar.json")
    paths=published("paired-2-6-paths.json")
    check=published("paired-2-6-check.json")
    verdict=published("paired-2-6-verdict.json")
    require(policy.version==calendar["policyVersion"] and not calendar["holdoutAuthorized"] and
            verdict["disposition"]=="insufficient" and not verdict["holdoutAuthorized"] and
            verdict["check"]==fingerprint("paired-2-6-check.json") and
            check["paths"]==fingerprint("paired-2-6-paths.json"),"SOURCE_DRIFT")
    stream=paths["v2"]["trading"]
    answers={}
    for f in (PRIVATE/"paired-2-6-v2").glob("*.response"):
        r=load(f)["reply"]
        answers[wire_hash(r)]=r
    chain=[]
    p=point(policy,5,chain)
    for row in stream["trace"]:
        r=answers[row["receipt"]]
        require(p["id"] and p["n"]==row["n"] and not r.get("error"),"UNVERIFIED_SOURCE")
        chain.append(dict(id=p["id"],at=p["summary"]["at"],receipt=row["receipt"],text=r["text"]))
        p=point(policy,5,chain)
        require(p["summary"]["proof"]==row["proof"],"UNVERIFIED_DECISION")
    require(not p["id"] and not p["summary"]["active"],"INCOMPLETE")
    record=point(policy,5,chain,"review")
    facts=record.pop("closedTrades")
    require(wire_hash(record)==stream["reviewDigest"] and record["cutoff"]==DEV[5]+14400 and
            record==load(PRIVATE/"paired-2-6-session"/"paths.json")["revised"] and
            len(facts)==len(check["v2"]["closed"]) and all(
            all(a[k]==b[k] for k in ("netPct","feePct")) and a["reason"]==b["exit"]
            for a,b in zip(facts,check["v2"]["closed"],strict=True)),"REVIEW_CHANGED")
    # The review receives only its own actual history and realized results. No other path or post-hoc alternatives.
    del record["proof"]
    return record | {"closedTrades":facts}


def verify():
    plan,registered_at=registered(NAME)
    start,end=settled_session(PRIVATE/(NAME+"-session"),registered_at)
    checked=load(ROOT/(NAME+"-result.json"))
    require(checked["registration"]==fingerprint(NAME+".json") and not checked["holdoutAuthorized"] and
            plan["window"]==DEV[5] and checked["attempts"][0]["request"]==plan["initial"] and
            not plan["holdoutAuthorized"],"REGISTRATION")
    budget=plan["budget"]
    ids=set()
    path=PRIVATE/NAME
    files=sorted(path.glob("*.request"),key=lambda f:load(f)["started"])
    require(0<len(files)<=budget["calls"],"BUDGET")
    exemplar=static(load(PRIVATE/"paired-2-6-judge"/"review-0.request")["body"])[0]
    ms=tokens=0
    tools=[]
    history=[]
    answers=[]
    correction=None
    with replay_guard(learning=True) as policy:
        record=source(policy)
        tape=load_window(DEV[5])
        view=Window(tape.start,tuple(r.visible() for r in tape.rows))
        require(wire_hash(record)==plan["source"] and policy.version==plan["policyVersion"],"WRONG_SOURCE")
        for f,a in zip(files,checked["attempts"],strict=True):
            body,reply=unseal(f,a,plan,start,ids)
            start=load(f)["started"]+a["elapsedMs"]
            current,guide,m=static(body)
            require(current==exemplar and digest(guide.encode())==plan["guide"] and start<=end and
                    body["max_completion_tokens"]==budget["output"],"PROMPT_CHANGED")
            expected=set(current[2])|{"stage","market","now","observedAt","windowEnd","record"}
            if correction:
                expected.add("correction")
            require(set(m)==expected and m["stage"]=="development_formation_review" and m["record"]==record
                    and m.get("correction")==correction and m["observedAt"]==view.now==m["windowEnd"] and
                    m["market"]==market(view),"UNDECLARED_INPUT")
            if not history:
                history=body["messages"][:2]
            require(body["messages"]==history,"TOOL_DRIFT")
            ms+=a["elapsedMs"]
            tokens+=a["usage"]["input"]+a["usage"]["output"]
            calls=reply.get("toolCalls") or []
            if calls:
                history.append(dict(role="assistant",content=reply["text"],tool_calls=[dict(id=c["id"],
                    type="function",function=dict(name=c["name"],arguments=c["arguments"])) for c in calls]))
                for c in calls:
                    require(c["name"]=="read_minutes","FORBIDDEN_TOOL")
                    result=tool(view,json.loads(c["arguments"]))
                    tools.append(wire_hash([c,result]))
                    history.append(dict(role="tool",tool_call_id=c["id"],content=json.dumps(result,separators=(",",":"))))
                continue
            require(reply["finishReason"]=="stop","MISSING_STOP")
            answers.append(a["receipt"])
            history=[]
            if a["receipt"]==checked.get("correction"):
                require(not correction and len(answers)==1,"REPEATED_ERROR")
                correction=dict(rejected=reply["text"],instruction="Repair schema or language only. Keep your conclusion.")
    require(not history and tools==checked["tools"] and tokens<=budget["tokens"] and
            checked["spent"]==dict(calls=len(files),tokens=tokens) and len(answers)==1+int(bool(correction))
            and answers[-1]==checked["receipt"],"INCOMPLETE_REVIEW")
    choice=portable(decode(reply["text"]),len(record["decisions"]))
    require(load(path/"review.json")==dict(choice=choice,receipt=answers[-1]) and
            checked["version"]==(choice and choice["version"]) and checked["decision"]==(choice and choice["source"]),
            "PROPOSAL_DRIFT")
    origin=None
    if choice:
        row=published("paired-2-6-paths.json")["v2"]["trading"]["trace"][choice["source"]-1]
        require(choice["version"] not in (published("paired-2-closed.json")["revision"],
                published("learning-pair-1-closed.json")["version"]),"DUPLICATE")
        origin=dict(decision=choice["source"],minute=row["n"],action=row["action"],receipt=row["receipt"],
                    field=choice["lesson"]["field"],version=choice["version"])
    return dict(row="P3.6-10",sourceWindow=6,registration=fingerprint(NAME+".json"),
                result=fingerprint(NAME+"-result.json"),source=origin,calls=len(files),tokens=tokens,ms=ms,
                tools=len(tools),correction=bool(correction),holdoutAuthorized=False)


if __name__=="__main__":
    if sys.argv[1:]==["--source"]:
        with replay_guard(learning=True) as policy:
            data=source(policy)
        print(json.dumps(data,ensure_ascii=False,separators=(",",":")))
    elif sys.argv[1:]==["--check"]:
        evidence=verify()
        seal(ROOT/(NAME+"-check.json"),evidence)
        print(evidence)
    else:
        raise SystemExit("Specify a stage")
