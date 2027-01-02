"""Facts available after a sealed daily interval. No future or missing minutes for counterfactuals."""
from fractions import Fraction as Q
import json
import sys

from access import CADENCE, HERE, history
from check_cash import PRIVATE, RATE, SLIP, check
from coverage_grid import DAY, GRID, registered, segments
from daily import day_rows
from guard import digest, guarded, iso, load, require
from quality import check_site


def percent(change,base):
    return float(round(100*change/base,7))


def original_protection(rows,t,p):
    # Keep exactly the protection that existed at the signed exit. No replacement strategy.
    amount=Q(p["qty"])
    side=1 if amount>0 else -1
    stop=Q(p["stop"])
    take=Q(p["take"]) if p.get("take") else None
    for r in rows:
        if r.t<t:
            continue
        low,high=map(Q,(r.low,r.high) if side>0 else (r.high,r.low))
        op=Q(r.open)
        if (op-stop)*side<=0:
            price,why=op,"gap_stop"
        elif take and (op-take)*side>=0:
            price,why=take,"gap_take"
        elif r.t>=p["exit"]:
            price,why=op,"time"
        elif (low-stop)*side<=0:
            if take and (high-take)*side>=0:
                return dict(status="ambiguous")
            price,why=stop,"stop"
        elif take and (high-take)*side>=0:
            price,why=take,"take"
        else:
            continue
        return dict(status="resolved",price=price*(1-side*SLIP),reason=why,knownAt=r.t+60)
    return dict(status="unresolved")


def analyze(path,records):
    checked=check(path,records)
    a,b=path["start"],path["end"]
    rows=history(a,b)
    base=Q(path["initialState"]["equity"])
    marks={t:Q(v) for t,v,_ in path["marks"]}
    marks[a]=base
    tape=[]
    for slot in range(a//CADENCE*CADENCE,b,CADENCE):
        left,right=max(a,slot),min(b,slot+CADENCE)
        bars=rows[(left-a)//60:(right-a)//60]
        tape.append([left,right,*[float(v) for v in (bars[0].open,max(r.high for r in bars),
            min(r.low for r in bars),bars[-1].close,sum(r.volume for r in bars),sum(r.delta for r in bars))],
            percent(marks[right]-marks[left],base)])
    outcomes=[]
    pending=(path["initialState"]["pending"] or {}).copy() or None
    position=(path["initialState"]["position"] or {}).copy() or None
    qty=Q(position["qty"]) if position else 0
    # Report pre-existing inventory at the opening mark. An overnight trade's full
    # history is distinct from its contribution since today's open.
    net=-qty*Q(position["entry"]) if position else Q(0)
    if position:
        net=Q(path["initialState"]["cash"])-base+net
    active_from=position["opened"] if position else None
    fees=Q(0)
    for event in path["events"]:
        k=event["type"]
        t=event["at"]
        if k=="submitted":
            pending=event["plan"].copy()
        if k=="entered":
            position=pending
            qty=Q(position["qty"])
            net=-qty*Q(event["entry"])-Q(event["fee"])
            active_from=t
            fees=Q(event["fee"])
        if k in ("expired","cancelled","not_filled"):
            outcomes.append(dict(at=t,kind=k,reason=event.get("reason",k)))
        if k=="protected":
            position["stop"]=event["stop"]
        if k in ("added","reduced"):
            change=Q(event["quantity"])*(1 if (qty>0)==(k=="added") else -1)
            qty+=change
            position["qty"]=qty
            if k=="added":
                position["stop"]=next(r["decision"]["stop"] for r in records if r["receipt"]==event["signedBy"])
            fees+=Q(event["fee"])
            net-=change*Q(event["price"])+Q(event["fee"])
        if k=="exited":
            fees+=Q(event["fee"])
            net+=qty*Q(event["price"])-Q(event["fee"])
            trade=dict(kind="closed",side="long" if qty>0 else "short",entered=active_from,at=t,
                       carried=active_from<a,exit=event["reason"],netPct=percent(net,base),feePct=percent(fees,base))
            if event["reason"]=="exit":
                alt=original_protection(rows,t,position)
                if alt["status"]=="resolved":
                    price=alt.pop("price")
                    benefit=qty*(Q(event["price"])-price)-Q(event["fee"])+abs(qty)*price*RATE
                    alt["actualMinusOriginalPct"]=percent(benefit,base)
                    if any(t<z<=alt["knownAt"] for z in range((a//28800+1)*28800,b+1,28800)):
                        alt["unknownFunding"]=True
                trade["originalProtection"]=alt
            outcomes.append(trade)
            net=fees=qty=Q(0)
            position=None
    if qty:
        outcomes.append(dict(kind="open",entered=active_from,side="long" if qty>0 else "short",at=b,
                             carried=active_from<a,unsettled=True,netPct=percent(net+qty*Q(rows[-1].close),base),
                             feePct=percent(fees,base)))
    require(abs(sum(x.get("netPct",0) for x in outcomes)-checked["netPct"])<=1e-6*max(1,len(outcomes)),
            "TRADE_SUM_MISMATCH")
    return dict(start=a,end=b,summary=checked,tape=tape,outcomes=outcomes,
                unresolved=dict(held=bool(path["finalState"]["position"]),pending=bool(path["finalState"]["pending"]),
                                alert=bool(path["finalState"]["monitor"]),deferred=path["finalState"]["deferred"]))


def settle(day,round_number):
    require(type(day) is int and day%DAY==0 and round_number in (1,2),"BAD_DAY")
    name="daily-1-"+iso(day)[:10]+"-r"+str(round_number)
    original=load(PRIVATE/name/"sealed.json")
    require(original["day"]==day and original["round"]==round_number and
            original["run"]==load(HERE/"daily-1.json")["run"],"BAD_DAY_PROOF")
    report=[]
    with registered(),guarded(load(GRID)["policy"]):
        check_site()
        source=day_rows(day)
        count=0
        for a,b in segments(day):
            saved=load(PRIVATE/name/(str(a)+".json"))
            path=saved["path"]
            require(path["start"]==a and path["end"]==b and saved["begin"]==count,"WRONG_INTERVAL")
            records=[load(PRIVATE/(name+"-d"+str(i))/"decision.json")["result"]
                     for i in range(count,count+path["count"])]
            report.append(analyze(path,records))
            count+=len(records)
        require(count==original["count"] and len(source)==original["minutes"] and day_rows(day)==source,
                "DAY_CLOSURE_DRIFT")
    return report


if __name__=="__main__":
    print(json.dumps(settle(int(sys.argv[1]),int(sys.argv[2])),allow_nan=False,separators=(",",":")))
