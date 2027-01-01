"""Close a registered development series. Never release independent market data."""
from guard import ROOT, PRIVATE, load, require, seal, digest
from learning_attribution import audit as attribution
from learning_exits import audit as exits
from learning_pair_verify import PAIR, verify
from learning_preflight import controls
from learning_prefix import reconstruct
from preflight import fingerprint, git, revision


def stop(verdict,last):
    if verdict["counterexample"] or verdict["decision"]=="retire":
        return "COUNTEREXAMPLE" if verdict["counterexample"] else "RETIRED"
    if verdict["decision"]=="retain":
        return "REQUIRES_SEPARATE_VERIFICATION" if verdict["matched"] else "NO_LINKED_CHANGE"
    require(verdict["decision"]=="insufficient","INVALID_VERDICT")
    return "NO_LATER_DEVELOPMENT_WINDOW" if last else None


def originals():
    for name,short in (("learning-1","644050d2f4"),(PAIR,"cb6e83aea2")):
        commit=revision(short)
        require(fingerprint(name+".json")==digest(git("show",commit+":scripts/audit/p36/"+name+".json")),
                "REGISTRATION_DRIFT")
    control=controls()
    require(control==load(ROOT/"learning-controls.json"),"CONTROLS_DRIFT")
    plan=load(ROOT/(PAIR+".json"))["plan"]
    source=load(ROOT/"learning-1-result.json")
    scope=load(ROOT/"learning-scope.json")
    require(plan["policyVersion"]==control["policyVersion"] and plan["windows"]==scope["development"][3:] and
            plan["source"]==source["review"]["source"] and plan["version"]==source["review"]["version"] and
            source["trading"]["trace"][plan["source"]-1]["action"]=="pass" and
            not any(x["holdoutAuthorized"] for x in (plan,source,scope,control)),"SOURCE_DRIFT")
    return control,plan


def close():
    control,plan=originals()
    formation=load(ROOT/"learning-1-check.json")
    totals={k:formation[k] for k in ("calls","tokens","tools","ms")}
    records=[]
    reason=None
    source=list((PRIVATE/"learning-1").glob("*.request"))
    last_end=max(load(f)["started"]+load(f.with_suffix(".summary"))["elapsedMs"] for f in source)
    ids={load(f.with_suffix(".summary"))["ref"] for f in source}
    require(len(source)==len(ids)==totals["calls"],"FORMATION_CALL_COUNT")
    unknown=0
    for i in range(3,6):
        name=f"{PAIR}-{i+1}"
        if reason:
            require(not list(PRIVATE.glob(name+"-*")) and not list(ROOT.glob(name+"-*.json")),"AFTER_STOP")
            continue
        calls=[f for arm in ("v0","v2","judge") for f in (PRIVATE/(name+"-"+arm)).glob("*.request")]
        require(calls and min(load(f)["started"] for f in calls)>=last_end,"OVERLAPPING_PAIRS")
        for f in calls:
            if f.with_suffix(".summary").exists():
                summary=load(f.with_suffix(".summary"))
                last_end=max(last_end,load(f)["started"]+summary["elapsedMs"])
                require(summary["ref"] not in ids,"REUSED_RECEIPT")
                ids.add(summary["ref"])
            else:
                unknown+=1
        if not (ROOT/(name+"-result.json")).exists():
            require(not (PRIVATE/(name+"-judge")).exists(),"PARTIAL_REVIEW")
            partial=reconstruct(i)
            sides=[partial[arm] for arm in ("v0","v2")]
            require(any(not s["complete"] and s["calls"]==plan["budgetPerArm"]["calls"]
                        for s in sides),"UNVERIFIED_BUDGET_STOP")
            require(sum(s["unknown"] is not None for s in sides)==unknown,"UNKNOWN_CALL_COUNT")
            for key in totals:
                totals[key]+=sum(s["elapsedMs" if key=="ms" else key] for s in sides)
            reason="CALL_LIMIT"
            file=name+"-prefix.json"
            seal(ROOT/file,partial)
            records.append(dict(window=i+1,first=partial["first"],verdict=None,prefix=fingerprint(file)))
            continue
        checked=verify(i)
        for suffix,expected in (("check",checked),("exits",exits(i)),("attribution",attribution(i))):
            require(expected==load(ROOT/f"{name}-{suffix}.json"),"STALE_EVIDENCE")
        for key in totals:
            totals[key]+=sum(checked[arm][key] for arm in ("v0","v2","review"))
        records.append(dict(window=i+1,first=checked["first"],verdict=checked["verdict"],
            evidence={s:fingerprint(f"{name}-{s}.json") for s in ("result","check","exits","attribution")}))
        reason=stop(checked["verdict"],i==5)
    require(reason and totals["calls"]==len(ids),"INCOMPLETE")
    return dict(row=plan["row"],registration=fingerprint(PAIR+".json"),controls=fingerprint("learning-controls.json"),
        source=plan["source"],version=plan["version"],pairs=records,confirmedIncludingFormation=totals,
        unconfirmedRequests=unknown,
        matchedWindows=sum(r["verdict"]["matched"] for r in records if r["verdict"]),stop=reason,
        independentSampleSize=control["N"],holdoutAuthorized=False,independentScore=None)


if __name__=="__main__":
    evidence=close()
    seal(ROOT/(PAIR+"-closed.json"),evidence)
    print(evidence["stop"],evidence["matchedWindows"],evidence["confirmedIncludingFormation"])
