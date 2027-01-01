"""Per-leg attribution, with only locked, actually signed alternatives. No replacement decisions."""
from fractions import Fraction as Q
from guard import ROOT,digest,load,require,seal
from plans import CASH,SLIPS
from replay import DEV,load_window,replay_guard
from settlement import reconcile,percent,report
from timing_check import alternatives,signed_commands


def per_leg(path):
    rows=[]
    opened=None
    for e in path.events:
        if e.type=="entered":
            require(opened is None,"DUPLICATE_OR_OVERLAP")
            opened=e
        if e.type=="exited":
            require(opened and opened.version==e.version and opened.qty==-e.qty
                    and opened.at<=e.at,"UNPAIRED_LEG")
            fees=Q(opened.fee)+Q(e.fee)
            pnl=Q(opened.qty)*(Q(e.price)-Q(opened.price))-fees
            rows.append(dict(version=e.version,entry=opened.at,exit=e.at,reason=e.reason,
                             feePct=percent(fees/Q(CASH)),netPct=percent(pnl/Q(CASH)),
                             attribution="wrong_action" if pnl<0 else "positive_action" if pnl>0 else "flat"))
            opened=None
    require(opened is None and sum(Q(x["netPct"]) for x in rows)==100*Q(path.equity-CASH)/Q(CASH)
            and sum(Q(x["feePct"]) for x in rows)==100*Q(path.fees)/Q(CASH),"UNRECONCILED_TOTAL")
    return rows


def audit(policy):
    tape=load_window(DEV[2])
    lead,_=signed_commands(tape,policy,"plans-3")
    now,later=alternatives(policy,load(ROOT/"timing-1.json"))
    require(now and later and now[0]["plan"]==later[0]["plan"] and now[0]["receipt"]==later[0]["receipt"]
            and later[0]["at"]-now[0]["at"]==900,"NO_MATCHED_SIGNATURE")
    original=load(ROOT/"execution-1-incomplete.json")
    output={}
    for label,cost in zip(("base","stress"),SLIPS,strict=True):
        item=original["realized"]["slippage"][label]
        paths={}
        for k,commands in (("lead",lead),("early",now),("wait",later),("cash",[])):
            p,=reconcile(tape,policy,commands,slip=cost)
            require(item["paths"][k]==report([p]),"CHANGED_ESTIMATE")
            if k=="lead":
                require(all(m.qty==0 and m.equity==p.equity and m.fees==p.fees
                            for m in p.marks if m.at>=original["missing"]["at"]),"UNRESOLVED_AT_FAULT")
            paths[k]=per_leg(p)
        output[label]=paths
    return dict(registered=digest((ROOT/"timing-1.json").read_bytes()),
        realized=digest((ROOT/"execution-1-incomplete.json").read_bytes()),legs=output,
        missing=original["missing"],notes="Per-leg returns use initial virtual equity. A missing assessment is never a trade. No imputed opportunity after the cutoff.")


if __name__=="__main__":
    with replay_guard() as account:
        result=audit(account)
    seal(ROOT/"execution-legs.json",result)
    print(result["legs"])
