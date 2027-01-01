"""Account for the entire registered reserve. No market reader outside the six development windows."""
from collections import Counter
from decimal import Decimal as D
import json
from current_score_check import control
from guard import PRIVATE, ROOT, load, require, seal
from learning_preflight import controls
from paired_clocks import measure, exit_facts
from paired_receipts import decode
from paired_verify import NAME, judge, selection
from preflight import fingerprint
from replay import DEV, replay_guard, load_window


def next_evidence(index,key,record):
    stream=load(ROOT/(key+"-paths.json"))["v2"]
    folder=PRIVATE/(key+"-v2-ref")
    originals={load(f.with_suffix(".summary"))["receipt"]:load(f)["reply"] for f in folder.glob("*.response")}
    refs=[decode(originals[r["reference"]]["text"]) for r in stream["links"]]
    reviewed=load(PRIVATE/(key+"-session")/"paths.json")["revised"]
    with replay_guard(learning=True):
        tape=load_window(DEV[index])
        exits={arm:exit_facts(tape,r) for arm,r in load(PRIVATE/(key+"-session")/"paths.json").items()}
        return measure(tape,record["v2"]["linkedChanges"],reviewed,refs),exits


def budget(names):
    totals=Counter(calls=0,tools=0,tokens=0,ms=0,input=0,output=0,cachedInput=0,reasoning=0,
                   duplicateQueries=0,unknownPrice=0)
    ids=set()
    price=D(0)
    for name in names:
        directory=PRIVATE/name
        requests=list(directory.glob("*.request"))
        require(requests and len(requests)==len(list(directory.glob("*.summary")))==len(list(directory.glob("*.response"))),
                "MISSING_CLAIM")
        seen=set()
        for f in requests:
            summary=load(f.with_suffix(".summary"))
            require(summary["ref"] not in ids and not summary["error"],"REUSED_OR_FAILED_CALL")
            ids.add(summary["ref"])
            u=summary["usage"]
            totals.update({k:u.get(k) or 0 for k in ("input","output","reasoning","cachedInput")})
            totals.update(calls=1,tokens=u["input"]+u["output"],ms=summary["elapsedMs"])
            if summary.get("costUsd") is None:
                totals.update(unknownPrice=1)
            else:
                price+=D(str(summary["costUsd"]))
            for c in load(f.with_suffix(".response"))["reply"].get("toolCalls") or []:
                key=(c["name"],tuple(sorted(json.loads(c["arguments"]).items())))
                totals.update(tools=1,duplicateQueries=int(key in seen))
                seen.add(key)
    return dict(**totals,costUsd=None if totals["unknownPrice"] else str(price))


def classify(verdict,changes):
    if verdict["disposition"]=="retired":
        return "RETIRED"
    if verdict["disposition"]=="insufficient":
        return "NO_RETAINED_REVISION"
    if verdict["disposition"]!="verify" or not changes or changes[0]["decision"]!=verdict["firstLinked"]:
        return "UNSUPPORTED_RETENTION"
    return "CHECK_SUPPORT_BEFORE_FREEZE"


def audit():
    prior=controls()
    require(prior==load(ROOT/"learning-controls.json") and control()==load(ROOT/"current-score-check.json"),
            "CONTROL_DRIFT")
    formation=load(ROOT/"formation-2-check.json")
    costs=Counter({k:formation[k] for k in ("calls","tools","tokens","ms")})
    dirs=["formation-2"]
    rows=[]
    reason=None
    for index in (2,5):
        key,plan,_,_,_=selection(index)
        require(not reason or reason=="NO_RETAINED_REVISION","AFTER_STOP")
        result=judge(index)
        require(result==load(ROOT/(key+"-verdict.json")),"UNVERIFIED_VERDICT")
        checked=load(ROOT/(key+"-check.json"))
        changes,exits=next_evidence(index,key,checked)
        reason=classify(result,changes)
        costs.update(result["confirmed"])
        dirs.extend(key+"-"+s for s in ("v0","v0-ref","v2","v2-ref","judge"))
        rows.append(dict(window=index+1,verdict=fingerprint(key+"-verdict.json"),reason=reason,
                         linked=result["firstLinked"],alertChanges=changes,exitFacts=exits))
    usage=budget(dirs)
    require(all(usage[k]==n for k,n in costs.items()) and not prior["holdoutAuthorized"],"UNACCOUNTED_USAGE")
    return dict(row="P3.6-10",priorRows=fingerprint("learning-controls.json"),policyVersion=plan["policyVersion"],
        originalStop=fingerprint("learning-pair-1-closed.json"),registration=fingerprint(NAME+".json"),
        formation=fingerprint("formation-2-check.json"),revision=plan["version"],field=plan["field"],
        checks=rows,costOfReserve=usage,accountingControl=fingerprint("current-score-check.json"),
        scoreCode={file:fingerprint(file) for file in ("score.py","score_reference.py","settlement.py",
                  "settlement_ref.py","score_controls.py","current_score_check.py")},
        eligibleDevelopmentRemaining=0,stop=reason,independentWindows=prior["N"],minimumChanged=prior["minimumChanged"],
        holdoutAuthorized=False,independentScore=None)


if __name__=="__main__":
    out=audit()
    seal(ROOT/(NAME+"-closed.json"),out)
    print(out["stop"],out["costOfReserve"])
