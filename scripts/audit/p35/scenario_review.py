"""Compare Python Quant event records with both installed Nautilus matching modes.
Development only. The prescribed tickets are coverage branches, never retroactive lead actions.
"""
from decimal import Decimal as D
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from dotenv import dotenv_values

from conditional_review import (MARKET, history, ideas, alternative, bars_at, close_event, deployed)
from feed import get_clickhouse_client, bounds, book, minute_rows, query
from verify import root, load, digest, verify
from investment.scenario import (Sample, Directive, Funding, TradeStudy, Replay, compare,
                                 Scope, Market, Plan, timestamp, plain, GROUPS, FEE)
from services.evidence_hash import digest as signature
from investment.replay_risk import local_policy

SCOPE=Scope(account="normalized",environment="replay",**MARKET)


def audit_policy():
    for key, value in dotenv_values("/etc/openmausbot/quant.env").items():
        if value and key in ("DATABASE_URL", "INVESTMENT_STATE_DIR"):
            os.environ.setdefault(key, value)
    return local_policy()


def settlement():
    path=root/"development-public.json"
    verify(digest(path)=="d5ed1a11fc15768a8a97aa1e255719f5701f0157fcbcc5df5eb53f5648f4c77a","public sample")
    row=load(path)["funding"]["rows"][0]
    verify(row["symbol"]=="BTCUSDT" and row["rateType"]=="Regular","contract")
    return Funding(at_ms=row["fundingTime"],mark=row["markPrice"],rate=row["fundingRate"],grade="B")


def official():
    """Independent historical cost anchors. Never export a key, account amount, size or order price."""
    with sqlite3.connect((Path.home()/".local/state/openmausbot/investment.sqlite").as_uri()+"?mode=ro",uri=True) as c:
        c.execute("pragma query_only=on")
        items=[json.loads(row[0]) for row in c.execute("""SELECT detail FROM orders
            WHERE json_extract(detail,'$.filledAt') BETWEEN 1798416000000 AND 1798502399999
            ORDER BY json_extract(detail,'$.filledAt')""")]
    verify(len(items)==3 and [x["state"] for x in items]==["REPLACED","CLOSED","STOPPED"],"history changed")
    count=0
    for a,b in [(items[0],items[1]),(items[2],items[2]["stopFill"])]:
        qty=D(a["quantity"])
        change=(D(b["average"])-D(a["average"]))*qty*(1 if a["side"]=="BUY" else -1)
        verify(not a["reduce"] and D(a["realized"])==0 and D(b["quantity"])==qty and
               abs(change-D(b["realized"]))<D(".00000001"),"realized mismatch")
        for leg in [a,b]:
            verify(list(leg["fees"])==["USDT"] and
                   abs(qty*D(leg["average"])*FEE-D(leg["fees"]["USDT"]))<=D(".00000001"),"fee mismatch")
            count+=1
    return dict(exitPairs=2,feeMatches=count,observedTakerBps=5,includingProtection=True,
                coverage="Historical amount and commission only. No rate schedule or conditional execution inferred.")


def quotes(db,start,end):
    values=book(db,start,end,end)
    seen=query(db,f"""SELECT toUnixTimestamp(ts),toUnixTimestamp64Milli(last_observed_at)
        FROM market_orderbook_1m FINAL WHERE source='binance' AND symbol='BTC'
        AND ts>=fromUnixTimestamp({start}) AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
    data=[]
    for minute,t in seen:
        if minute not in values:
            continue
        bid,ask,bd,ad,lag,n,u=values[minute]
        if n!=1:
            continue
        verify(minute*1000<=t<(minute+60)*1000 and u>=t+lag,"unbound quote")
        data.append(Sample(observed_ms=t,visible_ms=u,bid=bid,ask=ask,
                           bid_depth=round(bd,8),ask_depth=round(ad,8)))
    return data


def tape_for(db,window,directives,events=()):
    _,s,_=bounds(window,0)
    end=bounds(window,3)[-1]
    start=s-16*60
    xs=quotes(db,start,end)
    items=[*directives,*xs,*events]
    if window=="W06":
        items.append(settlement())
    return TradeStudy(scope=SCOPE,start=start,end=end,events=sorted(items,key=timestamp))


def branch(db,h,label):
    w=label[:3]
    s=bounds(w,0)[1]
    def make(num,second,target,limit,stop,take,action="open",trigger=None,exit_min=43,ttl=140):
        start=s+second
        p=Plan(idea=label,version=num,start=start,approved=start,until=s+42*60,ttl=ttl,grant=1,
               trigger=trigger,target=target,intent=action,stop=stop,limit=limit,take=take)
        return Directive(plan=p,exit_at=s+exit_min*60)
    if label in ("W06-management","W06-tighten"):
        # Preserve the initial instruction that tried to loosen the standing stop.
        limit,stop=("48800","48700") if label=="W06-management" else ("48900","48880")
        return tape_for(db,w,[make(1,60,".016","49150","48800","49600"),
            make(2,5*60,".036","49150","48850","49600","increase"),
            make(3,11*60,".01",limit,stop,"49600","reduce")])
    if label=="W06-partial":
        return tape_for(db,w,[make(1,11*60,"-.036","48800","49250","48300")])
    if label=="W03-target":
        return tape_for(db,w,[make(1,60,"-.025","49200","49786","49060",
            trigger=dict(source="bid",direction="below",price="49562.2"))])
    if label=="W11-stop-gap":
        return tape_for(db,w,[make(1,60,"-.019","48600","49200","48000")])
    if label=="W10-close-trigger":
        gate=dict(source="close",direction="above",price=h["price"],factors=h["factors"])
        event=Market(kind="market",event="frozen-close",**close_event(bars_at(db,w,2)["bars"]))
        return tape_for(db,w,[make(1,60,".032","48690","48300","49000",trigger=gate)],[event])
    if label=="W07-limit":
        row=ideas()[w][0]
        p=alternative(row["result"][0],row["at"],True)
        event=Market(kind="market",event="close",**close_event(bars_at(db,w,1)["bars"]))
        d=Directive(plan=Plan.model_validate({**p.model_dump(),"target":"-.03"}),exit_at=s+44*60)
        return tape_for(db,w,[d],[event])
    raise ValueError("unrecognized development case")


def native(cases):
    """Supply only Quant-authorized study IOCs at their actual quote times to the local in-memory engine."""
    policy=audit_policy()
    payload=[]
    for tape,result in cases:
        if result["orders"]:
            verify(result.get("risk_version")==policy.version,"account risk changed")
            payload.append(dict(events=result["orders"],equity=plain(tape.equity),leverage=policy.limits.max_leverage))
    if not payload:
        return dict(orders=0,matched=0)
    data=subprocess.check_output(["docker","exec","-i","nautilus-sim","python","-B",
            "-c",(root/"nautilus_check.py").read_text()],input=json.dumps(payload).encode(),timeout=120)
    policy.check_current()
    info=json.loads(data)
    rows=iter(info.pop("results"))
    verify(info["streamingEqualsBatch"] and D(info["taker"])==FEE,"runtime drift")
    total=cancelled=0
    for tape,result in cases:
        if not result["orders"]:
            verify(not result["fills"],"fill without order")
            continue
        actual=next(rows)
        expected=result["fills"]
        verify(actual["cancelled"]==[f["at"] for f in expected if f["partial"]],"IOC residual")
        cancelled+=len(actual["cancelled"])
        verify(bool(actual["openCount"])==bool(D(result["exposure"])),"position")
        for a,b in zip(actual["fills"],expected,strict=True):
            verify(a[0]==b["at"] and list(map(D,a[1:]))==[D(b[k]) for k in ("amount","price","fee")],"Nautilus fill")
            total+=1
        if result["pnl"] is not None:
            verify(abs(D(actual["realizedAfterFees"])-D(result["funding"])-D(result["pnl"]))<=D(".00000002"),
                   "Nautilus net")
    verify(next(rows,None) is None,"extra matches")
    return dict(**info,orders=total,matched=total,residualsCancelled=cancelled,activeStreams=len(payload))


def independent(tape,result,limits):
    """Reprice from the sequence of signed fills, raw mids and exact funding slots."""
    flows=result["fills"]
    quotes_by_time={x.visible_ms:x for x in tape.events if isinstance(x,Sample)}
    orders=result["orders"]
    verify(len(orders)==len({o["key"] for o in orders}),"double entry")
    position=cash=costs=spread=impact=fees=funding=D(0)
    charges = {}
    for tick in tape.events:
        if isinstance(tick, Funding):
            held = sum((D(f["amount"]) for f in flows if f["at"]*1000<tick.at_ms), D(0))
            charges[tick.at_ms] = held*tick.rate*tick.mark
    funding = sum(charges.values(), D(0))
    for o,f in zip(orders,flows,strict=True):
        q=quotes_by_time[o["visible"]]
        px,amount=D(f["price"]),D(f["amount"])
        sig=1 if amount>0 else -1
        verify(q.observed_ms==o["observed"] and ((px-D(o["limit"]))*sig<=0) and o["at"]==f["at"] and
               (o["triggered"]*1000<=o["observed"] or f["effect"] in ("stop","take","time")),"temporal or limit error")
        verify((not o["reduce"] or position*amount<0 and abs(amount)<=abs(position)) and
               abs(amount)<=abs(D(o["amount"])),"unauthorized fill")
        before=position
        position+=amount
        verify(position==D(f["position"])==D(f["protected"]),"size or protection mismatch")
        if not o["reduce"]:
            raw_exit=q.bid if amount>0 else q.ask
            prior_funding=sum((charge for at,charge in charges.items() if at<=q.visible_ms),D(0))
            equity=tape.equity+cash+before*q.mid-fees-prior_funding
            margin_unit=q.mid*(1+D(str(limits.entry_deviation)))/limits.max_leverage
            incremental=D(str(limits.margin_per_entry))*(1+D(str(limits.position_portion_tolerance)))
            verify((raw_exit-D(f["stop"]))*position>0 and
                   abs(amount)*margin_unit<=equity*incremental and
                   abs(position)*margin_unit<=equity*D(str(limits.margin_total)),"raw price admission")
        spread+=abs(amount)*(q.ask-q.bid)/2
        impact+=amount*(px-(q.ask if amount>0 else q.bid))
        fees+=abs(px*amount)*D("0.0005")
        costs+=amount*(px-q.mid)
        cash-=px*amount
    verify(costs==spread+impact and list(map(D,[result[k] for k in ("exposure","fees","spread","slippage","funding")]))
           ==[position,fees,spread,impact,funding],"cost mismatch")
    if result["pnl"] is not None:
        verify(position==0 and cash-fees-funding==D(result["pnl"]),"equity mismatch")
    peak=tape.equity
    loss=D(0)
    for _,val in result["equity"]:
        peak=max(peak,D(val))
        loss=max(loss,(peak-D(val))*10000/peak)
    verify(loss==D(result["drawdown_bps"]),"drawdown")


def audited(tape,owner=None):
    policy=audit_policy()
    if owner is not None:
        verify(owner==policy.owner,"wrong replay owner")
    tape=tape.model_copy(update={"scope":tape.scope.model_copy(update={"account":policy.pool})})
    output=compare(tape,policy=policy)
    if owner:
        remote=deployed(owner,"scenario-review",tape.model_dump_json().encode())
        verify(remote==output,"API disagreement")
    for name,result in output["scenarios"].items():
        streamed=Replay(tape,name,policy=policy)
        for item in tape.events:
            streamed.push(item)
        verify(streamed.finish()==result,"stream drift")
        independent(tape,result,policy.limits)
    return output


def uncertainties(db,window,out):
    """Post-outcome only. Completed highs/lows can flag an unknown path but never create executions."""
    _,s,_=bounds(window,0)
    end=bounds(window,3)[-1]
    bars=minute_rows(db,"klines",s,s+45*60,end)
    gaps=[i for i in range(46) if i not in {int((x.observed_ms/1000-s)//60)
          for x in out["tape"].events if isinstance(x,Sample)}]
    if window=="W03":
        verify(bars[14][0]==1798136040000 and bars[14][6]==49196.9,"wrong minute")
    risks={}
    for name,row in out["result"]["scenarios"].items():
        flags=[]
        for k in bars:
            t=k[0]//1000
            held=[x for x in row["fills"] if x["at"]<=t]
            if not held or not D(held[-1]["position"]):
                continue
            latest=held[-1]
            p=[x.plan for x in out["tape"].events if isinstance(x,Directive) and x.plan.start<=latest["at"]][-1]
            hi,lo=D(str(k[4])),D(str(k[5]))
            stop=lo<=D(latest["stop"]) if D(latest["position"])>0 else hi>=D(latest["stop"])
            take=p.take and (hi>=p.take if D(latest["position"])>0 else lo<=p.take)
            if stop or take:
                flags.append([t,"both" if stop and take else "stop" if stop else "take"])
        risks[name]=flags
    return dict(missingQuoteMinutes=gaps,completedMinuteCrossingsWhileHeld=risks,
                note="No within-minute ordering, queue or executable depth proof. Crossings are not fills.")


def summarize(result):
    keys=("net_bps","drawdown_bps","spread","slippage","fees","funding","gross","pnl","unresolved","exposure")
    return {**{k:result[k] for k in keys}, "signature":signature(result),
            "orderStages":[[x["at"],x["reason"]] for x in result["transitions"]],
            "samples":[[o["observed"],o["group"],o["lag_ms"]] for o in result["orders"]],
            "estimatedFills":result["fills"]}


def main(remote=False):
    db=get_clickhouse_client()
    h=history()
    owner=h.pop("owner") if remote else None
    anchor=official()
    calibration=load(root/"friction.json")
    for key, row in GROUPS.items():
        item=calibration["groups"][key]
        verify([D(str(item[k])) for k in ("midMoveBpsP50","midMoveBpsP95","receiptDelayMsP50","receiptDelayMsP95")]
               ==list(map(D,row)),"calibration")
    result={}
    cross=[]
    for name in ("W03-target","W06-management","W06-tighten","W06-partial","W07-limit","W10-close-trigger","W11-stop-gap"):
        tape=branch(db,h,name)
        data=audited(tape,owner)
        for row in data["scenarios"].values():
            effects=[f["effect"] for f in row["fills"]]
            reasons=[s["reason"] for s in row["transitions"]]
            verify(row["pnl"] is not None and not row["unresolved"],"incomplete study")
            if name=="W06-management":
                verify(effects==["open","increase","time"] and "stop_widening" in reasons,"loosened")
            if name=="W06-tighten":
                verify(effects==["open","increase","reduce","time"] and D(row["funding"])>0,"trim")
            if name=="W06-partial":
                verify(row["fills"][0]["partial"] and D(row["funding"])<0,"partial or short funding")
            if name=="W07-limit":
                verify(not effects and "execution_expired" in reasons,"limit")
            if name=="W10-close-trigger":
                verify("triggered" in reasons and effects==["open","time"],"no trigger")
            if name=="W11-stop-gap":
                verify(effects==["open","stop"] and D(row["fills"][-1]["price"])>49200,"gap")
            if name=="W03-target":
                verify(effects==["open","take"],"missed target")
        paths=uncertainties(db,name[:3],dict(tape=tape,result=data))
        result[name]=dict(inputs=data["inputs"],events=len(tape.events),paths=paths,
                          scenarios={k:summarize(v) for k,v in data["scenarios"].items()})
        cross.extend((tape,row) for row in data["scenarios"].values())
    return dict(official=anchor,nautilus=native(cross),development=result,
                basis="Estimates, not live executions. Real point-in-time BTCUSDT samples with test instructions. L5 capacity and price impact are hypotheses. B settlement enters the evaluator only. A and later public W03 minute differ; A retained.")


if __name__=="__main__":
    verify(sys.argv[1:] in ([],["--deployed"]),"flags")
    print(json.dumps(main(bool(sys.argv[1:])),indent=2))
