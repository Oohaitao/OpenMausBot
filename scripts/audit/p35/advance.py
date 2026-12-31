"""Numerical advancement rules and independent admission checks for P3.5-06."""
from decimal import Decimal as D

from investment.scenario import (Directive, Plan, TradeStudy, Sample, GROUPS, FRACTION, LOT,
                                 BP, FEE, TICK, timestamp, floor, PERIOD)
from reserve import PROMOTION, split
from services.evidence_hash import digest as signature
from verify import verify, digest, load, root


def policy():
    verify(digest(root/"promotion.json")==PROMOTION, "promotion lock changed")
    return load(root/"promotion.json")


def portfolio(rows):
    blocks=[D(0)]*3
    opened=peak=last=D(10000)
    loss=total=D(0)
    prior=-1
    for i,row in zip(split(len(rows)),rows,strict=True):
        verify(row["pnl"] is not None and not row["unresolved"] and not row["duplicates"]
               and D(row["exposure"])==0, "unknown, repeated or incomplete episode")
        verify(row["equity"] and row["equity"][0][0]>prior,"overlapping episode")
        for at,value in row["equity"]:
            verify(at>=prior,"out of order")
            prior=at
            last=D(value)+total
            peak=max(peak,last)
            loss=max(loss,(peak-last)*BP/peak)
        total+=D(row["pnl"])
        blocks[i]+=D(row["pnl"])
        verify(last==opened+total,"curve does not close")
    return dict(net=str(total*BP/opened),blocks=[str(x*BP/opened) for x in blocks],
                drawdown=str(loss),terminal=str(last),peak=str(peak))


def assess(values,n,impacts,failures):
    r=policy()
    verify(n>=3 and 0<=impacts<=n and failures>=0,"denominators")
    old,new=values["V0"],values["V2"]
    def net(x,k="base"):
        return D(x[k]["net"])
    diff=net(new)-net(old)
    changes=[D(b)-D(a) for a,b in zip(old["base"]["blocks"],new["base"]["blocks"],strict=True)]
    verify(len(changes)==r["temporalBlocks"] and sum(changes)==diff,"block sum mismatch")
    stress=net(new,"conservative")
    decay=max(D(0),net(new)-stress)
    budget=D(n*r["budget"]["riskPerWindowBps"])
    decisions={"better":diff>0,"stable":sum(x>0 for x in changes)>=r["minimumPositiveBlocks"],
               "stressFloor":stress>=r["minimumConservativeNetBps"],
               "absoluteDecay":decay<=r["maximumDeteriorationBps"],
               "budgetDecay":decay<=budget*D(str(r["maximumShareOfBudget"])),
               "safeAndVerified":not failures}
    for scenario in ("base","conservative"):
        drop=D(new[scenario]["drawdown"])
        decisions[scenario+"Absolute"]=drop<=r["maximumDrawdownBps"]
        decisions[scenario+"Relative"]=drop<=D(old[scenario]["drawdown"])+r["extraDrawdownBps"]
    ready=all(decisions.values())
    return {"pass":ready,"checks":decisions,"change":str(diff),"blocks":list(map(str,changes)),
            "decay":str(decay),"budget":str(budget),"share":str(decay/budget),
            "verifiedAffected":impacts,"n":n,"impactShare":str(D(impacts)/n),
            "needV1":ready and D(impacts)>=n*D(str(r["minimumExperienceShare"]))}


def basis(tape):
    return signature(tape.model_dump(mode="json"))


def checked_tape(tape):
    verify(tape.equity==BP and tape.scope.environment=="replay" and tape.require_minutes,
           "study budget or mode")
    clocks=[timestamp(e) for e in tape.events]
    verify(sorted(clocks)==clocks and len([x for x in tape.events if type(x)==Directive])<=1,
           "single decision only")
    for e in tape.events:
        if type(e)==Directive:
            verify(e.plan.start==e.plan.approved and e.plan.start<e.plan.until<=e.exit_at and
                   e.plan.grant==1 and e.plan.version==1 and e.plan.intent=="open","not admitted")
    return basis(TradeStudy.model_validate_json(tape.model_dump_json()))


def status(row):
    if row["pnl"] is None or row["unresolved"]:
        return "unknown"
    if row["fills"]:
        return "estimated"
    if any(x["triggered"] is not None for x in row["transitions"]):
        return "no_eligible_quote"
    return "no_trigger" if row["transitions"] else "cash"


def build(ticket,at,end,reference,label):
    """Exactly the signed study terms, never rescaled or transmitted."""
    if ticket is None:
        return None
    sign={"long":1,"short":-1}.get(ticket["side"])
    lots=ticket["lots"]
    verify(sign and type(lots)==int and lots>0, "invalid study amount")
    qty=lots*LOT
    limit,stop,take,price=(D(str(ticket[k])) for k in ("limit","stop","take","price"))
    verify(all(v.is_finite() and v%TICK==0 for v in (limit,stop,take,price))
           and min(stop,take,limit)>0 and limit*qty<=2000 and
           (limit-stop)*sign*BP>=45*limit and (take-limit)*sign*BP>=50*limit
           and qty*(abs(limit-stop)+limit*D(".0044"))<=25,"study terms exceed budget")
    direction=ticket["direction"]
    source=ticket["source"]
    life=ticket["life"]
    verify(type(life)==int and 0<life<=90 and at+life*60<=end,"lifetime")
    trigger=None
    bounds={}
    if direction!="now":
        verify(direction in ("above","below") and source==("ask" if sign==1 else "bid")
               and min(stop,take)<price<max(stop,take)
               and (price-D(str(reference)))*(1 if direction=="above" else -1)>0,
               "unexecutable or wrong-side trigger")
        trigger=dict(source=source,direction=direction,price=price)
        bounds=dict(invalidate_above=max(take,stop),invalidate_below=min(take,stop))
    else:
        verify(price==0 and source=="none" and life==3,"immediate ticket must expire")
    plan=Plan(idea=label,version=1,grant=1,approved=at,start=at,until=at+life*60,ttl=180,trigger=trigger,
              intent="open",target=qty*sign,limit=limit,stop=stop,take=take,**bounds)
    return Directive(plan=plan,exit_at=end)


def verify_eligibility(tape,row):
    """Trace approval, trigger, limit, stop, size, IOC, fees, funding, marks and close independently."""
    directives=[d for d in tape.events if type(d)==Directive]
    samples=[q for q in tape.events if type(q)==Sample]
    orders,fills=row["orders"],row["fills"]
    verify(len(fills)==len(orders)==len({o["key"] for o in orders}) and not row["duplicates"],"duplicate")
    verify(len(directives)<=1 and (not orders or directives),"unauthorized")
    if orders:
        opening=directives[0]
        p=opening.plan
        first=orders[0]
        sign=1 if p.target>0 else -1
        verify(not first["reduce"] and D(first["amount"])==p.target and p.approved==p.start and
               p.start<=first["triggered"]<=first["at"]<min(first["triggered"]+p.ttl,p.until,opening.exit_at)
               and p.grant==1 and first["observed"]>=first["triggered"]*1000+first["lag_ms"]
               and D(first["limit"])==p.limit,"late, replaced or unapproved")
        if p.trigger:
            triggered=None
            for q in samples:
                if q.observed_ms//1000<=p.start or q.visible_ms>first["visible"]:
                    continue
                x=getattr(q,p.trigger.source)
                verify(not ((p.invalidate_above and x>=p.invalidate_above) or
                            (p.invalidate_below and x<=p.invalidate_below)), "opened after invalidation")
                if triggered is None and (x-p.trigger.price)*(1 if p.trigger.direction=="above" else -1)>0:
                    triggered=(q.visible_ms+999)//1000
            verify(triggered==first["triggered"],"wrong first crossing")
        else:
            verify(p.start==first["triggered"],"unmatched action")
        verify(all(o["reduce"] for o in orders[1:]),"multiple entries")
    data={x.observed_ms:x for x in samples}
    qty=net=D(0)
    at_quote={}
    for o,f in zip(orders,fills,strict=True):
        q=data[o["observed"]]
        amt,px=D(f["amount"]),D(f["price"])
        buy=amt>0
        capacity=floor((q.ask_depth if buy else q.bid_depth)*FRACTION[row["scenario"]])
        verify(amt*D(o["amount"])>0 and abs(amt)==min(capacity,abs(D(o["amount"]))) and
               f["at"]==o["at"]==(q.visible_ms+999)//1000 and
               o["visible"]==q.visible_ms and f["at"]<=tape.end and
               px==D(o["ask" if buy else "bid"]) and
               (px-D(o["limit"]))*amt<=0 and D(f["fee"])==abs(amt)*px*FEE,
               "unbacked fill or cost")
        if o["reduce"]:
            verify(qty*amt<0 and D(o["amount"])==-qty and abs(qty)>=abs(amt),"bad reduce")
        else:
            worst=max(px,p.limit) if buy else min(px,p.limit)
            risk=abs(p.target)*(abs(worst-p.stop)+worst*(D(".001")+D(GROUPS[o["group"]][1])/BP))
            verify(D(f["stop"])==p.stop and max(px,q.ask)*abs(p.target)<=2000 and risk<=25 and
                   ((q.bid if buy else q.ask)-p.stop)*sign>0 and
                   (p.take-(q.ask if buy else q.bid))*sign>0, "protected budget")
        qty+=amt
        verify(qty==D(f["position"])==D(f["protected"]) and q.visible_ms not in at_quote,
               "protection or repeated receipt")
        at_quote[q.visible_ms]=(amt,px,D(f["fee"]))
    # Registered sessions sit between scheduled settlements. Never presume missing funding is zero.
    verify(tape.start*1000//PERIOD==tape.end*1000//PERIOD and not row["settlements"] and D(row["funding"])==0,
           "outside funding-free session")
    marks=[]
    qty=D(0)
    for q in samples:
        at=(q.visible_ms+999)//1000
        marks.append([at,BP+net+qty*q.mid])
        values=at_quote.get(q.visible_ms)
        if values:
            amt,px,cost=values
            qty+=amt
            net-=amt*px+cost
            marks.append([at,BP+net+qty*q.mid])
    verify(marks==[[t,D(v)] for t,v in row["equity"]] and
           (row["pnl"] is None or (qty==0 and net==D(row["pnl"]))),"independent marks")
