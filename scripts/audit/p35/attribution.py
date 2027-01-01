"""Two-sided diagnosis on already-exposed decisions. No inference or replay writes."""
from collections import Counter
from decimal import Decimal as D
import json
import subprocess
import sys

from conditional_review import ideas as offers, history, alternative, bars_at, close_event
from feed import get_clickhouse_client, bounds
from verify import root, load, digest, verify
from investment.scenario import Directive, Plan, Market, floor, TICK, plain
from services.evidence_hash import digest as signature
from scenario_review import audited, native, tape_for, official

plan=load(root/"attribution.json")
scope="Previously seen development only. One current decision versus no entry. No full-trajectory imputation or independent improvement claim."
labels=("direction","waiting","entry","size","stop","exit","market_cost","system")
rules=plan["executionRules"]
correction="1c11426621eca1b6a84c38538a62e343fafbc7fc"
first="3f24ac4b420d7b5335786eed49f4df84a11cfe251aad1f8a715f1c53d8d3b60c"


def check_seals():
    verify(digest(root/"attribution.json")=="0581f4d9d78bfcf28070fc4ac1ea607b8b699836a91a8545924f185ee9b34fb7",
           "diagnostic plan changed")
    for key,h in plan["frozen"].items():
        verify(digest(root/key)==h,key)
    diff=subprocess.check_output(["git","diff","--name-only",plan["execution"],correction,
                  "--","quant/investment","scripts/audit/p35/scenario_review.py","scripts/audit/p35/nautilus_check.py"])
    verify(diff.decode().splitlines()==["quant/investment/scenario.py","scripts/audit/p35/scenario_review.py"],
           "unexpected correction")
    for path in ("quant/investment/conditional.py","quant/investment/scenario.py",
                 "scripts/audit/p35/nautilus_check.py","scripts/audit/p35/scenario_review.py"):
        verify((root.parents[2]/path).read_bytes()==subprocess.check_output(
            ["git","show",correction+":"+path]),"estimator changed")


def windows():
    return load(root/"results.json")["episodes"]


def proposals():
    # No raw amounts, account identifiers, messages, contacts or private intent fields in the summary.
    src="""
    import {fixedRoute} from './scripts/audit/p35/fixed-route.ts';
    const {book:{m}}=fixedRoute(), records=[];
    const known=new Set(['INTENT_EXPIRED','STOP_DIRECTION_OR_DISTANCE_INVALID','CAPITAL_CHANGED',
                          'LOSS_BOUND_OR_EXIT_MISSING']);
    for (const [i,v] of m.views.slice(0,462).entries()){
      if (v.action!=='propose')continue;
      const w=m.work.find(x=>x.id===v.work);
      const from=m.receipts.filter(r=>r.work===w.id);
      if(v.withdrawn||from.some(r=>r.recallSuppressed)||!v.risk?.modeState?.eligible||!v.intent||
         !v.execution||v.execution.reason&&!known.has(v.execution.reason))throw Error('unavailable');
      const reason=v.execution.reason||null;
      const bucket=reason==='LOSS_BOUND_OR_EXIT_MISSING'?'unprotected_request':
         reason==='STOP_DIRECTION_OR_DISTANCE_INVALID'?'invalid_stop_at_check':
         reason==='INTENT_EXPIRED'?'late_intent':reason==='CAPITAL_CHANGED'?'changed_capital':'executed';
      records.push({version:i+1,ownerOrigin:!!w.ownerAuthored,assessment:v.risk.status,reason,
        classification:bucket,result:v.execution.status,hasExecutionReceipt:!!v.executions?.length});
    }
    console.log(JSON.stringify(records))
    """
    data=json.loads(subprocess.check_output(["node","--input-type=module","-e",src],timeout=20))
    verify([x["version"] for x in data]==[370,374,376,382,386,387,409] and
           all((x["result"]=="EXECUTED")==x["hasExecutionReceipt"] for x in data),"historical precheck")
    return data


def screen(frames):
    c=plan["C"]
    for j,b in enumerate(frames[:3]):
        if b["volumeMultiple"]<=c["minVolume"]:
            continue
        if b["close"]>b["priorHigh"] and b["buyer"]>c["buyAbove"]:
            return j,1
        if b["close"]<b["priorLow"] and b["buyer"]<c["sellBelow"]:
            return j,-1


def sign_group(rows):
    if any(r["net_bps"] is None for r in rows):
        return "unresolved"
    if not any(r["fills"] for r in rows):
        return "no_execution"
    returns=[D(x["net_bps"]) for x in rows]
    if min(returns)>0:
        return "possible_cost"
    if max(returns)<0:
        return "possible_avoidance"
    return "mixed"


def size(weight,limit):
    return floor(D(str(weight))*rules["equity"]/limit)


def build_b(row,name):
    item=row["result"][0]
    b=item["terms"]
    p=alternative(item,row["at"],True)
    units=size(b["weight"],p.limit)
    start=row["at"]+(900 if name=="later" else 0)
    liquidation=min(row["at"]-60+900*b["holdBars"],bounds(row["id"],3)[1])
    if start>=min(p.until,liquidation):
        return None
    pinned=dict(start=start,approved=start,ttl=rules["ttl"],target=units*(1 if p.target>0 else -1),
                trigger=p.trigger if name=="confirm" else None)
    return Directive(plan=Plan.model_validate({**p.model_dump(),**pinned}),exit_at=liquidation)


def build_c(w,j,sign):
    c=plan["C"]
    f=w["market"][j]
    close=D(str(f["close"]))
    def price(bp):
        return (close*(10000+sign*bp)/10000).quantize(TICK)
    limit=price(c["adverseLimitBps"])
    start=f["visibleBy"]
    end=bounds(w["id"],3)[1]
    p=Plan(idea="fixed-impulse",version=1,start=start,approved=start,until=end,grant=1,ttl=rules["ttl"],
           intent="open",target=sign*size(c["weight"],limit),limit=limit,stop=price(-c["stopBps"]),
           take=price(c["targetBps"]),trigger=None)
    return Directive(plan=p,exit_at=end)


def attributed(r,sign,decision,missing):
    fills=r["fills"]
    first=fills[0] if fills else None
    initial=first["amount"] if first else "0"
    net=r["net_bps"]
    reasons=r["reasons"]
    gross=r["gross"]
    raw=r["mid_pnl"]
    last=fills[-1] if len(fills)>1 else None
    price_issues=sorted(set(reasons)&{"not_triggered","price_outside","execution_expired","plan_expired"})
    status="matched" if first else "no_quote_inside_limit" if "price_outside" in reasons else (
        "preflight_blocked" if "precheck_failed" in reasons or "size_outside" in reasons else
        "no_entry_before_end")
    return dict(direction=dict(side="long" if sign>0 else "short",midOnly=raw,
                    originalAtEntry=decision),
        waiting=dict(alternativeMinusFlatBps=net if decision else None,
                     classification=sign_group([r]) if decision else "missing_decision"),
        entry=dict(status=status,reasons=price_issues,first=first["at"] if first else None,
                   triggered=r["triggered"],matched=first and first["price"]),
        size=dict(requested=r["requested"],initial=initial,partial=first and first["partial"],
                  contributionScale="actual estimated slice, not full order"),
        stop=dict(triggered=any(x["effect"]=="stop" for x in fills),planned=r["stop"],
                  gapBeyondStop=plain(max(D(0),sign*(D(r["stop"])-D(last["price"]))))
                       if last and last["effect"]=="stop" else None),
        exit=dict(mode=last["effect"] if last else None,time=last and last["at"],cutoff=r["exitAt"],
                  residual=r["exposure"]),
        market_cost=dict(**{k:r[k] for k in ("spread","slippage","fees","funding","groups")},
                         reversedByCosts=bool(raw and D(raw)>0 and net and D(net)<=0),
                         reversedByFeesOrFunding=bool(gross and D(gross)>0 and net and D(net)<=0)),
        system=dict(missingAnswers=missing,unresolved=r["unresolved"],chainComplete=not missing))


def path(result,directive):
    r={k:result[k] for k in ("net_bps","mid_pnl","gross","fees","slippage","spread","funding","fills","exposure",
                             "unresolved","drawdown_bps")}
    r["reasons"]=list(dict.fromkeys(x["reason"] for x in result["transitions"]))
    r["groups"]=[o["group"] for o in result["orders"]]
    r["triggered"]=next((x["triggered"] for x in result["transitions"] if x["triggered"] is not None),None)
    r.update(requested=plain(directive.plan.target),stop=plain(directive.plan.stop),exitAt=directive.exit_at)
    return r


def measure(db,owner,cross,w,d,sign,decision,missing,events=()):
    verify(d is not None,"no remaining horizon")
    stream=tape_for(db,w,[d],events)
    output=audited(stream,owner)
    scenarios={}
    for k,r in output["scenarios"].items():
        cross.append((stream,r))
        p=path(r,d)
        scenarios[k]=dict(receipt=signature(r),path=p,breakdown=attributed(p,sign,decision,missing))
    return dict(inputs=output["inputs"],comparison=sign_group(list(output["scenarios"].values())),
                scenarios=scenarios)


def branch_b(db,owner,cross,w,group):
    used=set()
    result=[]
    for row in group:
        if not row["result"]:
            continue
        item=row["result"][0]
        if not item.get("terms") or item["version"] in used:
            continue
        used.add(item["version"])
        verify(row["answer"] and item["decision"] in ("wait","update"),"non-answer cannot start B")
        missing=[r["j"] for r in group if r["j"]>=row["j"] and not r["answer"]]
        terms=item["terms"]
        sign=1 if terms["side"]=="long" else -1
        gap=sign*(D(str(terms["entry"]))-D(str(terms["condition"]["price"])))*10000/D(str(terms["entry"]))
        data=dict(window=w,origin=dict(id=item["id"],version=item["version"],seal=row["seal"],
                  breakEvenAtLimit=item["pricing"]["atEntry"]["breakEvenProbability"],
                  stressRatio=item["pricing"]["stress"]["ratio"],rationale=item["explanation"],
                  choice=item["decision"],step=row["j"],gateBandBps=plain(gap),
                  weight=terms["weight"],entry=terms["entry"],entryUntil=terms["until"],holdBars=terms["holdBars"]),
                  sign=sign,missing=missing,branches={})
        for name in ("now","later","confirm"):
            d=build_b(row,name)
            events=[]
            if name=="confirm":
                for j in range(row["j"]+1,4):
                    bar=bars_at(db,w,j)
                    event=close_event(bar["bars"])
                    if event["at"]<min(d.exit_at,d.plan.until):
                        events.append(Market(kind="market",event=str(j),**event))
            data["branches"][name]=measure(db,owner,cross,w,d,sign,item["decision"],missing,events)
        data["administrativeExit"]=row["at"]-60+900*terms["holdBars"]>d.exit_at
        result.append(data)
    return result


def branch_c(db,owner,cross,w,tickets):
    signals=screen(w["market"])
    a=w["decisions"]["D2"]
    missing=[j for j,x in enumerate(a) if x is None]
    verify(all(x is None or x["action"]=="wait" for x in a),"reassess A cash path")
    output=dict(window=w["id"],regime=w["regime"],missing=missing,
                original=[x and dict(action=x["action"],idea=x["idea"],reason=x["primary"]) for x in a],
                seals=[r["seal"] for r in tickets if r["id"]==w["id"] and r["arm"]=="D2"])
    verify(len(output["seals"])==3,"unsealed D2")
    if not signals:
        return output
    j,sign=signals
    x=w["market"][j]
    bar=bars_at(db,w["id"],j)
    verify(x["source"]==bar["digest"] and x["visibleBy"]==bar["cutoff"],"frame mismatch")
    latest=bar["bars"][-1]
    prior=bar["bars"][-6:-1]
    raw=dict(close=latest["c"],priorHigh=max(x["h"] for x in prior),priorLow=min(x["l"] for x in prior),
             volumeMultiple=latest["v"]*20/sum(x["v"] for x in bar["bars"][-21:-1]),
             buyer=latest["taker_buy_ratio"])
    verify(screen([raw])==(0,sign),"rounded gate")
    d=build_c(w,j,sign)
    action=a[j] and a[j]["action"]
    output.update(step=j,sign=sign,frame=bar["digest"],decision=action,terms=d.model_dump(mode="json"),
                  path=measure(db,owner,cross,w["id"],d,sign,action,missing))
    return output


def validate(data):
    check_seals()
    verify(len(data["B"])==9 and len(data["C"])==12 and len(data["A"])==26,"cohort")
    verify(sum(bool(c.get("path")) for c in data["C"])==6,"signal selection")
    verify(sum(x["status"]=="missing" for x in data["A"])==8,"missing")
    verify(data["cost"]["requests"]==55 and data["cost"]["retries"]==29 and
           data["cost"]["knownTokens"]==2967241,"cost")
    verify(len({(x["window"],x["origin"]["version"]) for x in data["B"]})==9,"duplicate B")
    for b in data["B"]:
        verify(set(b["branches"])=={"now","later","confirm"},"missing alternative")
    verify(data["nautilus"]["orders"]==data["nautilus"]["matched"],"match")
    for b in data["B"]:
        for scenario in ("base","conservative","optimistic"):
            paths=[a["scenarios"][scenario]["path"] for a in b["branches"].values()]
            for key in ("requested","stop","exitAt"):
                verify(len({p[key] for p in paths})==1,"not a timing comparison")


def verify_correction(records):
    path=root.parents[2]/".git/p35/att05-failed-1.json"
    verify(digest(path)==first,"first diagnostic changed")
    earlier=load(path)
    verify(all(earlier[k]==records[k] for k in ("A","historical","anchors","cost")),"different input")
    changes=[]
    def check(prev,now,key):
        verify(prev["inputs"]==now["inputs"],"event substitution")
        for k,old in prev["scenarios"].items():
            nxt=now["scenarios"][k]
            if nxt["receipt"]==old["receipt"]:
                continue
            if old["path"]["fills"]!=nxt["path"]["fills"]:
                verify(old["path"]["fills"] and not nxt["path"]["fills"],"introduced fill")
                changes.append([*key,k])
    for old,new in zip(earlier["B"],records["B"],strict=True):
        for name in old["branches"]:
            check(old["branches"][name],new["branches"][name],[old["window"],name])
    for old,new in zip(earlier["C"],records["C"],strict=True):
        if old.get("path"):
            check(old["path"],new["path"],[old["window"],"C"])
    verify(len(changes)==4 and all(row[0] in ("W10","W11") for row in changes),"unexpected changed fills")
    return changes


def run(remote):
    check_seals()
    db=get_clickhouse_client()
    owner=history()["owner"] if remote else None
    facts=proposals()
    cross=[]
    group=offers()
    a=[]
    for w,cases in group.items():
        for r in cases:
            outcome=r["result"][0] if r["result"] else None
            status="missing" if not r["answer"] else "none" if not outcome else outcome["decision"]
            verify(status in ("none","wait","update","invalidate","missing"),"A was active")
            a.append(dict(window=w,step=r["j"],at=r["at"],seal=r["seal"],status=status,
                          program=outcome and outcome["decision"],attempts=len(r["attempts"])))
    b=[row for w,rows in group.items() for row in branch_b(db,owner,cross,w,rows)]
    tickets=load(root/"results.json")["records"]
    c=[branch_c(db,owner,cross,w,tickets) for w in windows()]
    results=[x for v in group.values() for r in v for x in r["attempts"]]
    used=Counter()
    for r in results:
        if r["error"]:
            used[r["error"]]+=1
    records=dict(scope=scope,parameters=digest(root/"attribution.json"),priorInvalid=first,
        estimatorCorrection=correction,
        A=a,B=b,C=c,channels=list(labels),historical=facts,anchors=official(),nautilus=native(cross),
        cost=dict(newInference=0,requests=len(results),retries=len(results)-len(a),
                  rejected=dict(used),knownTokens=sum(t["usage"]["input"]+t["usage"]["output"] for t in results if t["usage"]),
                  missingUsage=sum(not t["usage"] for t in results),missingUSD=all(t["usd"] is None for t in results),
                  priorBase="P3.5-01 results and P3.5-02 attempts are references, not new calls."))
    validate(records)
    records["invalidAdmissionsRemoved"]=verify_correction(records)
    return records


if __name__=="__main__":
    verify(sys.argv[1:] in ([],["--deployed"]),"flags")
    print(json.dumps(run(bool(sys.argv[1:])),indent=2))
