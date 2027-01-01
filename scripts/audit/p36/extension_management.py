"""Post-review execution audit. No model, no future decisions in counterfactuals, no new entry plans."""
import json
from fractions import Fraction as F
from guard import PRIVATE,ROOT,load,require,stamp
from extension_settlement import reconcile
from extension_tape import admitted,load_window,STARTS
from learning_attribution import pp,trades,split
from learning_exits import commands
from management_audit import margin_checks
from memory_audit import expected,check_cutoff
from paired_clocks import exit_facts
from plans import CASH,SLIPS
from preflight import fingerprint
from settlement import report
from verify_plans import wire_hash


def check_entries(tape,policy,signed,actual):
    orders=[]
    for e in actual.events:
        if e.type!="entered":
            continue
        cmd,=[c for c in signed if "plan" in c and c["version"]==e.version]
        plan=cmd["plan"]
        n=(e.at-tape.start)//60
        when=(cmd["at"]-tape.start)//60
        for price,idx in ((plan["worst"],when),(e.price,n)):
            mark=actual.marks[idx-1]
            require(not mark.qty and mark.cash==mark.equity,"ENTRY_WHILE_HELD")
            margin_checks(plan,price,mark.equity,policy.limits)
        trigger=plan["trigger"]
        mode="open" if trigger=="next_open" else "all" if "all" in trigger else "single"
        if mode=="open":
            require(n==when,"ENTRY_CLOCK")
        else:
            require(n>when and any(x.type=="triggered" and x.version==e.version and x.at==e.at
                                   for x in actual.events),"MISSED_CONDITION")
        orders.append(dict(minute=when,entryMinute=n,trigger=mode,side=plan["side"],
                           fixedTake=plan.get("take") is not None,passed=["worst","fill"]))
    return orders


def memory(directory,run):
    """Check the actual wire packets against the cash and fee changes at flat checkpoints."""
    closed=expected(run)
    counts={}
    for role,folder in (("reference",directory+"-ref"),("final",directory)):
        total=visible=0
        for f in (PRIVATE/folder).glob("*.request"):
            req=load(f)
            require(req["hash"]==wire_hash(req["body"]),"REQUEST_HASH")
            packet=json.loads(req["body"]["messages"][1]["content"])
            replay=packet["replay"]
            at=packet["observedAt"]
            require(stamp(replay["at"])==at,"MEMORY_TIMESTAMP")
            n=(at-run.marks[0].at)//60+1
            check_cutoff(dict(n=n,summary=dict(at=at),replay=replay),run,closed)
            total+=1
            visible+=bool(replay["closedTrades"])
        require(total>0,"MISSING_REQUESTS")
        counts[role]=dict(requests=total,withClosedTrades=visible)
    return counts


def friction(closed,slip):
    """Decompose only the fills that occurred. No repricing of a rejected or missed trade."""
    result=[]
    for legs,gross,fees in closed:
        market=F(0)
        cost=F(0)
        for e in legs:
            sign=1 if e.qty>0 else -1
            raw=F(e.price)/(1+sign*F(slip))
            market-=F(e.qty)*raw
            cost+=abs(F(e.qty))*raw*F(slip)
        require(cost>0 and fees>0 and market-cost==gross,"FILL_FRICTION")
        result.append(dict(priceMovePct=pp(market),slippagePct=pp(cost),feePct=pp(fees),
                           netPct=pp(gross-fees)))
    return result


def changes(tape,policy,signed,expected):
    result=[]
    entries={}
    runs={}
    for cost,slip in zip(("base","conservative"),SLIPS,strict=True):
        paths=reconcile(tape,policy,signed,slip=slip)
        require(report(paths)=={k:v for k,v in expected[cost].items() if k!="exitChecks"},"COST_DRIFT")
        runs[cost]=paths[0]
        entries[cost]=check_entries(tape,policy,signed,paths[0])
        for i,c in enumerate(signed):
            if c["action"] not in ("protect","exit","add","reduce"):
                continue
            n=(c["at"]-tape.start)//60
            before=reconcile(tape,policy,signed[:i],slip=slip)
            after=reconcile(tape,policy,signed[:i+1],slip=slip)
            require(all(run.marks[:n]==paths[0].marks[:n] for run in (before[0],after[0])),"DIVERGENT_PREFIX")
            row=dict(cost=cost,minute=n,action=c["action"])
            if not paths[0].marks[n-1].qty:
                result.append(row|dict(status="no_position"))
                continue
            def end(p):
                last=p[0].events[-1]
                require(last.type=="exited","STILL_ACTIVE")
                return dict(minute=(last.at-tape.start)//60,reason=last.reason,bounds=len(p))
            result.append(row|dict(status="closed",prior=end(before),chosen=end(after),
                chosenMinusPriorPp=str((after[0].equity-before[0].equity)*100/CASH)))
    return entries,result,runs


def audit(index):
    name=f"extension-{index+1}"
    check=load(ROOT/(name+"-check.json"))
    require(load(ROOT/(name+"-verdict.json"))["check"]==fingerprint(name+"-check.json") and
            check["paths"]==fingerprint(name+"-paths.json"),"PREMATURE_REVIEW")
    paths=load(ROOT/(name+"-paths.json"))
    records=load(PRIVATE/(name+"-session")/"paths.json")
    out={}
    legs={}
    with admitted(index) as policy:
        tape=load_window(STARTS[index])
        for arm,label in (("v0","original"),("v2","revised")):
            record=records[label]
            require(wire_hash(record)==paths[arm]["trading"]["reviewDigest"],"CHANGED_REVIEW")
            signed=list(commands(PRIVATE/(name+"-"+arm),paths[arm],tape.start,check[arm]))
            entries,deltas,runs=changes(tape,policy,signed,check[arm])
            legs[arm]={k:trades(v) for k,v in runs.items()}
            out[arm]=dict(entries=entries,exitReviews=exit_facts(tape,record),comparisons=deltas,
                          fills={k:friction(legs[arm][k],s) for k,s in
                                 zip(("base","conservative"),SLIPS,strict=True)},
                          requestMemory=memory(name+"-"+arm,runs["base"]))
    # Price and size effects explain an observed difference. They do not establish attribution.
    out["firstTradeDelta"]={k:split(legs["v0"][k],legs["v2"][k]) for k in ("base","conservative")}
    return out
