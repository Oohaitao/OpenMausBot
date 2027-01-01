"""After both arms close, compare the actual amendment with the same-event unamended choice."""
from collections import Counter
from decimal import Decimal as D
from decision import parse
from extension_book import point
from extension_context import context
from extension_settlement import reconcile
from guard import require,stamp
from learning_attribution import summarize,trades
from paired_path import check_request,command,clock_outcome
from paired_receipts import decode,link,material
from plans import SLIPS,CASH
from settlement import report
from verify_plans import wire_hash


def original_trigger(choice):
    plan=choice.get("plan",{})
    trigger=plan.get("trigger")
    return (choice["action"] in ("submit","replace") and choice.get("signed") is True and
            plan.get("side")=="short" and type(trigger) is dict and
            trigger.get("field")=="close" and trigger.get("op")=="gte")


def matches(before,after):
    """Only the nominated trigger changes. Context and validity must be assessed separately."""
    if not original_trigger(before) or after.get("signed") is not True:
        return False
    changed=after.get("plan",{}).get("trigger")
    if type(changed) is not dict or set(changed)!={"all"} or type(changed["all"]) is not list:
        return False
    if len(changed["all"])!=3:
        return False
    value=D(before["plan"]["trigger"]["value"])
    expected={("high","gte",value),("close","lt",value),("delta","lt",D(0))}
    atoms={(c["field"],c["op"],D(c["value"])) for c in changed["all"]}
    return atoms==expected and material(before)==material(after|{"plan":after["plan"]|{
        "trigger":before["plan"]["trigger"]}})


def alternatives(tape,policy,signed,version,at,ref,final,x,y,old,new):
    a=command(x,at,ref.receipt,version,old["summary"]["events"])[0]
    b=command(y,at,final.receipt,version,new["summary"]["events"])[0]
    result=dict(reference=clock_outcome(old),chosen=clock_outcome(new))
    for key,slip in zip(("base","conservative"),SLIPS,strict=True):
        values=[]
        outcomes=[]
        for current in (a,b):
            paths=reconcile(tape,policy,signed+current,slip=slip)
            run=paths[0]
            summary=report(paths)
            values.append(run.equity)
            actions=[dict(event=e.type,minute=(e.at-tape.start)//60,reason=e.reason)
                     for e in run.events if e.version==current[0]["version"] and e.at>=at] if current else []
            outcomes.append(dict(events=actions,**{k:summary[k] for k in
                ("netPct","feePct","lowerPct","upperPct","fills","ambiguous")}))
        result[key]=dict(reference=outcomes[0],chosen=outcomes[1],differencePp=str((values[1]-values[0])*100/CASH))
    return result


def exit_costs(tape,policy,signed,actual,slip):
    out=[]
    for e in actual.events:
        if e.type!="exited" or e.reason!="exit":
            continue
        n=(e.at-tape.start)//60
        paths=reconcile(tape,policy,[c for c in signed if c["at"]<e.at],slip=slip)
        require(all(x.marks[:n]==actual.marks[:n] and x.events[-1].type=="exited" for x in paths),
                "CANNOT_MATCH_EXIT")
        out.append(dict(minute=n,priorExit=paths[0].events[-1].reason,paths=len(paths),
            holdingMinusActualPp=str((paths[0].equity-actual.marks[n].cash)*100/CASH)))
    return out


def verify_path(tape,policy,stream,refs,finals,costs,lesson):
    signed,chain,changes,links,eligible,details=[],[],[],[],[],[]
    proof=stream["trading"]
    version=cursor=last=0
    rejection=None
    p=point(tape,policy,chain)
    for i,(reference,row) in enumerate(zip(refs,proof["trace"],strict=True),1):
        require(reference.start>=last and reference.receipt==row["reference"],"MIXED_REFERENCE")
        check_request(reference,p)
        x=decode(reference.text)
        at=p["summary"]["at"]
        last=reference.end
        correction=None
        while True:
            final=finals[cursor]
            cursor+=1
            require(final.start>=last,"PREMATURE_FINAL")
            check_request(final,p,lesson,x,correction)
            step=dict(id=p["id"],at=at,text=final.text,receipt=final.receipt)
            after=point(tape,policy,[*chain,step])
            last=final.end
            if not after.get("error"):
                break
            require(not rejection and not correction and proof["fix"]==final.receipt,"REPEATED_REJECTION")
            rejection=dict(error=after["error"],minute=p["n"],receipt=final.receipt)
            correction=dict(error=after["error"],rejected=final.text,
                instruction="Correct the rejected object at this cutoff. No change was applied.")
        y=parse(final.text)
        calculated=link(x,y,lesson and lesson["field"])
        require(row==dict(n=p["n"],event=p["replay"]["event"],action=y["action"],
            reference=reference.receipt,request=wire_hash(final.body),receipt=final.receipt,
            proof=after["summary"]["proof"]),"DECISION_DRIFT")
        old=point(tape,policy,[*chain,dict(step,text=reference.text,receipt=reference.receipt)])
        valid=not old.get("error")
        links.append(dict(decision=i,minute=p["n"],referenceValid=valid,**calculated))
        if valid and original_trigger(x):
            eligible.append(dict(decision=i,**context(tape,at)))
        if calculated["changed"] or calculated["status"] not in ("absent","inapplicable"):
            details.append(dict(decision=i,choice=x,status=calculated["status"],valid=valid))
        if calculated["linked"]:
            change=dict(decision=i,minute=p["n"],valid=valid,correction=bool(correction),
                        exactChange=valid and matches(x,y),context=context(tape,at))
            if valid:
                change.update(alternatives(tape,policy,signed,version,at,reference,final,x,y,old,after))
            changes.append(change)
        cmds,version=command(y,at,final.receipt,version,after["summary"]["events"])
        signed.extend(cmds)
        chain.append(step)
        p=after
    require(cursor==len(finals) and not p["id"] and not p["summary"]["active"] and
            p["summary"]["proof"]==proof["proof"] and bool(rejection)==bool(proof.get("fix")),"INCOMPLETE")
    record=point(tape,policy,chain,"review")
    require(wire_hash(record)==proof["reviewDigest"] and record["cutoff"]==tape.start+14400,"REVIEW_DRIFT")
    result=dict(decisions=len(chain),confirmed={k:sum(c[k] for c in costs) for k in ("calls","tokens","tools","ms")},
        actions=dict(Counter(e["action"] for e in proof["trace"])),status=dict(Counter(e["status"] for e in links)),
        links=links,upwardCloseShortReferences=eligible,linkedChanges=changes,rejection=rejection)
    for cost,slip in zip(("base","conservative"),SLIPS,strict=True):
        paths=reconcile(tape,policy,signed,slip=slip)
        actual=paths[0]
        result[cost]=report(paths)
        result[cost]["exitChecks"]=exit_costs(tape,policy,signed,actual,slip)
        if cost=="base":
            result["closed"]=summarize(trades(actual),tape.start)
            require(D(record["cashAfterFees"])==actual.equity and D(record["fees"])==actual.fees and
                    [(e["type"],e["at"],e["version"]) for e in record["events"]]==
                    [(e.type,e.at,e.version) for e in actual.events],"SETTLEMENT_DRIFT")
            for trade,(fills,_,_),summary in zip(record["closedTrades"],trades(actual),result["closed"],strict=True):
                require(trade["side"]==("long" if fills[0].qty>0 else "short") and
                        stamp(trade["closedAt"])==fills[-1].at and stamp(trade["openedAt"])==fills[0].at and
                        trade["reason"]==fills[-1].reason and all(trade[k]==summary[k] for k in ("netPct","feePct")),
                        "CLOSED_TRADES_DRIFT")
    return result,record,details,last


def review_summary(result,details):
    fields=("closed","upwardCloseShortReferences","linkedChanges","decisions","status","actions")
    summary={k:result[k] for k in fields}
    for key in ("base","conservative"):
        summary[key]={k:v for k,v in result[key].items() if k not in ("events","equityAndInventory")}
    summary["references"]=details
    return summary
