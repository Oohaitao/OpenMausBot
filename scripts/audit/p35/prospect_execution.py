"""A-grade read-only study and independent check of admission, marks and exits."""
from decimal import Decimal as D, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
import json
import subprocess

from advance import build, basis, checked_tape
from investment.scenario import (BP, PERIOD, FEE, FRACTION, GROUPS, LOT, TICK, Sample, Market, Directive,
                                 Plan, TradeStudy, timestamp, bucket)
from prospect_read import market_quotes, candles, view
from reserve import load, root, verify
from scenario_review import SCOPE, audited, native, close_event


def owner():
    # Only the authenticated read-only Quant comparison uses this value.
    source = """import {fixedRoute} from './scripts/audit/p35/fixed-route.ts';
    process.stdout.write(JSON.stringify(fixedRoute().book.m.owner));"""
    key=json.loads(subprocess.check_output(["node","--input-type=module","-e",source],
                                          cwd=root.parents[2],timeout=20))
    verify(key,"read-only comparison unavailable")
    return key


def ticket_for(f,j,p):
    """Reconstruct the actual signed terms, using decimal price math."""
    mode=p["mode"]
    sign={"long":1,"short":-1}[p["side"]]
    verify(mode in ("range","calibrated","now","above","below","confirmAbove","confirmBelow"),"unknown mode")
    price,limit=p["trigger"],p["limit"]
    if mode in ("range","calibrated"):
        verify(limit==price==0,"conflicting terms")
        r=f["three"][-5:]
        price=max(row[3] for row in r) if sign>0 else min(row[4] for row in r)
        lag=load(root/"prospect-lag.json")["cells"][j*2+int(sign<0)]
        verify(lag["step"]==j and lag["side"]==p["side"],"wrong source")
        tol=4 if mode=="range" else lag["tolerance"]
        limit=float((D(str(price))*(BP+sign*tol)/BP).quantize(TICK,rounding=ROUND_HALF_UP))
        direction="above" if sign>0 else "below"
    else:
        direction=mode.replace("confirm","").lower()
    source="none" if mode=="now" else ("ask" if sign>0 else "bid") if mode in ("above","below") else "close"
    return dict(side=p["side"],lots=p["lots"],price=price,limit=limit,stop=p["stop"],take=p["take"],
                direction=direction,life=3 if mode=="now" else 42,source=source)


def directive(f,t,label):
    now,exit_at=f["activate"],f["exit"]
    verify(t["life"]==(3 if t["direction"]=="now" else 42) and f["expiry"]==now+2520<exit_at,"outside plan")
    q=f["quote"]
    if t["source"]!="close":
        return build(t,now,exit_at,(q["ask"]+q["bid"])/2,label)
    sign={"long":1,"short":-1}[t["side"]]
    direction={"above":1,"below":-1}[t["direction"]]
    p=D(str(t["price"]))
    verify((p-D(str(f["three"][-1][5])))*direction>=0 and p>0 and p%TICK==0 and
           min(t["stop"],t["take"])<p<max(t["stop"],t["take"]),"invalid close gate")
    # Reuse identical lot, exposure and protective-budget checks before attaching the closed-bar rule.
    checked=build({**t,"source":"none","direction":"now","life":3,"price":0},now,exit_at,0,label).plan
    factors=[dict(metric="volume_ratio",window=20,operator="gt",threshold=1),
             dict(metric="taker_buy_ratio",window=1,operator="gt" if sign>0 else "lt",threshold=.55 if sign>0 else .45)]
    plan=Plan.model_validate({**checked.model_dump(),"until":f["expiry"],
        "trigger":dict(source="close",period=180,direction=t["direction"],price=p,factors=factors),
        "invalidate_above":max(checked.stop,checked.take),"invalidate_below":min(checked.stop,checked.take)})
    return Directive(plan=plan,exit_at=exit_at)


def study(db,s,f,t,label):
    verify(f["cut"] in s["cuts"] and f["activate"]==f["cut"]+120 and f["exit"]==s["exit"]==s["end"]-540,
           "wrong time grid")
    plan=directive(f,t,label) if t else None
    start,end=s["start"]+59*60,s["end"]
    quotes=market_quotes(db,start,end,end)
    verify([q.observed_ms//60000*60 for q in quotes]==list(range(start,end,60)),
           "incomplete execution quote evidence")
    events=[*quotes]
    if plan:
        events.append(plan)
        if t["source"]=="close":
            bars=candles(*view(db,s["start"],f["expiry"]-180,end),180,end)
            for i,b in enumerate(bars):
                if b["close_at"]<=f["activate"]:
                    continue
                obj=close_event(bars[i-20:i+1])
                verify(b["close_at"]<=obj["at"]<b["close_at"]+180,"late close, cannot resolve")
                events.append(Market(kind="market",event=str(b["close_at"]),**obj))
    return TradeStudy(scope=SCOPE,start=start,end=end,events=sorted(events,key=timestamp))


def close_match(p,x):
    rows=x.bars
    b=rows[-1]
    visible=max(b["flow_available_at"],max(r["available_at"] for r in rows))
    verify(x.visible==x.at==visible and len(rows)==21 and x.observed==b["close_at"] and
           x.observed%180==0 and D(str(b["c"]))==x.price and x.source==p.trigger.source=="close" and
           all(r["source"]=="binance" and r["sources"]==["binance"] and
               r["t"]+180==r["close_at"]==x.observed-180*(20-i)<=r["available_at"]<=x.at
               for i,r in enumerate(rows)) and x.observed<=b["flow_available_at"]<=x.at,"invisible event")
    vol=D(str(b["v"]))*20>sum(D(str(r["v"])) for r in rows[:-1])
    buy,sell=(D(str(b[k])) for k in ("taker_buy_volume","taker_sell_volume"))
    flow=buy*100>(buy+sell)*55 if p.target>0 else buy*100<(buy+sell)*45
    crossed=(x.price-p.trigger.price)*(1 if p.trigger.direction=="above" else -1)>0
    return vol and flow and crossed


def book_terms(samples,scenario):
    q=samples[-1]
    group=bucket(samples)
    regular,stress,base_ms,tail_ms=GROUPS[group]
    bp,delay={"base":(regular,base_ms),"conservative":(stress,tail_ms),"optimistic":(0,0)}[scenario]
    shift=q.mid*D(bp)/BP
    buy=(q.ask+shift).quantize(TICK,rounding=ROUND_CEILING)
    sell=(q.bid-shift).quantize(TICK,rounding=ROUND_FLOOR)
    return group,buy,sell,delay


def validate(tape,r):
    """Check the first acceptable observation even when the production calculation found no fill."""
    orders,actual=r["orders"],r["fills"]
    verify(not r["duplicates"] and len(orders)==len(actual)==len({o["key"] for o in orders}),"duplicate or invented")
    verify(tape.start*1000//PERIOD==tape.end*1000//PERIOD and not r["settlements"] and D(r["funding"])==0,
           "unexpected funding slot")
    active=hit=closing=None
    qty=net=D(0)
    samples=[]
    marks=[]
    count=0
    close_times=[]
    for x in tape.events:
        at=(timestamp(x)+999)//1000
        if isinstance(x,Directive):
            p=x.plan
            active=x
            sign=1 if p.target>0 else -1
            verify(p.approved==p.start and p.grant==1 and p.target and p.stop and p.take and not qty,
                   "unapproved")
            if p.trigger is None:
                hit=p.start
            continue
        if active and (at>=p.until or hit is not None and at>=hit+p.ttl):
            active=None
        if isinstance(x,Market):
            close_times.append(x.observed)
            crossed=close_match(p,x)
            if active:
                if not p.invalidate_below<x.price<p.invalidate_above:
                    active=None
                elif not hit and crossed:
                    hit=at
            continue
        verify(isinstance(x,Sample),"unexpected event")
        samples.append(x)
        marks.append([at,BP+net+qty*x.mid])
        if not qty and not active:
            continue
        group,buy,sell,delay=book_terms(samples,r["scenario"])
        if qty:
            ref=x.bid if qty>0 else x.ask
            closing=closing or ("stop" if (ref-p.stop)*sign<=0 else "take" if (ref-p.take)*sign>=0 else
                                "time" if x.observed_ms>=exit_at*1000 else None)
            if not closing:
                continue
            requested=-qty
            px=buy if requested>0 else sell
        else:
            if p.trigger and p.trigger.source!="close" and x.observed_ms//1000>p.start:
                price=getattr(x,p.trigger.source)
                if not p.invalidate_below<price<p.invalidate_above:
                    active=None
                    continue
                if not hit and (price-p.trigger.price)*(1 if p.trigger.direction=="above" else -1)>0:
                    hit=at
            if not hit or x.observed_ms<hit*1000+delay:
                continue
            requested=p.target
            px=buy if sign>0 else sell
            raw_exit,raw_open=(x.bid,x.ask) if sign>0 else (x.ask,x.bid)
            risk=abs(requested)*(abs(p.limit-p.stop)+p.limit*(D(".001")+D(GROUPS[group][1])/BP))
            if (max(px,x.ask)*abs(requested)>2000 or risk>25 or (raw_exit-p.stop)*sign<=0 or
                    (p.take-raw_open)*sign<=0 or (px-p.limit)*sign>0 or (px-p.stop)*sign<=0 or (p.take-px)*sign<=0):
                continue
        size=((x.ask_depth if requested>0 else x.bid_depth)*FRACTION[r["scenario"]]).quantize(LOT,rounding=ROUND_FLOOR)
        if size<LOT:
            verify("depth_below_lot" in r["unresolved"],"depth missing")
            continue
        verify(count<len(orders),"omitted valid execution")
        o,a=orders[count],actual[count]
        count+=1
        amount=min(size,abs(requested))*(1 if requested>0 else -1)
        fee=abs(amount)*px*FEE
        verify(o["observed"]==x.observed_ms and o["visible"]==x.visible_ms and o["group"]==group and
               o["lag_ms"]==delay and D(o["amount"])==requested and D(o["limit"])==(px if qty else p.limit) and
               o["reduce"]==bool(qty) and o["at"]==a["at"]==at and D(a["amount"])==amount and
               D(a["price"])==px and D(a["fee"])==fee and a["partial"]==(abs(amount)<abs(requested)),
               "price, capacity or timing mismatch")
        if qty:
            verify(a["effect"]==closing and amount*qty<0,"wrong liquidation")
        else:
            verify(hit==o["triggered"]<=at<min(hit+p.ttl,p.until) and at<active.exit_at,"wrong trigger")
            exit_at=active.exit_at
            active=None
        qty+=amount
        net-=amount*px+fee
        verify(D(a["position"])==qty==D(a["protected"]) and (not qty or D(a["stop"])==p.stop),"unprotected")
        marks.append([at,BP+net+qty*x.mid])
    if close_times:
        verify(close_times==list(range(p.start+180,p.until,180)),"skipped close")
        triggers=[x["triggered"] for x in r["transitions"] if x["reason"]=="triggered"]
        verify(triggers==([hit] if hit else []),"unverified close")
    verify(count==len(orders) and marks==[[t,D(v)] for t,v in r["equity"]] and
           (r["pnl"] is None or (qty==0 and D(r["pnl"])==net)),"audit failed")


def checked(tape,who=None):
    code=checked_tape(tape)
    result=audited(tape,who)
    verify(result["inputs"]==code==basis(tape) and set(result["scenarios"])==set(FRACTION),"changed inputs")
    for v in result["scenarios"].values():
        validate(tape,v)
    return result["scenarios"]
