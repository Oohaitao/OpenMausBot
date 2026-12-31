"""Regression for four invalid hypothetical entries. No signal search or answer regrading."""
from scenario_review import (D, TradeStudy, Plan, Directive, SCOPE, get_clickhouse_client, quotes,
    bounds, ideas, history, audited, verify, signature)
from conditional_review import alternative
import json
import sys


def regress(remote=False):
    db=get_clickhouse_client()
    owner=history()["owner"] if remote else None
    checks=[]
    for tag, offset in [("W10",0),("W10",900),("W11",0)]:
        row=ideas()[tag][0]
        start=row["at"]+offset
        original=alternative(row["result"][0],row["at"],True)
        plan=Plan.model_validate({**original.model_dump(), "target":"-.041","trigger":None,
                                  "start":start,"approved":start})
        xs=quotes(db,start,start+90)
        verify(xs and xs[0].bid==D({("W10",0):"48298",("W10",900):"48278",("W11",0):"48809.1"}[tag,offset]),
               "original primary quote")
        sample=xs[0]
        verify((sample.ask>=plan.stop if tag=="W10" else abs(plan.target)*sample.bid>D(2000)),"invalid setup")
        data=TradeStudy(scope=SCOPE,start=start,end=bounds(tag,3)[1],
                        events=[Directive(plan=plan,exit_at=start+900),sample])
        result=audited(data,owner)
        verify(all(not r["orders"] and r["pnl"]=="0" for r in result["scenarios"].values()),"bad admission")
        checks.append(dict(case=tag,decision=start,bid=str(sample.bid),ask=str(sample.ask),
                           proof=signature(result)))
    return checks


if __name__=="__main__":
    verify(sys.argv[1:] in ([],["--deployed"]),"flags")
    print(json.dumps(regress(bool(sys.argv[1:])),indent=2))
