"""Post-review development evidence only. These reports can never grant independent data access."""
from collections import Counter
from datetime import datetime
from decimal import Decimal as D
from current_score_check import control
from guard import PRIVATE, ROOT, load, require, seal
from extension_calendar import register
from extension_management import audit as execution_checks
from extension_verify import disposition, judge, verified_change
from learning_preflight import controls
from memory_audit import published
from paired_close import budget
from preflight import fingerprint


def totals(verdict,checked):
    require(not verdict["holdoutAuthorized"] and not checked["holdoutAuthorized"] and
            verdict["index"]==checked["index"] and checked["firstLinked"]==verdict["firstLinked"] and
            disposition(verdict["verdict"],verdict["firstLinked"])==verdict["disposition"],
            "INCONSISTENT_REVIEW")
    links=checked["v2"]["linkedChanges"]
    exact=[x for x in links if verified_change(x)]
    require(verdict["firstLinked"]==(exact[0]["decision"] if exact else None),"MISSING_SOURCE")
    status=verdict["disposition"]
    if status=="insufficient":
        reason="NO_RETAINED_REVISION"
    elif status=="retired":
        reason="RETIRED"
    elif status=="verify" and exact and not verdict["verdict"]["counterexample"]:
        reason="REQUIRES_INDEPENDENT_SUPPORT_CHECK"
    else:
        reason="NO_VERIFIED_APPLICATION"
    arms={}
    for arm in ("v0","v2"):
        data=checked[arm]
        links_here=data["links"]
        require(len(links_here)==data["decisions"] and sum(data["actions"].values())==data["decisions"] and
                dict(Counter(s["status"] for s in links_here))==data["status"] and
                [s["decision"] for s in links_here]==list(range(1,len(links_here)+1)),"DECISION_COUNT")
        require([s["decision"] for s in links_here if s["linked"]]==[x["decision"] for x in data["linkedChanges"]]
                and (arm!="v0" or not data["linkedChanges"]),"UNDECLARED_REVISION")
        require(len(data["closed"])==data["base"]["fills"] and
                sum(D(x["netPct"]) for x in data["closed"])==D(data["base"]["netPct"]),"CLOSED_NET")
        arms[arm]=dict(decisions=data["decisions"],validReferences=sum(x["referenceValid"] for x in links_here),
            actions=data["actions"],status=data["status"],sameClockDifferences=sum(x["changed"] for x in links_here),
            explicitApplications=sum(x["linked"] for x in links_here),
            risingCloseShortReferences=len(data["upwardCloseShortReferences"]),
            correction=data["rejection"] and data["rejection"]["error"],
            closed=len(data["closed"]),outcome={k:{f:data[k][f] for f in
                  ("netPct","feePct","drawdownPct","fills","ambiguous","lowerPct","upperPct")}
                  for k in ("base","conservative")})
    require(D(checked["cash"]["netPct"])==0 and all(D(checked["deltaPp"][k])==
            D(checked["v2"][k]["netPct"])-D(checked["v0"][k]["netPct"]) for k in ("base","conservative")),
            "RETURN_DRIFT")
    return dict(reason=reason,sourceDecision=verdict["firstLinked"],exactChanges=[x["decision"] for x in exact],
        triggerComparisons=[dict(decision=x["decision"],basePp=x["base"]["differencePp"],
                                     conservativePp=x["conservative"]["differencePp"]) for x in exact],
        **arms,cash=checked["cash"]["netPct"],deltaPp=checked["deltaPp"])


def cost_account(directories,expected):
    result=budget(directories)
    require(all(result[k]==n for k,n in expected.items()),"INCOMPLETE_COST_ACCOUNT")
    elapsed=0
    attempts=[]
    for name in directories:
        path=PRIVATE/name
        for f in path.glob("*.summary"):
            s=load(f)
            start=load(f.with_suffix(".request"))["started"]
            attempts.append((start,start+s["elapsedMs"]))
    # Count overlaps once for concurrent provider calls. This excludes local work and registration gaps.
    end=0
    for start,stop in sorted(attempts):
        elapsed+=max(0,stop-max(start,end))
        end=max(end,stop)
    require(0<elapsed<=result["ms"],"COST_CLOCK")
    return result | {"providerUnionMs":elapsed}


def receipt(index):
    name="extension-"+str(index+1)
    verdict=judge(index)
    require(verdict==load(ROOT/(name+"-verdict.json")) and not verdict["holdoutAuthorized"],"VERDICT_DRIFT")
    paths=load(ROOT/(name+"-check.json"))
    result=totals(verdict,paths)
    def timestamp(folder,stage):
        return datetime.fromisoformat(load(PRIVATE/(name+folder)/(stage+".json"))["at"])
    runtime=timestamp("-judge-session","finished")-timestamp("-session","started")
    result.update(management=execution_checks(index),window=index+1,verdict=fingerprint(name+"-verdict.json"),confirmed=verdict["confirmed"],
                  wallMs=round(runtime.total_seconds()*1000))
    return result


def audit(count):
    require(type(count) is int and count in (1,2),"DEVELOPMENT_ONLY")
    calendar=register()
    previous=controls()
    require(calendar==published("extension-calendar.json") and previous==published("learning-controls.json")
            and previous["policyVersion"]==calendar["policyVersion"] and
            control()==published("current-score-check.json"),"PRECONDITIONS")
    formation=published("extension-proposal-check.json")
    dirs=["extension-proposal"]
    costs=Counter({k:formation[k] for k in ("calls","tokens","ms","tools")})
    rows=[]
    for i in range(count):
        require(not rows or rows[-1]["reason"]=="NO_RETAINED_REVISION","AFTER_STOP")
        name="extension-"+str(i+1)
        row=receipt(i)
        costs.update(row["confirmed"])
        dirs.extend(name+"-"+k for k in ("v0-ref","v2-ref","v0","v2","judge"))
        rows.append(row)
    continuation=count==1 and rows[0]["reason"]=="NO_RETAINED_REVISION"
    return dict(row="P3.6-10",policyVersion=calendar["policyVersion"],partition=fingerprint("extension-calendar.json"),
        priorRows=fingerprint("learning-controls.json"),priorFiles=previous["priorFileCount"],
        scoreControl=fingerprint("current-score-check.json"),registration=fingerprint("extension-pair.json"),
        formation=fingerprint("extension-proposal-check.json"),version=formation["source"]["version"],
        checks=rows,costIncludingFormation=cost_account(dirs,costs),
        scope="Post-review development evidence. Includes the source review once. "
              "Separate management alternatives omit all later instructions and cannot be added. "
              "Memory counts include tools and corrections. No independent score.",
        nextPairedWindow=2 if continuation else None,developmentRemaining=2-count,
        status="CONTINUE_AFTER_PUBLICATION" if continuation else rows[-1]["reason"],
        independentWindows=calendar["N"],minimumChanged=calendar["minimumChanged"],
        holdoutAuthorized=False,independentScore=None)


if __name__=="__main__":
    import sys
    number=int(sys.argv[1])
    data=audit(number)
    seal(ROOT/f"extension-{number}-evidence.json",data)
    print(data["status"],data["costIncludingFormation"])
