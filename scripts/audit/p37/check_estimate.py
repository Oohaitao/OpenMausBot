"""Retrospective check of a lead-identified risk misquote and its same-day reuse.

No values from a narrative set order size or authorize an entry. Report only relative
errors and proof hashes. Compare the same submitted plan separately from later exits.
"""
from decimal import Decimal as D
import json
import re

from access import HERE
from check_cash import PRIVATE, RATE, SLIP
from coverage_grid import GRID
from guard import digest, guarded, iso, load, require, seal, stamp
from pair_report import js_hash, one_round

DAY="2026-12-03"
FEE=D(RATE.numerator)/RATE.denominator
IMPACT=D(SLIP.numerator)/SLIP.denominator


def packet(n,i,step):
    folder=PRIVATE/f"daily-1-{DAY}-r{n}-d{i-1}-{step['attempt']}"
    request=load(folder/"call-0.request")
    body=request["body"]
    payload=json.loads(body["messages"][1]["content"])
    require(js_hash(body)==request["request"] and payload["observedAt"]==step["result"]["trigger"]["at"]
            and step["result"]["receipt"]==step["data"]["receipt"],"UNLINKED_INPUT")
    return folder,request,payload


def quote(text,pattern):
    match=re.findall(pattern,text)
    require(len(match)==1,"AMBIGUOUS_QUOTE")
    return D(match[0])


def percentage(value):
    return float(round(value*100,6))


def assess(p,plan,price,equity,reported):
    qty,stop=D(plan["qty"]),D(plan["stop"])
    take=D(plan["take"]) if plan["take"] is not None else None
    p.check_entry(equity=equity,held=D(0),target=qty,price=price,stop=stop,take=take,fee=FEE)
    margin=abs(qty)*price/p.limits.max_leverage
    require(margin+abs(qty)*price*FEE<=equity,"UNAVAILABLE_MARGIN")
    # Exit slippage is an additional estimate. It is not the fee-inclusive Quant limit test.
    def amount(exit_price):
        return (price-exit_price)*qty+abs(qty)*FEE*(price+exit_price)
    base=amount(stop)
    estimate=amount(stop*(1-plan["direction"]*IMPACT))
    require(0<base<estimate and base<=margin*p.limits.stop_risk_cap,"BAD_RISK_RECHECK")
    return dict(quantAccepted=True,feeIncludedPct=percentage(base/margin),
                withExitSlippagePct=percentage(estimate/margin),
                relativeQuoteErrorPct=percentage(reported/estimate-1))


def stated_losses(policy,decisions,version):
    """Include every explicit mention of this version. Leave unquoted amounts unscored."""
    expressions=(r"(?:approximately |about |of )\$?([\d.]+)(?: USDT)? or [\d.]+%",
                 r"\$([\d.]+) (?:worst-stop|modeled) loss",r"([\d.]+) USDT worst loss")
    rows=[]
    for i,d in enumerate(decisions,1):
        decision=d["result"]["decision"]
        uses=[v for v in decision.get("uses",[]) if d["data"]["consulted"].get(v["ref"])==version]
        if not uses:
            continue
        _,request,payload=packet(2,i,d)
        row=dict(ref="d"+str(i),at=iso(payload["observedAt"]),input=request["request"],answer=d["data"]["receipt"],
                 usage=[u["use"] for u in uses],action=decision["action"],estimate=None)
        rows.append(row)
        if decision["action"]!="submit":
            continue
        lines=[decision["change"],decision["counter"]]+[u["reason"] for u in uses]
        quotes={D(m) for s in lines for pattern in expressions for m in re.findall(pattern,s)}
        if len(quotes)!=1:
            continue
        event=d["result"]["events"][0]
        plan=event["plan"]
        require(event["type"]=="submitted" and event["signedBy"]==row["answer"],
                "DIFFERENT_ENTRY")
        row["estimate"]=assess(policy,plan,D(plan["worst"]),D(payload["replay"]["cash"]),quotes.pop())
    return rows


def inspect(policy):
    first,repeat=(one_round(DAY,n) for n in (1,2))
    key=PRIVATE/f"daily-1-{DAY}-r1"
    review,lesson=load(key/"review.json"),first["receipt"]
    before,after=first["decisions"][135:137]
    submit,fill=before["result"]["events"]
    signed=before["result"]["decision"]
    plan=submit["plan"]
    _,req,snapshot=packet(1,136,before)
    _,next_req,next_snapshot=packet(1,137,after)
    position=next_snapshot["replay"]["position"]
    require(signed["action"]=="submit" and signed["signed"] and submit["type"]=="submitted"
            and fill["type"]=="entered" and after["result"]["decision"]["action"]=="hold"
            and submit["signedBy"]==before["data"]["receipt"]==fill["signedBy"]==review["projection"]["original"]
            and review["report"]["experience"]["refs"]==["d136","d137"] and lesson["version"]==review["projection"]["version"]
            and all(position[k]==plan[k] for k in ("qty","worst","stop","version","direction"))
            and position["entry"]==fill["entry"] and plan["take"] is None,"MISSING_SOURCE")
    source=load(key/(str(stamp(DAY+"T20:00:00Z"))+".json"))["path"]
    checks=[r for r in source["checks"] if r["version"]==plan["version"]]
    require([r["phase"] for r in checks]==["submit","fill"] and
            [r["price"] for r in checks]==[plan["worst"],fill["entry"]] and
            all(r["limits"]==policy.version and r["equity"]==snapshot["replay"]["cash"] for r in checks),
            "PRECHECK_CHANGED")
    claimed=[quote(signed["change"],r"or ([\d.]+) USDT"),
             quote(after["result"]["decision"]["counter"],r"remains ([\d.]+) USDT")]
    findings={r["phase"]:assess(policy,plan,D(r["price"]),D(r["equity"]),v)
              for r,v in zip(checks,claimed,strict=True)}
    require(findings["submit"]["relativeQuoteErrorPct"] < -49 and
            abs(findings["fill"]["relativeQuoteErrorPct"])<0.01,"DIFFERENT_DISCREPANCY")
    same_time=repeat["decisions"][160]
    again,revisit,context=packet(2,161,same_time)
    require(context["observedAt"]==snapshot["observedAt"]==submit["at"] and
            context["market"]==snapshot["market"] and
            all(z["replay"]["event"]=="condition" and not z["replay"]["position"]
                and not z["replay"]["pending"] for z in (context,snapshot)) and
            same_time["result"]["decision"]["action"]=="wait" and not same_time["data"]["consulted"]
            and not any(load(f)["job"]["kind"]=="memory_search" for f in again.glob("call-*-tool-*.json")),
            "UNCONFIRMED_NON_USE")
    # Both d20s are earlier in exchange time, but the repeat saw only a verified
    # principle that was written before its real request, never the original answer.
    a,b=first["decisions"][19],repeat["decisions"][19]
    _,left,x=packet(1,20,a)
    files,right,y=packet(2,20,b)
    adv=b["result"]["decision"]
    old=a["result"]["decision"]
    method=next(u for u in adv["uses"] if b["data"]["consulted"][u["ref"]]==lesson["version"])
    tools=[load(f) for f in files.glob("*-tool-*.json")]
    search=next(u for u in tools if u["job"]["kind"]=="memory_search" and
                any(v["ref"]==method["ref"] and digest(v["text"].encode())==lesson["version"] for v in u["result"]))
    require(x["market"]==y["market"] and x["replay"]["equity"]==y["replay"]["equity"] and
            not any(f["replay"][k] for f in (x,y) for k in ("position","pending")) and
            x["observedAt"]==y["observedAt"]==search["cutoff"] and
            old["plan"]==adv["plan"] and old["signed"] and adv["signed"] and old["action"]==adv["action"]=="submit"
            and lesson["version"] not in a["data"]["consulted"].values() and method["use"]=="adopt"
            and left["started"]<lesson["confirmedAt"]<=right["started"] and
            old["next"]["at"]!=adv["next"]["at"],"DIFFERENT_PAIR")
    s,e=b["result"]["events"]
    proposed=s["plan"]
    require(s["type"]=="submitted" and e["type"]=="entered" and e["entry"]==a["result"]["events"][1]["entry"]
            and s["signedBy"]==e["signedBy"]==b["data"]["receipt"] and not proposed["take"],"PLAN_NOT_FILLED")
    components=[D(i) for i in re.findall(r"\$([\d.]+)",method["reason"])]
    total=quote(adv["change"],r"approximately \$([\d.]+)")
    require(len(components)==3 and sum(components[:2])==total and
            (D(proposed["worst"])-D(proposed["stop"]))*D(proposed["qty"])==components[0] and
            abs(D(proposed["qty"]))*D(proposed["worst"])/policy.limits.max_leverage==components[2],
            "INCONSISTENT_RECONCILIATION")
    use=assess(policy,proposed,D(proposed["worst"]),D(y["replay"]["cash"]),total)
    outcomes=[]
    for r in (first,repeat):
        follow=r["decisions"][21]["result"]
        require(follow["trigger"]["kind"]=="deadline","NOT_FOLLOWED")
        outcomes.append(dict(at=iso(follow["trigger"]["at"]),action=follow["decision"]["action"],
                             receipt=follow["receipt"]))
    return dict(day=DAY,scope="Narrative arithmetic only. No causal attribution for the changed follow-up or exit.",
                source=dict(round=1,at=iso(submit["at"]),refs=["d136","d137"],inputs=[req["request"],next_req["request"]],
                            answers=[d["data"]["receipt"] for d in (before,after)],review=review["response"],
                            version=lesson["version"],confirmation=js_hash(lesson),**findings),
                mentions=stated_losses(policy,repeat["decisions"],lesson["version"]),
                sameTime=dict(ref="d161",at=iso(submit["at"]),input=revisit["request"],
                              market=js_hash(context["market"]),answer=same_time["data"]["receipt"],
                              action="wait",retrieval=False,attribution="unverified"),
                reuse=dict(at=iso(y["observedAt"]),ref="d20",market=js_hash(x["market"]),
                           inputs=[left["request"],right["request"]],answers=[d["data"]["receipt"] for d in (a,b)],
                           query=digest(search["job"]["query"].encode()),adoption=digest(method["reason"].encode()),
                           samePlan=True,sameFill=True,repeatQuote=use,followUp=outcomes))


if __name__=="__main__":
    with guarded(load(GRID)["policy"]) as p:
        evidence=inspect(p)
    seal(HERE/"days"/(DAY+"-estimate.json"),evidence)
    print("Verified fee-inclusive risk, original stop, correction and same-plan counterexample")
