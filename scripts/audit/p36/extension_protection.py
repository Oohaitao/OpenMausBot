"""Explain the five completed extension trades without exposing prices, size, or account settings.
Distances are directional and gross. Realized return includes both fees and execution slippage.
"""
from decimal import Decimal as D
from fractions import Fraction as F

from guard import ROOT,PRIVATE,load,require,seal,guarded,stamp
from plans import CASH,FEE
from preflight import fingerprint
from settlement import percent
from verify_plans import wire_hash


def display(x):
    return format(D(percent(x)),".4f")


def explain(record,expected,limits):
    history=record["decisions"]
    events=record["events"]
    require(not any(e["type"] in ("added","reduced","replaced") for e in events),"NEEDS_RESIZE_ATTRIBUTION")
    rows=[]
    for spec,fill in zip(expected["entries"]["base"],expected["fills"]["base"],strict=True):
        start=record["cutoff"]-240*60
        moment=start+60*spec["minute"]
        cmd,=[c for c in history if "plan" in c and stamp(c["at"])==moment]
        plan=cmd["plan"]
        entered,=[e for e in events if e["type"]=="entered" and e["at"]==start+60*spec["entryMinute"]]
        path=[e for e in events if e["version"]==entered["version"]]
        exit,=[e for e in path if e["type"]=="exited"]
        sign={"short":-1,"long":1}[spec["side"]]
        qty=F(plan["quantity"])
        lev=limits.max_leverage
        price=F(entered["entry"])
        initial=price*qty/lev
        def loss_to(value):
            return sign*(price-F(value))*qty/initial
        stop=loss_to(plan["stop"])
        take=-loss_to(plan["take"]) if plan.get("take") is not None else None
        fees=F(entered["fee"])+F(exit["fee"])
        loss=loss_to(exit["price"])+fees/initial
        require(spec["side"]==plan["side"] and cmd["signed"] and
                stop>=F(str(limits.stop_min))*F(99,100) and
                stop+F(FEE)*(price+F(plan["stop"]))*qty/initial<=F(str(limits.stop_risk))*F(101,100)
                and (take is None or take>=F(str(limits.take_profit_min))*F(99,100))
                and -loss*initial==F(fill["netPct"])*F(CASH)/100,"EXIT_RECONCILIATION")
        row=dict(entered=spec["entryMinute"],closed=(exit["at"]-start)//60,reason=exit["reason"],
                 initialStopPct=display(stop),initialTakePct=None if take is None else display(take),
                 realizedNetPct=display(-loss))
        if exit["reason"]=="exit":
            i,=[i for i,c in enumerate(history) if stamp(c["at"])==exit["at"] and c["action"]=="exit"]
            review=history[i-1]["next"]
            wake,=[w for w in expected["exitReviews"] if w["minute"]==row["closed"]]
            require(wake["conditionMet"] and wake["executed"] and review["field"]=="close" and
                    review["op"]==("lte" if sign==1 else "gte"),"REVIEW_NOT_MET")
            row["reviewLevelPct"]=display(loss_to(review["value"]))
        else:
            changed,=[e for e in path if e["type"]=="protected"]
            require(exit["reason"]=="stop" and changed["at"]<exit["at"] and loss_to(changed["stop"])<stop,
                    "PROTECTION_NOT_TIGHTENED")
            row["tightenedStopPct"]=display(loss_to(changed["stop"]))
        rows.append(row)
    require(len(rows)==len(record["closedTrades"]),"INCOMPLETE_EXPLANATION")
    return rows


def audit():
    evidence=load(ROOT/"extension-2-evidence.json")
    require(not evidence["holdoutAuthorized"] and len(evidence["checks"])==2,"ONLY_CLOSED_DEVELOPMENT")
    items=[]
    with guarded(evidence["policyVersion"]) as policy:
        for row in evidence["checks"]:
            name="extension-"+str(row["window"])
            paths=load(ROOT/(name+"-paths.json"))
            check=load(ROOT/(name+"-check.json"))
            require(row["verdict"]==fingerprint(name+"-verdict.json") and
                    load(ROOT/(name+"-verdict.json"))["check"]==fingerprint(name+"-check.json") and
                    check["paths"]==fingerprint(name+"-paths.json"),"CLOSURE_DRIFT")
            records=load(PRIVATE/(name+"-session")/"paths.json")
            for arm,key in (("v0","original"),("v2","revised")):
                record=records[key]
                require(paths[arm]["trading"]["reviewDigest"]==wire_hash(record),"RECORD_DRIFT")
                items.append(dict(window=row["window"],arm=arm,
                    entries=explain(record,row["management"][arm],policy.limits)))
    return dict(row="P3.6-10",source=fingerprint("extension-2-evidence.json"),
        scope="Base path. Percentages of initial position margin, rounded after checks. "
              "Initial stop, take, review and tightened protection use gross directional distances. "
              "Realized return includes fees and slippage. No mandatory minimum holding period.",
        records=items,holdoutAuthorized=False)


if __name__=="__main__":
    result=audit()
    seal(ROOT/"extension-protection.json",result)
    print(result["records"])
