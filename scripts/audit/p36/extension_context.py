"""Facts available at a chosen decision, with no hindsight classification threshold."""
from decimal import Decimal as D
from guard import PRIVATE, ROOT, load, require, seal, stamp
from extension_proposal import verify
from preflight import fingerprint
from replay import DEV, load_window, replay_guard


def context(tape, at):
    n=(at-tape.start)//60
    require(tape.start+n*60==at and 60<=n<240,"CONTEXT_CUTOFF")
    prefix=tape.rows[:n]
    current=prefix[-1]
    spread=current.high-current.low
    return dict(minute=n,flowSign=(current.delta>0)-(current.delta<0),
                lowerLow=current.low<min(b.low for b in prefix[:-1]),
                volumeRank=1+sum(b.volume>current.volume for b in prefix[:-1]),
                closeLocation=str((current.close-current.low)/spread) if spread else None,
                breaks={str(k):current.low<min(b.low for b in prefix[-1-k:-1]) for k in (5,15,30)})


def audit():
    evidence=verify()
    require(evidence==load(ROOT/"extension-proposal-check.json"),"UNVERIFIED_PROPOSAL")
    origin=evidence["source"]
    record=load(PRIVATE/"paired-2-6-session"/"paths.json")["revised"]
    item=record["decisions"][origin["decision"]-1]
    trigger=item["plan"]["trigger"]
    require(item["action"]=="submit" and item["plan"]["side"]=="short" and
            trigger["field"]=="close" and trigger["op"]=="gte" and origin["field"]=="trigger","WRONG_SOURCE")
    with replay_guard(learning=True) as policy:
        tape=load_window(DEV[5])
        at=stamp(item["at"])
        facts=context(tape,at)
        actual=next(e for e in record["events"] if e["type"]=="triggered" and e["at"]>at)
        minute=(actual["at"]-tape.start)//60
        data=tape.rows[minute-1]
        require(facts["minute"]==origin["minute"] and facts["flowSign"]<0 and
                data.close>=D(trigger["value"]) and data.delta>0 and
                any(e["type"]=="entered" and e["at"]==actual["at"] for e in record["events"]),"TRIGGER_DRIFT")
    return dict(row="P3.6-10",source=fingerprint("extension-proposal-check.json"),
                policyVersion=policy.version,atSubmission=facts,triggerMinute=minute,
                closeReached=True,positiveDeltaAtTrigger=True,filled=True,
                scope="Facts about the sealed path only. No retest of this window or assumed alternative return.",
                holdoutAuthorized=False)


if __name__=="__main__":
    proof=audit()
    seal(ROOT/"extension-context.json",proof)
    print(proof["atSubmission"])
