"""P3.6-10 development controls only. No inference or access to an independent window."""
from dataclasses import dataclass
from decimal import Decimal as D, localcontext
from fractions import Fraction as Q

from execution_cases import examples
from guard import ROOT, digest, load, require, seal
from plans import CASH, FEE, SLIPS
from replay import DEV, load_window, replay_guard
from score import compare, gates, replace_pair, summarize
from score_reference import thresholds, totals
from settlement import reconcile
from settlement_ref import calculate
from timing_check import alternatives, signed_commands


@dataclass(frozen=True)
class Leg:
    commands: tuple
    missing: bool


def display(value):
    if type(value) is Q:
        with localcontext() as ctx:
            ctx.prec=38
            return format(D(value.numerator)/D(value.denominator),"f")
    if type(value) is dict:
        return {k: display(v) for k,v in value.items() if k!="changes"}
    if isinstance(value,(tuple,list)):
        return [display(x) for x in value]
    return value


def audit_series(policy,tapes,legs,omitted,slip):
    require(slip in SLIPS and len(tapes)==len(legs) and all(t.start in DEV for t in tapes),"OUTSIDE_CONTROL")
    require(all(type(i) is int and 0<=i<len(tapes) for i in omitted),"MISSING_OUTSIDE_CONTROL")
    results=[]
    references=[]
    seen=set()
    cash=CASH
    oracle=Q(10000)
    for i,(tape,leg) in enumerate(zip(tapes,legs,strict=True)):
        for cmd in leg.commands:
            require(cmd["signed"] is True and cmd["receipt"] not in seen,"DUPLICATE_OR_UNSIGNED")
            seen.add(cmd["receipt"])
        active=[] if i in omitted else list(leg.commands)
        paths=reconcile(tape,policy,active,equity=cash,slip=slip)
        principal=paths[0]
        expected=calculate(tape,policy,active,oracle,Q(4 if slip==SLIPS[0] else 17,10000),set())
        require(principal==expected and principal.marks[-1].qty==0,"PRIMARY_OR_CARRY_DRIFT")
        # These signed controls have no ambiguous fills. Never substitute a favorable path.
        require(len(paths)==1 and not any(e.ambiguous for e in principal.events),"AMBIGUOUS_DEVELOPMENT_CONTROL")
        if i in omitted:
            require(not principal.events and all(m.cash==cash==m.equity and not m.fees and not m.qty
                                                for m in principal.marks),"CASH_PAIR_DRIFT")
        results.append(principal)
        references.append(expected)
        cash=principal.equity
        oracle=expected.equity
    starts=tuple(t.start for t in tapes)
    actual=summarize(starts,results)
    require(actual==totals(starts,references),"SCORE_DRIFT")
    return actual | dict(fills=[sum(e.type=="entered" for e in r.events) for r in results],
                         nonfills=[sum(e.type=="not_filled" for e in r.events) for r in results],
                         marks=digest([[list(map(str,m)) for m in r.marks] for r in results]))


def development(policy):
    require(CASH==10000 and FEE==D(".0005") and SLIPS==(D(".0004"),D(".0017")),"COST_DRIFT")
    tapes=tuple(load_window(t) for t in DEV[:3])
    lead=[]
    for i,tape in enumerate(tapes):
        name="plans-"+str(i+1)
        record=load(ROOT/(name+"-result.json"))
        commands,terminal=signed_commands(tape,policy,name)
        require(not terminal["active"] and (record.get("complete",True) is False)==("missing" in record),
                "UNRESOLVED_CONTROL")
        lead.append(Leg(tuple(commands),"missing" in record))
    require([i for i,x in enumerate(lead) if x.missing]==[2],"UNEXPECTED_INCOMPLETE_PATH")
    early,_=alternatives(policy,load(ROOT/"timing-1.json"))
    require(early and not lead[0].commands and lead[1].commands and lead[2].commands,"MISSING_SIGNED_CONTROL")
    # Substitute the earlier signed timing control only on window 3. This is not a method candidate.
    control=[*lead[:2],Leg(tuple(early),False)]
    cash=[Leg((),False) for _ in tapes]
    reports={}
    for label,sensitivity in (("original",False),("cashPairs",True)):
        excluded={i for i,(a,b) in enumerate(zip(lead,control,strict=True))
                  if replace_pair(a.missing,b.missing,sensitivity)}
        require(excluded==({2} if sensitivity else set()),"MISSING_PAIR")
        scenario={}
        for name,legs in (("lead",lead),("timingControl",control),("cash",cash)):
            primary,conservative=(audit_series(policy,tapes,legs,excluded,s) for s in SLIPS)
            scenario[name]=dict(base=primary,conservative=conservative,
                                costDecayPp=primary["netPct"]-conservative["netPct"])
        require(all(not scenario["cash"][key]["netPct"] and not scenario["cash"][key]["drawdownPct"]
                    and not scenario["cash"][key]["feePct"] for key in ("base","conservative")),"CASH_NOT_FLAT")
        for cost in ("base","conservative"):
            x,y=(scenario[k][cost] for k in ("lead","timingControl"))
            require(x["windows"][:2]==y["windows"][:2] and
                    (not sensitivity or x==y and x["changes"][-1]==0),"UNEQUAL_CASH_HANDLING")
        t=scenario["timingControl"]
        args=(scenario["lead"]["base"]["changes"],t["base"]["changes"],t["conservative"]["changes"],())
        metrics=compare(*args)
        require(metrics==thresholds(*args) and not metrics["pass"],"SAMPLE_OR_THRESHOLD_DRIFT")
        reports[label]=dict(excludedPairs=[i+1 for i in sorted(excluded)],series=scenario,
                            timingMinusLeadPp=metrics["revisionMinusBaselinePp"],
                            timingMinusLeadByWindowPp=metrics["differencePp"],segmentsPp=metrics["segmentsPp"])
    actual=reports["original"]["series"]
    sensitivity=reports["cashPairs"]["series"]
    require(actual["lead"]["base"]["changes"][-1]!=0 and actual["timingControl"]["base"]["changes"][-1]!=0 and
            actual["lead"]["base"]["changes"][1]<0 and actual["lead"]["conservative"]["nonfills"][-1]==2 and
            actual["lead"]["base"]["windows"][:2]==sensitivity["lead"]["base"]["windows"][:2],
            "LOST_ORIGINAL_OR_NEGATIVE_CONTROL")
    # A real dual-touch minute is a separate execution branch only.
    adverse,favorable=reconcile(tapes[0],policy,examples(tapes[0])["both"])
    require(adverse.equity<favorable.equity and adverse.events[-1].reason=="stop" and
            favorable.events[-1].reason=="take" and not gates(True,True,("favorable_only",)),
            "AMBIGUITY_OPTIMISM")
    return display(dict(row="P3.6-10",scope="Three development windows. Engineering controls only. No V2, no independent score.",
                        version=policy.version,windowCount=len(tapes),newCalls=0,decisionChanges=0,
                        dualTouchControl={"principal":"stop","other":"take"},
                        missing=load(ROOT/"plans-3-result.json")["missing"],checks=reports))


if __name__=="__main__":
    with replay_guard() as account:
        record=development(account)
    seal(ROOT/"score-controls.json",record)
    for name,data in record["checks"].items():
        print(name,{k:(v["base"]["netPct"],v["base"]["drawdownPct"],v["conservative"]["netPct"])
                    for k,v in data["series"].items()})
