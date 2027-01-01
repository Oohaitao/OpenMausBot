"""Reconcile the lead's sealed decision rule, without reusing the JS study or prompting again."""
from decimal import Decimal as D
from fractions import Fraction as Q
import json
import re
from guard import PRIVATE, ROOT, digest, load, require, seal
from replay import DEV, load_window, replay_guard
from transfer_check import NAME, audit
from verify_plans import wire_hash

OPEN="fa65b79203a248c0293c0856a6af2728bc736e94262a99e789b91bd28a5da1e4"
METHOD="f35d0c49afb7410f9bc136a876836a6c775c61ac5b04f074f2f20e0dbe816f2d"


def classify(count, total):
    # The minimum and sign are from open-1, before either full-window study.
    return "insufficient" if count<8 else "reject" if total>0 else "support"


def measure(rows):
    """Independently evaluate the lead's 3-minute divergence and 12-minute forward open."""
    require(len(rows)==240,"INCOMPLETE_STUDY")
    last_exit=-1
    results=[]
    for i in range(3,len(rows)-12):
        if i-1<last_exit:
            continue
        group=rows[i-3:i]
        volume=sum(Q(r.volume) for r in group)
        delta=sum(Q(r.buy)-Q(r.sell) for r in group)
        if not volume:
            continue
        change=group[-1].close-group[0].open
        side=1 if 20*delta>=3*volume and change<0 else -1 if 20*delta<=-3*volume and change>0 else 0
        if not side:
            continue
        last_exit=i+12
        start=Q(rows[i].open)
        buy=start*(10000+side*4)/10000
        sell=Q(rows[last_exit].open)*(10000-side*4)/10000
        net=(side*(sell-buy)-(sell+buy)/2000)*10000/start
        results.append((rows[i].t,rows[last_exit].t,"long" if side==1 else "short",net))
    return results


def answer(reply):
    return json.loads(re.sub(r"^`{3}(?:json)?\s*|\s*`{3}$","",reply["text"].strip()))


def verdict(policy):
    audit(policy)
    d=PRIVATE/NAME
    proof=load(ROOT/(NAME+"-result.json"))
    frozen=load(ROOT/(NAME+".json"))["plan"]
    require(all(digest((ROOT/name).read_bytes())==sig for name,sig in frozen["files"].items()),"CHANGED_FILES")
    first=load(d/"open-1.response")["reply"]
    require(OPEN==wire_hash(first)==proof["trace"][0]["receipt"],"WRONG_CRITERIA")
    a=answer(first)
    rule={k:a[k] for k in ("hypothesis","instruction","applies","test","invalidIf")}
    require(METHOD==wire_hash(rule)==proof["method"] and a["action"]=="test","AMENDMENT_DRIFT")
    replies={}
    for f in d.glob("*.response"):
        raw=load(f)
        r=raw["reply"]
        body=load(f.with_suffix(".request"))["body"]
        entry,=[t for t in proof["attempts"] if t["receipt"]==wire_hash(r)]
        require(entry["elapsedMs"]==raw["elapsed"] and entry["usage"]==r["usage"] and
                entry["costUsd"]==r.get("costUsd") and not body.get("reasoning_effort"),"USAGE")
        packet=json.loads(body["messages"][1]["content"])
        cap=packet["capital"]["limits"]
        require(cap["min_leverage"]==policy.limits.min_leverage and cap["max_leverage"]==policy.limits.max_leverage and all(
            cap[k].endswith("%") and D(cap[k][:-1])==100*D(str(getattr(policy.limits,k)))
            for k in ("margin_per_entry","margin_total","stop_risk","stop_min","take_profit_min")),"ACCOUNT")
        replies[wire_hash(r)]=(packet,r)
    studies=[]
    decisions=[]
    outcome=None
    for row in proof["trace"]:
        p,r=replies[row["receipt"]]
        choice=answer(r)
        # The stored answer hash uses the validated field order. Check the raw receipt separately above.
        keys=["reason","counter","invalidIf","claim","action"]
        if row["stage"]=="open":
            keys.extend(rule)
        require(set(choice)==set(keys) and wire_hash({k:choice[k] for k in keys})==row["answer"]
                and row["action"]==choice["action"],"UNSEALED_CHOICE")
        if row["stage"]=="decide":
            require("prior" not in p and "lesson" not in p and "frozen" not in p,"CROSS_ARM")
            decisions.append(row["action"])
            continue
        if row["stage"]=="open":
            continue
        k=len(studies)
        require(k<2 and row["stage"]==("review","validate")[k] and row["window"]==k+5 and
                row["n"]==240 and p["frozen"]==rule and row["asOf"]==DEV[4+k]+14400 and
                p["decisions"]==proof["comparisons"][k]["decisions"] and
                [x["action"] for x in p["decisions"]]==decisions[2*k:2*k+2],"REVIEW_DRIFT")
        tool,=[x for x in proof["tools"] if x["tag"]==row["tag"]]
        result=load(d/(tool["ref"]+".tool"))["result"]["result"]
        runs=measure(load_window(DEV[4+k]).rows)
        count=len(runs)
        total=sum((r[-1] for r in runs),Q(0))
        mean=total/count if count else None
        require(result["events"]==count and result["positive"]==sum(x[-1]>0 for x in runs) and
                (result["meanNetBps"] is None if not count else
                 abs(Q(str(result["meanNetBps"]))-mean)<Q(11,10**9)),"MISCOUNT")
        for (at,end,side,net),x in zip(runs,result["examples"],strict=True):
            require((at,end,side)==(x["entryAt"],x["exitAt"],x["side"]) and
                    abs(Q(str(x["netBps"]))-net)<Q(6,10**9),"EVENT_DRIFT")
        if k==1:
            outcome=classify(count,total)
        studies.append(dict(window=k+5,at=row["asOf"],role="validation" if k else "development",
                            count=count,positive=result["positive"],netBpsMean=str(mean) if count else None,
                            decision=choice["action"],answer=row["answer"],result=tool["result"]))
    require(len(studies)==len(proof["comparisons"]) and len(studies) in (1,2) and
            len(decisions)==2*len(studies) and len(proof["checks"])==len(studies)+1,"MISSING_REVIEW")
    kept=studies[-1]["decision"]=="retain"
    require(studies[-1]["decision"] in ("retain","retire") and (not kept or outcome=="support") and
            (len(studies)<2 or studies[0]["decision"]=="continue") and
            (proof["status"],proof["skill"])==(("retained","available") if kept else ("retired","suspended")),
            "UNSUPPORTED_ENDORSEMENT")
    return dict(origin=OPEN,method=METHOD,criterion=wire_hash(rule["test"]),source=proof["definition"],
                studies=studies,validation=outcome or "withdrawn_before_validation",candidate=kept,
                decisionChanges=[c["window"] for c in proof["comparisons"] if c["changed"]],
                receipt=digest((ROOT/(NAME+"-result.json")).read_bytes()))


if __name__=="__main__":
    with replay_guard() as policy:
        report=verdict(policy)
    seal(ROOT/"transfer-verdict.json",report)
    print(json.dumps(report,indent=2))
