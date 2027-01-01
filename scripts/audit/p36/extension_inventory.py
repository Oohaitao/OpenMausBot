"""Read-only accounting of the three learning trials under the same seven account controls.
Do not score the development paths or turn the interrupted fifth window into cash.
"""
from collections import Counter,defaultdict
import json

from guard import ROOT,PRIVATE,guarded,require,load,seal
from management_audit import decide_effect
from memory_audit import published
from preflight import fingerprint
from verify_plans import wire_hash

TRIALS=("learning-pair-1","paired-2","extension-pair")
KEYS=("calls","tokens","tools","ms")
PHASES={"development_trade","development_reference","development_review",
        "development_validation_review","development_formation_review"}


def folders(n):
    require(type(n) is int and n in (1,2),"DEVELOPMENT_ONLY")
    def paired(name,windows):
        return [f"{name}-{i}-{role}" for i in windows for role in ("v0","v0-ref","v2","v2-ref","judge")]
    return (["learning-1","learning-pair-1-4-v0","learning-pair-1-4-v2","learning-pair-1-4-judge",
             "learning-pair-1-5-v0","learning-pair-1-5-v2"],
            ["formation-2",*paired("paired-2",(3,6))],
            ["extension-proposal",*paired("extension",range(1,n+1))])


def usage(sources,counts,unknown):
    """Reconcile exclusive claim files across the three trials, including the absent receipt."""
    seen=set()
    unconfirmed=[]
    phases=defaultdict(Counter)
    for names,expected in zip(sources,counts,strict=True):
        current=Counter()
        for name in names:
            folder=PRIVATE/name
            requests=sorted(folder.glob("*.request"),key=lambda f:load(f)["started"])
            require(requests and all(f.with_suffix(".request").exists() for suffix in (".response",".summary")
                    for f in folder.glob("*"+suffix)),"MISSING_CLAIM")
            for f in requests:
                req=load(f)
                require(req["hash"]==wire_hash(req["body"]),"CHANGED_REQUEST")
                packet=json.loads(req["body"]["messages"][1]["content"])
                stage=packet["stage"]
                require(stage in PHASES and packet["liveMode"]["authority"]=="none" and
                        not packet["liveMode"]["enabled"] and len(packet["capital"]["limits"])==7 and
                        [t["function"]["name"] for t in req["body"]["tools"]]==["read_minutes"],"SCOPE_DRIFT")
                if not f.with_suffix(".summary").exists():
                    require(f==requests[-1] and not f.with_suffix(".response").exists(),"INTERRUPTED_CHAIN")
                    unconfirmed.append((name,req["hash"]))
                    continue
                s=load(f.with_suffix(".summary"))
                raw=load(f.with_suffix(".response"))
                require(s["ref"] and s["ref"] not in seen and not s["error"] and s["request"]==req["hash"]
                        and s["receipt"]==wire_hash(raw["reply"]) and s["elapsedMs"]==raw["elapsed"] and
                        s["tools"]==[t["name"] for t in raw["reply"].get("toolCalls") or []],"RECEIPT_DRIFT")
                seen.add(s["ref"])
                values=dict(calls=1,tokens=s["usage"]["input"]+s["usage"]["output"],
                            tools=len(s["tools"]),ms=s["elapsedMs"])
                current.update(values)
                phases[stage].update(values)
        require(all(current[k]==expected[k] for k in KEYS),"TOTAL_DRIFT")
    require(unconfirmed==[("learning-pair-1-5-v2",unknown)],"UNKNOWN_DRIFT")
    return dict(confirmed={k:sum(c[k] for c in phases.values()) for k in KEYS},
                byStage={k:dict(v) for k,v in sorted(phases.items())},unconfirmed=len(unconfirmed))


def inventory(n):
    dirs=folders(n)
    name=f"extension-{n}-evidence.json"
    current=load(ROOT/name)
    earlier=published("learning-pair-1-closed.json")
    reserve=published("paired-2-closed.json")
    old=published("management-check.json")
    facts=published("memory-facts.json")
    published_first=published("extension-1-evidence.json")
    require(current["checks"][:1]==published_first["checks"] and len(current["checks"])==n and
            current["developmentRemaining"]==2-n and reserve["originalStop"]==fingerprint("learning-pair-1-closed.json")
            and earlier["stop"]=="CALL_LIMIT" and earlier["unconfirmedRequests"]==1 and
            reserve["stop"]=="NO_RETAINED_REVISION" and not reserve["eligibleDevelopmentRemaining"]
            and all(not x["holdoutAuthorized"] and x["independentScore"] is None for x in
                    (earlier,reserve,old,facts,current)),"INVALID_HISTORY")
    versions=(earlier["version"],reserve["revision"],current["version"])
    policy=current["policyVersion"]
    require(policy==reserve["policyVersion"]==facts["policyVersion"]==old["policyVersion"] and
            len(set(versions))==3,"VERSION_DRIFT")
    for trial,version in zip(TRIALS,versions,strict=True):
        plan=published(trial+".json")["plan"]
        require(plan["version"]==version and plan["policyVersion"]==policy and not plan["holdoutAuthorized"],
                "UNREGISTERED_REVISION")
    totals=[earlier["confirmedIncludingFormation"],reserve["costOfReserve"],current["costIncludingFormation"]]
    missing=published("learning-pair-1-5-prefix.json")["v2"]["unknown"]
    require(missing["request"] and not missing["response"],"MISSING_OLD_FAILURE")
    costs=usage(dirs,totals,missing["request"])
    decisions=facts["totals"]["decisions"]
    entries=len(old["trades"])
    checks=sum(t["entryChecks"] for t in old["trades"])
    require(entries==facts["totals"]["closed"],"TRADE_DRIFT")
    exits=Counter(old["counts"]["standing_before_exit"])
    linked=offered=eligible=0
    for i,row in enumerate(current["checks"],1):
        require(row["window"]==i and row["verdict"]==fingerprint(f"extension-{i}-verdict.json"),"WRONG_WINDOW")
        offered+=row["v2"]["decisions"]
        eligible+=row["v2"]["risingCloseShortReferences"]
        linked+=len(row["exactChanges"])
        for arm in ("v0","v2"):
            records=row["management"][arm]
            decisions+=row[arm]["decisions"]
            require(len(records["entries"]["base"])==row[arm]["closed"],"MISSING_ENTRY")
            for entry in records["entries"]["base"]:
                require(entry["passed"]==["worst","fill"],"MISSING_RISK_CHECK")
                entries+=1
                checks+=2
            for e in records["exitReviews"]:
                if e["executed"]:
                    delta,=[v for v in records["comparisons"] if v["action"]=="exit" and v["cost"]=="base"
                            and v["minute"]==e["minute"] and v["chosen"]["reason"]=="exit"]
                    exits[decide_effect(delta["chosenMinusPriorPp"])]+=1
    require(checks==entries*2 and linked<=eligible<=offered,"COUNT_DRIFT")
    return dict(row="P3.6-10",policyVersion=policy,
        scope="Development under the current seven account controls only. Two arms can share a market event. "
              "Count actual decisions, base entries, and executed manual exits separately. No aggregation of P&L. "
              "No token, cost or result imputed for the unanswered fifth-window claim.",
        sources={k:fingerprint(k) for k in ("learning-pair-1-closed.json","paired-2-closed.json","management-check.json",
                 "memory-facts.json","learning-pair-1-5-prefix.json",name)},versions=list(versions),
        decisions=decisions,baseEntries=entries,worstAndFillChecks=checks,
        manualExitVsStandingProtection=dict(exits),provider=costs,
        latestTrigger=dict(offeredDecisions=offered,validRisingCloseShortReferences=eligible,exactChanges=linked,
            reviewOutcomes=[x["reason"] for x in current["checks"]]),developmentRemaining=2-n,
        independentScore=None,holdoutAuthorized=False)


if __name__=="__main__":
    with guarded(published("extension-calendar.json")["policyVersion"]):
        result=inventory(2)
        seal(ROOT/"extension-inventory.json",result)
        print(result["decisions"],result["baseEntries"],result["provider"]["confirmed"])
