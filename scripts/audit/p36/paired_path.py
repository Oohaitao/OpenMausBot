"""Audit one sealed path. Reference comparisons never alter the selected path."""
from collections import Counter
from decimal import Decimal as D
from decision import parse
from guard import require, stamp
from learning_attribution import summarize, trades
from learning_exits import compare_exits
from paired_receipts import decode, link, stripped
from plans import SLIPS, CASH
from settlement import reconcile, report
from verify_plans import wire_hash


def command(obj,at,receipt,version,events):
    if not obj.get("signed"):
        return [],version
    c={k:v for k,v in obj.items() if k not in ("claim","thesis","counter","next")}
    if "plan" in c:
        if "version" in c:
            c["replaces"]=c["version"]
        version+=1
        c["version"]=version
    for e in events:
        if e["type"] in ("added","reduced") and e["signedBy"]==receipt:
            version=e["version"]
    return [dict(**c,at=at,receipt=receipt)],version


def projected(state):
    replay=state["replay"]
    return dict(replay=replay|{"previous":stripped(replay["previous"])},instrument=state["rules"])


def check_request(reply,state,lesson=None,reference=None,correction=None):
    m=reply.packet
    require(state["id"] and state["summary"]["at"]==m["observedAt"] and
            m.get("reference")==reference and m.get("amendment")==lesson and
            m.get("correction")==correction and
            projected(state)=={k:m[k] for k in ("replay","instrument")},"UNDECLARED_STATE")


def clock_outcome(p):
    return dict(minute=p["n"] if p["id"] else None,event=p["replay"]["event"],
                active=p["summary"]["active"])


def compare_choice(tape,policy,prefix,version,state,ref,final,x,y,old,new,equity):
    original=command(x,state["summary"]["at"],ref.receipt,version,old["summary"]["events"])[0]
    revised=command(y,state["summary"]["at"],final.receipt,version,new["summary"]["events"])[0]
    result=dict(reference=clock_outcome(old),chosen=clock_outcome(new))
    for cost,slip in zip(("base","conservative"),SLIPS,strict=True):
        records=[]
        for branch in (original,revised):
            paths=reconcile(tape,policy,prefix+branch,slip=slip,equity=equity)
            rec=report(paths,equity)
            records.append({k:rec[k] for k in ("netPct","fills","lowerPct","upperPct","feePct")})
        result[cost]=dict(reference=records[0],chosen=records[1])
    return result


def context_change(ref,decision,state):
    """Is there a new close-above review condition on a flat book? Market context is audited separately."""
    alert=decision.get("next") or {}
    before=ref.get("next") or {}
    return (not state["summary"]["active"] and ref["action"] in ("wait","pass","observe") and
            decision["action"]=="wait" and alert.get("field")=="close" and alert.get("op")=="gte" and
            (before.get("field")!="close" or before.get("op")!="gte" or D(before["value"])!=D(alert["value"])))


def verify_arm(record,tape,policy,point,refs,finals,costs,lesson=None,equity=CASH):
    proof=record["trading"]
    chain=[]
    signed=[]
    status=[]
    comparisons=[]
    links=record["links"]
    version=0
    last=0
    cursor=0
    rejection=None
    p=point(chain,"trade")
    for i,(ref,row,logged) in enumerate(zip(refs,proof["trace"],links,strict=True),1):
        require(ref.start>=last,"OVERLAPPING_DECISIONS")
        check_request(ref,p)
        x=decode(ref.text)
        at=p["summary"]["at"]
        last=ref.end
        correction=None
        while True:
            final=finals[cursor]
            cursor+=1
            require(final.start>=last,"PREMATURE_APPROVAL")
            check_request(final,p,lesson,x,correction)
            step=dict(id=p["id"],at=at,text=final.text,receipt=final.receipt)
            after=point([*chain,step],"trade")
            last=final.end
            if not after.get("error"):
                break
            require(not correction and not rejection and proof["fix"]==final.receipt,"REPEATED_REJECTION")
            rejection=dict(error=after["error"],minute=p["n"],receipt=final.receipt)
            correction=dict(error=after["error"],rejected=final.text,
                instruction="Correct the rejected object at this cutoff. No change was applied.")
        y=parse(final.text)
        calculated=link(x,y,lesson and lesson["field"])
        require(logged==dict(reference=ref.receipt,**calculated) and
                row==dict(n=p["n"],event=p["replay"]["event"],action=y["action"],
                          request=wire_hash(final.body),receipt=final.receipt,proof=after["summary"]["proof"]),
                "TRACE_OR_LINK")
        status.append(calculated["status"])
        if calculated["linked"]:
            old=point([*chain,dict(step,text=ref.text,receipt=ref.receipt)],"trade")
            review=dict(decision=i,minute=p["n"],valid=not old.get("error"),referenceAction=x["action"],
                        action=y["action"],correction=bool(correction),contextShape=False)
            if review["valid"]:
                review["contextShape"]=context_change(x,y,p)
                review.update(compare_choice(tape,policy,signed,version,p,ref,final,x,y,old,after,equity))
            comparisons.append(review)
        cmds,version=command(y,at,final.receipt,version,after["summary"]["events"])
        signed.extend(cmds)
        chain.append(step)
        p=after
    require(cursor==len(finals) and not p["id"] and not p["summary"]["active"] and
            proof["proof"]==p["summary"]["proof"] and bool(rejection)==bool(proof.get("fix")),"UNFINISHED")
    review=point(chain,"review")
    require(wire_hash(review)==proof["reviewDigest"] and review["cutoff"]==tape.start+14400,"REVIEW_CHANGED")
    results={}
    closed=[]
    for key,slip in zip(("base","conservative"),SLIPS,strict=True):
        paths=reconcile(tape,policy,signed,equity=equity,slip=slip)
        results[key]=report(paths,equity)
        run=paths[0]
        if key=="base":
            require(D(review["cashAfterFees"])==run.equity and D(review["fees"])==run.fees and
                    [(e["type"],e["at"],e["version"]) for e in review["events"]]==
                    [(e.type,e.at,e.version) for e in run.events],"SETTLEMENT_DRIFT")
            if equity==CASH:
                closed=summarize(trades(run),tape.start)
    if equity==CASH:
        results["exits"]=compare_exits(tape,policy,signed,results)
    results.update(confirmed={k:sum(c[k] for c in costs) for k in ("calls","tokens","tools","ms")},
        decisions=len(chain),actions=dict(Counter(x["action"] for x in proof["trace"])),
        status=dict(Counter(status)),linkedChanges=comparisons,closed=closed,rejection=rejection)
    return results,review,signed,last


def review_evidence(results):
    return {k:({p:x for p,x in v.items() if p not in ("events","equityAndInventory")}
               if k in ("base","conservative") else v) for k,v in results.items()
            if k in ("base","conservative","exits","closed","linkedChanges","status","actions")}
