"""Arithmetic control only. Never classify an incomplete development pair as a scored one."""
from decimal import Decimal as D
from json import loads

from decision import parse
from guard import PRIVATE, ROOT, load, require, seal
from learning_exits import commands
from learning_prefix import reconstruct
from learning_pair_verify import verify
from paired_path import command
from plans import SLIPS
from preflight import fingerprint
from replay import DEV, load_window, replay_guard
from score import compare, gates, replace_pair
from score_controls import Leg, audit_series, display
from score_reference import thresholds
from settlement import reconcile, report


def confirmed_prefix(tape,policy,name,arm,partial):
    """Only recover signed legs ending at the original flat checkpoint."""
    prefix=partial[arm]
    require(not prefix["complete"] and not prefix["active"] and not prefix["corrections"] and
            prefix["lastFlatMinute"]==prefix["nextMinute"] and not prefix["unfinishedTools"] and
            not any(e["resizes"] for e in prefix["closedBaseTrades"]),"UNRESOLVED_PREFIX")
    directory=PRIVATE/(name+"-"+arm)
    version=count=0
    signed=[]
    for f in sorted(directory.glob("*.summary"),key=lambda p:load(p.with_suffix(".request"))["started"]):
        data=loads(load(f.with_suffix(".request"))["body"]["messages"][1]["content"])
        reply=load(f.with_suffix(".response"))["reply"]
        if reply.get("toolCalls"):
            continue
        count+=1
        cmds,version=command(parse(reply["text"]),data["observedAt"],load(f)["receipt"],version,[])
        signed.extend(cmds)
    require(count==prefix["decisions"],"PREFIX_DECISIONS")
    for slip in SLIPS:
        actual,=reconcile(tape,policy,signed,slip=slip)
        if slip==SLIPS[0]:
            require(D(report([actual])["netPct"])==D(prefix["markedNetPct"]),"PREFIX_MISMATCH")
        require(all(e.at<=tape.start+60*prefix["nextMinute"] for e in actual.events) and
                all(not m.qty and m.equity==actual.equity for m in actual.marks[prefix["nextMinute"]-1:]),
                "UNRESOLVED_COST_PATH")
    return Leg(tuple(signed),True)


def control():
    first="learning-pair-1-4"
    second="learning-pair-1-5"
    full=verify(3)
    partial=reconstruct(4)
    require(full==load(ROOT/(first+"-check.json")) and partial==load(ROOT/(second+"-prefix.json")),
            "CONTROL_DRIFT")
    with replay_guard(learning=True) as policy:
        tapes=tuple(load_window(DEV[i]) for i in (3,4))
        series={"cash":[Leg((),False),Leg((),False)]}
        for arm in ("v0","v2"):
            signed=commands(PRIVATE/(first+"-"+arm),load(ROOT/(first+"-result.json"))[arm],
                            tapes[0].start,full[arm])
            series[arm]=[Leg(tuple(signed),False),confirmed_prefix(tapes[1],policy,second,arm,partial)]
        evidence={}
        for label,sensitivity in (("originalLegs",False),("cashPair",True)):
            omitted={i for i,(a,b) in enumerate(zip(series["v0"],series["v2"],strict=True))
                     if replace_pair(a.missing,b.missing,sensitivity)}
            require(omitted==({1} if sensitivity else set()),"INCORRECT_OMISSION")
            rows={}
            for name,legs in series.items():
                x,y=(audit_series(policy,tapes,legs,omitted,slip) for slip in SLIPS)
                require(len(x["changes"])==len(y["changes"])==2 and
                        (name!="cash" or x==y and not x["netPct"] and not x["drawdownPct"] and not x["feePct"])
                        and (not sensitivity or x["changes"][1]==y["changes"][1]==0),"LOST_CONTROL")
                rows[name]=dict(base=x,conservative=y,decayPp=x["netPct"]-y["netPct"])
            args=(rows["v0"]["base"]["changes"],rows["v2"]["base"]["changes"],
                  rows["v2"]["conservative"]["changes"],())
            require(compare(*args)==thresholds(*args) and not compare(*args)["pass"] and
                    not gates(True,True,("missing_evidence",)),"FALSE_ADMISSION")
            evidence[label]=dict(omittedPairs=[i+1 for i in sorted(omitted)],legs=rows)
        for who in ("v0","v2"):
            require(evidence["originalLegs"]["legs"][who]["base"]["changes"][1]!=0,"LOST_REALIZED_PNL")
        return display(dict(row="P3.6-10",policyVersion=policy.version,
            scope="Accounting controls only. Prior development 4 and signed legs through the flat checkpoint of 5. "
                  "No responses inferred, no performance estimate and no use in model decisions.",
            complete=fingerprint(first+"-check.json"),partial=fingerprint(second+"-prefix.json"),
            unknownRequests=sum(partial[k]["unknown"] is not None for k in ("v0","v2")),
            independentScore=None,holdoutAuthorized=False,**evidence))


if __name__=="__main__":
    data=control()
    seal(ROOT/"current-score-check.json",data)
    print("Reconciled two accounting controls and cash with current limits, no independent prices.")
