"""Recheck the reserved developmental formation without issuing a new request."""
from datetime import datetime
import json
import re
import sys
from guard import PRIVATE, ROOT, require, seal, load, digest
from learning_attribution import summarize, trades
from learning_exits import commands, compare_exits
from learning_pair_verify import unseal
from learning_verify import verify_stream
from preflight import fingerprint, git
from replay import DEV, load_window, replay_guard
from settlement import reconcile
from verify_plans import wire_hash


def registered(name):
    file=name+".json"
    reg=load(ROOT/file)
    plan=reg["plan"]
    require(plan["row"]=="P3.6-10" and plan["name"]==name and not plan["holdoutAuthorized"]
            and fingerprint(file)==digest(git("show","origin/main:scripts/audit/p36/"+file))
            and all(fingerprint(k)==v for k,v in plan["files"].items()),"REGISTRATION_DRIFT")
    return plan,datetime.fromisoformat(reg["registered"]).timestamp()*1000


def portable(raw,count):
    if raw.get("decision")=="none" and set(raw)=={"claim","decision","review"}:
        return None
    require(raw.get("decision")=="propose" and set(raw)=={"claim","decision","review","lesson"},"REVIEW_SCHEMA")
    src=raw["lesson"]
    require(set(src)=={"source","context","field","rule","refute"} and type(src["source"]) is int and
            1<=src["source"]<=count and src["field"] in ("action","next","trigger","quantity","worst","stop",
            "take","expires","exit") and all(type(src[k]) is str and re.fullmatch(r"[ -~]{1,400}",src[k]) and
            re.search("[A-Za-z]",src[k]) and not re.search(r"\d",src[k]) for k in ("rule","context","refute")),
            "UNSAFE_AMENDMENT")
    lesson={k:src[k] for k in ("rule","context","refute","field")}
    return dict(lesson=lesson,source=src["source"],version=wire_hash(lesson))


def verify(index):
    require(type(index) is int and index in (1,2),"FORMATION_ONLY")
    name="formation-"+str(index+1)
    plan,start=registered(name)
    result=load(ROOT/(name+"-result.json"))
    require(plan["index"]==index==result["index"] and not result["holdoutAuthorized"]
            and result["registration"]==fingerprint(name+".json") and plan["window"]==DEV[index] and
            result["attempts"][0]["request"]==plan["initial"],"FORMATION_SCOPE")
    path=PRIVATE/name
    directory=PRIVATE/(name+"-session")
    require((directory/"finished.json").exists() and not (directory/"stopped.json").exists(),"INCOMPLETE")
    ids=set()
    costs=[dict(calls=0,tokens=0),dict(calls=0,tokens=0)]
    files=sorted(path.glob("*.request"),key=lambda x:load(x)["started"])
    for f,a in zip(files,result["attempts"],strict=True):
        body,reply=unseal(f,a,plan,start,ids)
        packet=json.loads(body["messages"][1]["content"])
        review=packet["stage"]=="development_review"
        guide=body["messages"][0]["content"].split("\nStyle: ")[0]
        require(digest(guide.encode())==plan["reviewGuide" if review else "tradeGuide"] and "amendment" not in packet,
                "GUIDE_DRIFT")
        start=load(f)["started"]+a["elapsedMs"]
        costs[review]["calls"]+=1
        costs[review]["tokens"]+=a["usage"]["input"]+a["usage"]["output"]
    require(costs==result["split"] and all(0<c[k]<=plan["cost"][stage][k] for c,stage in
            zip(costs,("trade","review"),strict=True) for k in ("calls","tokens")),"COST_DRIFT")
    with replay_guard(learning=True) as policy:
        checked=verify_stream(name,index,plan,result,policy)
        tape=load_window(DEV[index])
        signed=list(commands(path,result,tape.start,checked))
        closed=trades(reconcile(tape,policy,signed)[0])
        alternatives=compare_exits(tape,policy,signed,checked)
    review=load(path/"review.json")
    raw=json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",reply["text"].strip()))
    choice=portable(raw,checked["decisions"])
    require(review["choice"]==choice and review["receipt"]==wire_hash(reply)==result["review"]["receipt"]
            and (choice or {}).get("version")==result["review"]["version"] and
            (choice or {}).get("source")==result["review"]["source"],"REVIEW_DRIFT")
    source=None
    if choice:
        trace=result["trading"]["trace"][choice["source"]-1]
        require(choice["version"]!=load(ROOT/"learning-pair-1-closed.json")["version"],"REUSED_VERSION")
        source=dict(decision=choice["source"],minute=trace["n"],action=trace["action"],receipt=trace["receipt"],
                    field=choice["lesson"]["field"],version=choice["version"])
    return dict(result=fingerprint(name+"-result.json"),**checked,closed=summarize(closed,tape.start),
                exits=alternatives,source=source,holdoutAuthorized=False)


if __name__=="__main__":
    index=int(sys.argv[1])
    record=verify(index)
    seal(ROOT/f"formation-{index+1}-check.json",record)
    print(record["calls"],record["tokens"],record["decisions"],record["source"])
    print(record["base"]["netPct"],record["conservative"]["netPct"],record["closed"],record["exits"])
