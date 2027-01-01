"""Post-seal checks of all known base-path trades. Never sum overlapping alternatives."""
from collections import Counter
from decimal import Decimal as D
from fractions import Fraction as F
import json

from decision import parse
from guard import PRIVATE, ROOT, load, require, seal
from memory_audit import published
from paired_path import command
from plans import CASH
from preflight import fingerprint
from replay import DEV, load_window, replay_guard
from settlement import reconcile, report
from verify_plans import wire_hash


def decide_effect(difference):
    if difference is None:
        return "unknown"
    return "better" if D(difference)>0 else "worse" if D(difference)<0 else "equal"


def margin_checks(plan, price, equity, limits):
    """From flat to one position. Count its reservation once, then replace it with the fill."""
    p, q, stop = F(price), F(plan["quantity"]), F(plan["stop"])
    sign = {"long":1, "short":-1}[plan["side"]]
    lev = limits.max_leverage
    margin = p*q/lev
    fee = F(5,10000)
    require(1<=limits.min_leverage<=lev and 0<margin and margin+p*q*fee<=equity, "AVAILABLE_MARGIN")
    for limit in (limits.margin_per_entry,limits.margin_total):
        require(margin <= F(equity)*F(str(limit))*F(101,100), "EXCESS_MARGIN")
    gap = (p-stop)*sign
    require(gap>0 and gap*lev >= p*F(str(limits.stop_min))*F(99,100), "INITIAL_STOP")
    require((gap+fee*(p+stop))*q<=margin*F(str(limits.stop_risk))*F(101,100), "STOP_RISK")
    if plan.get("take") is not None:
        require((F(plan["take"])-p)*sign*lev>=p*F(str(limits.take_profit_min))*F(99,100), "INITIAL_TAKE")


def instructions(path, tape, base, limits):
    directory = PRIVATE/path
    accepted = []
    rejected = []
    wakes = {}
    version = 0
    invalid = None
    for f in sorted(directory.glob("*.summary"),key=lambda x:load(x.with_suffix(".request"))["started"]):
        r = load(f.with_suffix(".response"))["reply"]
        req = load(f.with_suffix(".request"))
        m = json.loads(req["body"]["messages"][1]["content"])
        if m["stage"]!="development_trade":
            continue
        receipt = load(f)["receipt"]
        require(wire_hash(r)==receipt and wire_hash(req["body"])==req["hash"]==load(f)["request"], "RECEIPT")
        if r.get("toolCalls"):
            continue
        item = parse(r["text"])
        at = m["observedAt"]
        if base.get("fix")==receipt:
            require(invalid is None and item["action"]=="submit","UNEXPECTED_REJECTION")
            invalid = r["text"]
            try:
                margin_checks(item["plan"],item["plan"]["worst"],D(m["replay"]["totalMarginEquity"]),limits)
            except ValueError as err:
                require(str(err)=="INITIAL_TAKE","WRONG_REJECTION")
            else:
                raise ValueError("UNEXPLAINED_REJECTION")
            rejected.append(dict(path=path,minute=(at-tape.start)//60,action=item["action"],receipt=receipt))
            continue
        if "correction" in m:
            c = m["correction"]
            require(rejected and rejected[-1]["minute"]==(at-tape.start)//60 and
                    rejected[-1]["action"]==item["action"] and
                    invalid==c["rejected"] and c["error"]=="TAKE_PROFIT_DISTANCE_TOO_SMALL","CORRECTION")
            invalid = None
            rejected[-1]["error"]=c["error"]
        require(item["action"] not in ("add","reduce","replace"),"UNREGISTERED_ATTRIBUTION")
        cmds,version = command(item,at,receipt,version,[])
        accepted.extend(cmds)
        wakes[receipt]=m["replay"]["event"]
    require(invalid is None and all(x.get("error") for x in rejected),"UNRESOLVED_CORRECTION")
    return accepted, rejected, wakes


def assess(tape,policy,name,commands,wakes,run,cut):
    results = []
    for entry in (e for e in run.events if e.type=="entered"):
        signed = [(i,c) for i,c in enumerate(commands) if c["version"]==entry.version]
        start, original = signed[0]
        plan = original["plan"]
        close, = [e for e in run.events if e.version==entry.version and e.type=="exited"]
        def minute(t):
            return (t-tape.start)//60
        equity = run.marks[minute(entry.at)-1].cash
        require(original["action"]=="submit" and not run.marks[minute(entry.at)-1].qty and
                not run.marks[minute(original["at"])-1].qty and
                run.marks[minute(original["at"])-1].cash==equity and
                entry.qty==D(plan["quantity"])*(1 if plan["side"]=="long" else -1),"POSITION")
        for price in (plan["worst"],entry.price):
            margin_checks(plan,price,equity,policy.limits)
        changes=[]
        stop = D(plan["stop"])
        for _,c in signed:
            if c["action"]=="protect":
                new = D(c["stop"])
                require((new-stop)*entry.qty>0,"PROTECTION_WIDENED")
                changes.append(minute(c["at"]))
                stop = new
        manual = close.reason=="exit"
        if manual:
            i, final = signed[-1]
            require(final["action"]=="exit" and final["at"]==close.at,"MISSING_EXIT")
            prefix, wake = commands[:i], wakes[final["receipt"]]
        else:
            require(changes and close.reason in ("stop","gap_stop"),"UNEXPECTED_TERMINAL")
            prefix, wake = commands[:start+1], None
        actual = (entry.price-close.price)*close.qty-entry.fee-close.fee
        until = minute(close.at) if close.reason=="stop" else minute(close.at)+1
        require(run.marks[until-1].cash==equity+actual and not run.marks[until-1].qty, "CASH_DRIFT")
        other, = reconcile(tape,policy,prefix)
        end = other.events[-1]
        shared = minute(close.at) if manual else minute(entry.at)+1
        require(end.type=="exited" and end.version==entry.version and
                other.marks[:shared]==run.marks[:shared] and
                all(e.at<=cut for e in run.events),"UNVERIFIED_PATH")
        known = end.at<cut or (end.at==cut and end.reason in ("stop","take"))
        difference = str((actual+equity-other.equity)*100/CASH) if known else None
        results.append(dict(path=name,minutes=minute(close.at)-minute(entry.at),closedAt=minute(close.at),
            exit=close.reason,entryChecks=2,fixedTake=plan.get("take") is not None,tightenings=changes,wake=wake,
            comparison="standing_before_exit" if manual else "original_at_entry",
            priorExit=end.reason if known else None,priorMinute=minute(end.at) if known else None,
            chosenMinusPriorPp=difference,effect=decide_effect(difference)))
    return results


def audit():
    memory=published("memory-facts.json")
    rows, rejected = [], []
    with replay_guard(learning=True) as policy:
        require(policy.version==memory["policyVersion"] and not memory["holdoutAuthorized"],"SCOPE")
        for index,name in enumerate(("learning-1","formation-2","paired-2-3","learning-pair-1-4",
                                     "learning-pair-1-5","paired-2-6")):
            tape=load_window(DEV[index])
            partial=index==4
            result=published(name+("-prefix.json" if partial else "-paths.json" if index in (2,5) else "-result.json"))
            checked=result if partial else published(name+"-check.json")
            for arm in ([None] if index<2 else ["v0","v2"]):
                folder=name+"-"+arm if arm else name
                data=checked[arm] if arm else checked
                base={} if partial else (result[arm] if arm else result)["trading"]
                signed, fixes, wakes=instructions(folder,tape,base,policy.limits)
                actual,=reconcile(tape,policy,signed)
                if partial:
                    require(report([actual])["fills"]==len(data["closedBaseTrades"]) and
                            D(report([actual])["netPct"])==D(data["markedNetPct"]),"PREFIX_DRIFT")
                else:
                    require(report([actual])==data["base"],"UNVERIFIED_BASE")
                cut=tape.start+60*(data["lastFlatMinute"] if partial else 240)
                rows.extend(assess(tape,policy,folder,signed,wakes,actual,cut))
                rejected.extend(fixes)
    require(len(rows)==memory["totals"]["closed"],"MISSING_TRADE")
    counts={k:dict(Counter(r["effect"] for r in rows if r["comparison"]==k))
            for k in ("standing_before_exit","original_at_entry")}
    return dict(row="P3.6-10",scope="Base costs, after sealing. Compare each manual exit with then standing orders, "
                "each tightened stop exit with the opening plan. No later instructions, combinations or model feedback.",
                policyVersion=memory["policyVersion"],source=fingerprint("memory-facts.json"),
                rejected=rejected,counts=counts,trades=rows,holdoutAuthorized=False,independentScore=None)


if __name__=="__main__":
    data=audit()
    print(data["counts"])
    seal(ROOT/"management-check.json",data)
