"""Reproducible engineering checks. Programmed test instructions, no lead, no return comparison."""
from decimal import Decimal as D
import json
import subprocess
import sys
from time import perf_counter

from feed import get_clickhouse_client, parts
from historical_replay import development_frame, signature
from investment.scenario import Sample, timestamp
from scenario_review import native
from verify import root, verify
from virtual_clock import Episode, replay_steps


def reader():
    script="""import {auditSource} from './server/agency/audit-source.ts';
    process.stdout.write(JSON.stringify(auditSource(process.env.OMB_L4_AUDIT_DB).mandate.owner));"""
    owner=json.loads(subprocess.check_output(["node","--input-type=module","-e",script],cwd=root.parents[2]))
    verify(owner,"missing read-only comparison owner")
    return owner


def coverage(db):
    frames=[development_frame(db,w["id"],d) for w in parts["development"] for d in range(0,46,3)]
    return dict(cuts=len(frames),bars3=sum(len(f["bars3"]) for f in frames),
                bars15=sum(len(f["bars15"]) for f in frames),quotes=sum(len(f["book"]) for f in frames),
                metrics=sum(6-f["metrics"].count(None) for f in frames),root=signature([f["source"] for f in frames]))


def cases():
    gate=dict(source="close",period=900,direction="below",price=49562.2,factors=[
        dict(metric="volume_ratio",operator="gt",threshold=1,window=20),
        dict(metric="taker_buy_ratio",operator="lt",threshold=.45,window=1),
        dict(metric="funding_pct",operator="lte",threshold=1,window=1),
        dict(metric="oi_change_pct",operator="gt",threshold=-1,window=1)])
    def commit(lots,limit,stop,take,trigger=None,life=3,review=None,kind="commit"):
        return dict(kind=kind,review=review,order=dict(lots=lots,limit=limit,stop=stop,take=take,
                                                      life=life,trigger=trigger))
    pending=commit(5,48550,46200,49100,dict(source="ask",direction="above",price=48500),21)
    timer=dict(pending,review=dict(atMinute=6))
    return {
        "W01-expiry":[pending],
        "W01-withdraw":[timer,dict(kind="cancel")],
        "W01-replace":[timer,commit(5,47200,46600,47900,kind="replace")],
        "W03-research":[dict(kind="watch",review=dict(on=gate)),dict(kind="finish")],
        "W03-filter":[commit(-10,49000,49700,48300,gate,33)],
        "W03-take":[commit(-20,49200,49786,48900,dict(source="bid",direction="below",price=49562.2),30)],
        "W06-residual":[dict(kind="watch",review=dict(atMinute=9)),commit(-36,48800,49250,48300)],
        "W06-manage":[commit(16,49150,48800,49600,review=dict(onPosition=True)),
                      commit(20,49150,48850,49600,kind="manage")],
        "W10-gap":[commit(4,48600,47700,49600)],
        "W11-stop":[commit(-19,48600,49200,48000)]}


def summary(r):
    return dict(orders=len(r["orders"]),effects=[f["effect"] for f in r["fills"]],
                trigger=next((e["triggered"] for e in r["transitions"] if e["reason"]=="triggered"),None),
                terminal=r["transitions"][-1]["reason"] if r["transitions"] else "cash",
                partial=sum(f["partial"] for f in r["fills"]),settlements=len(r["settlements"]),
                **{k:r[k] for k in ("spread","slippage","fees","funding","net_bps","unresolved")})


def run(db):
    owner=reader()
    checks={}
    matched=[]
    virtual=steps=samples=0
    for label,actions in cases().items():
        name=label[:3]
        e=Episode(db,name)
        wakes=[]
        for action in actions:
            p=e.prompt()
            verify(p,"unexpected extra decision")
            wakes.append(p["wake"]["kind"])
            e.submit(p["key"],action)
        tape=e.tape()
        result=e.result(owner)
        verify(result==replay_steps(db,name,e.records).result(),"recovery changed the result")
        verify(all(x.at<=e.end if hasattr(x,"at") else timestamp(x)<=e.end*1000 for x in tape.events),"late event")
        virtual+=e.end-e.anchor-60
        steps+=len(e.records)
        samples+=sum(isinstance(x,Sample) for x in tape.events)
        checks[label]=dict(wakes=wakes,choices=signature(e.records),events=result["inputs"],result=signature(result))
        for k,r in result["scenarios"].items():
            verify(not r["duplicates"] and D(r["exposure"])==0,"unsettled or duplicated action")
            checks[label][k]=summary(r)
            matched.append((tape,r))
    return dict(scope="exposed engineering cases only",virtualSeconds=virtual,quotes=samples,programChoices=steps,
                inferenceRequests=0,paths=len(matched),nautilus=native(matched),cases=checks)


if __name__=="__main__":
    verify(sys.argv[1:] in (["--coverage"],["--branches"]),"select an exposed diagnostic")
    start=perf_counter()
    db=get_clickhouse_client()
    try:
        result=coverage(db) if sys.argv[1]=="--coverage" else run(db)
        print(json.dumps(result,indent=2,allow_nan=False))
    finally:
        db.close()
    print("seconds",round(perf_counter()-start,3),file=sys.stderr)
