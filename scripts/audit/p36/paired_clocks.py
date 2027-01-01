"""Independent alert audit for the lead's proposed next field. Never infer an unobserved trade."""
from decimal import Decimal as D
from guard import require, stamp
from plans import TERMS
from verify_plans import crossed


def first_wake(tape,minute,nxt):
    if nxt is None:
        return dict(minute=None,event=None,triggered=False)
    due=(stamp(nxt["at"])-tape.start)//60
    require(60<=minute<due<240,"WAKE_BOUNDS")
    for i in range(minute,due):
        if "field" in nxt and crossed(tape.rows[i],nxt):
            return dict(minute=i+1,event="condition",triggered=True)
    return dict(minute=due,event="deadline",triggered=False)


def measure(tape,changes,record,refs):
    result=[]
    for c in changes:
        if not c["valid"] or not c["contextShape"]:
            continue
        k=c["decision"]-1
        original=refs[k]
        choice=record["decisions"][k]
        actual=record["decisions"][k+1]
        require((stamp(choice["at"])-tape.start)//60==c["minute"],"WRONG_EVENT")
        prior=first_wake(tape,c["minute"],original.get("next"))
        changed=first_wake(tape,c["minute"],choice["next"])
        for observed,expected in ((prior,c["reference"]),(changed,c["chosen"])):
            require(all(observed[key]==expected[key] for key in ("minute","event")) and
                    not expected["active"],"REASSESSMENT_CLOCK")
        require(tape.start+60*changed["minute"]==stamp(actual["at"]),"UNOBSERVED_FOLLOWUP")
        delta=None if prior["minute"] is None else changed["minute"]-prior["minute"]
        highlights=[i+1 for i,r in enumerate(tape.rows[:c["minute"]])
                    if D(choice["next"]["value"])-r.high==TERMS["tick_size"]]
        result.append(dict(decision=k+1,minute=c["minute"],reference=prior,chosen=changed,
                           latestObservedHighOneTickBelow=highlights[-1] if highlights else None,
                           sameDeadline=original.get("next",{}).get("at")==choice["next"]["at"],
                           shiftMinutes=delta,followup=actual["action"],unobservedAlternativeReturn=None))
    return result


def exit_facts(tape,record):
    """Compare each exit with the review condition last set while the position was open."""
    events=record["events"]
    history=record["decisions"]
    evidence=[]
    for i,d in enumerate(history):
        if d["action"]!="exit":
            continue
        require(i>0 and d["signed"],"MISSING_EXIT_REFERENCE")
        t=stamp(d["at"])
        event=next((e for e in events if e["at"]==t and e["version"]==d["version"]
                    and e["type"]=="exited"),None)
        require(event,"NO_ACTUAL_EXIT")
        last=history[i-1]
        n=(t-tape.start)//60
        previous=(stamp(last["at"])-tape.start)//60
        prior=last.get("next")
        wake=first_wake(tape,previous,prior)
        # A position change may wake the lead before its alert. Never credit a later alert.
        require(wake["minute"] is None or wake["minute"]>=n,"MISSED_ALERT")
        executed=event["reason"]=="exit"
        evidence.append(dict(minute=n,executed=executed,actualReason=event["reason"],
            priorReview=prior and prior.get("field"),conditionMet=wake["triggered"] and wake["minute"]==n,
            deadlineReached=bool(prior and t==stamp(prior["at"])),
            flowSign=(tape.rows[n-1].delta>0)-(tape.rows[n-1].delta<0)))
    return evidence
