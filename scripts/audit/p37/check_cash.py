"""Separate cash-flow check. No Session, plan executor, inference or memory write.
Use signed inventory plus cash debits instead of the engine's average entry basis.
"""
from collections import defaultdict
from fractions import Fraction as Q
from pathlib import Path

from access import CADENCE, HERE, history
from coverage_grid import GRID, registered
from guard import digest, guarded, load, require, seal
from quality import check_site

PRIVATE=HERE.parents[2]/".git"/"p37"
RATE=Q(5,10000)
SLIP=Q(4,10000)


def close_enough(value,expected):
    # Decimal average basis after a resize may be recurring at 28 significant digits.
    return abs(value-expected)<Q(1,10**18)


def check(interval,records):
    begin,end=interval["start"],interval["end"]
    rows=history(begin,end)
    before,after=interval["initialState"],interval["finalState"]
    require(len(records)==interval["count"] and len(interval["marks"])==len(rows) and
            [e for r in records for e in r["events"]]==interval["events"],"UNLINKED_EVENTS")
    regular=[]
    source={row.t:row for row in rows}
    for r in records:
        if r["trigger"]["patrol"]:
            regular.append(r["trigger"]["at"])
        for m in r.get("monitored",[]):
            wake=r["decision"]["next"]
            t=m["at"]
            require(r["decision"]["action"]=="wait" and not r["events"] and
                    r["trigger"]["at"]<t<r["until"] and digest(wake)==m["watch"] and
                    source[t-60].proof==m["close"],"INVALID_MONITOR")
            for u in range(max(r["trigger"]["at"],t-CADENCE),t,60):
                for rule in wake["any"]:
                    v=Q(getattr(source[u],rule["field"]))
                    threshold=Q(rule["value"])
                    require(v<threshold if rule["op"]=="gte" else v>threshold,"MISSED_CONDITION")
            regular.append(t)
    require([[t//CADENCE*CADENCE,t] for t in regular]==interval["patrols"] and
            [t//CADENCE for t in regular]==list(range(begin//CADENCE,(end-60)//CADENCE+1)),
            "PATROL_COUNT")
    require(records and records[-1]["until"]==end and records[-1]["after"]==interval["final"] and
            all(x["until"]==y["trigger"]["at"] and x["after"]==y["before"] for x,y in zip(records,records[1:])),
            "CHAIN_GAP")
    signed={r["receipt"]:r["decision"] for r in records if r["decision"].get("signed") is True}
    events=defaultdict(list)
    for e in interval["events"]:
        at=e["at"]
        require(begin<=at<=end,"EVENT_CUTOFF")
        # A stop or take inside the bar is knowable only at close.
        if e.get("reason") in ("stop","take") or e["type"] in ("expired","triggered"):
            at-=60
        require(begin<=at<end,"EXECUTION_OUTSIDE_BAR")
        events[at].append(e)
    held=before["position"] or {}
    order=before["pending"] or {}
    qty=Q(held.get("qty",0))
    stop=Q(held.get("stop",0))
    take=Q(held["take"]) if held.get("take") else None
    timed=held.get("exit")
    wallet=Q(before["cash"])-qty*Q(held.get("entry",0))
    fees=slip=Q(0)
    peak=Q(before["equity"])
    dd=Q(0)
    fills=ambiguous=0
    funding=[]
    for bar,mark in zip(rows,interval["marks"],strict=True):
        t=bar.t
        require(mark[0]==t+60,"MARK_GAP")
        op=Q(bar.open)
        for e in events[t]:
            kind=e["type"]
            if kind=="submitted":
                order=e["plan"]
                require(not qty and signed[e["signedBy"]]["action"] in ("submit","replace"),"UNSIGNED_ENTRY")
            elif kind in ("cancelled","expired","replaced","not_filled"):
                if not qty:
                    order={}
            elif kind=="protected":
                require(qty*(Q(e["stop"])-stop)>0 and signed[e["by"]]["stop"]==e["stop"],"WIDENED")
                stop=Q(e["stop"])
            elif kind=="triggered":
                require(order and not qty,"MISSING_PENDING")
            elif kind in ("entered","added","reduced","exited"):
                raw=op
                if kind=="entered":
                    require(order and not qty and t<order["expires"] and order["receipt"]==e["signedBy"],
                            "INVALID_ENTRY")
                    change=Q(order["qty"])
                    stop=Q(order["stop"])
                    take=Q(order["take"]) if order.get("take") else None
                    timed=order["exit"]
                    require((Q(e["entry"])-Q(order["worst"]))*change<=0,"WORST_PRICE")
                    order={}
                elif kind in ("added","reduced"):
                    act=signed[e["signedBy"]]
                    require(qty and act["action"]==("add" if kind=="added" else "reduce") and
                            Q(act["quantity"])==Q(e["quantity"]),"RESIZE")
                    change=Q(e["quantity"])*(1 if (qty>0)==(kind=="added") else -1)
                    require((qty+change)*qty>0,"REVERSE")
                    if kind=="added":
                        require((Q(e["price"])-Q(act["worst"]))*change<=0 and (Q(act["stop"])-stop)*qty>=0,
                                "INCREASE_RISK")
                        stop=Q(act["stop"])
                else:
                    require(qty,"EXIT_WHILE_FLAT")
                    change=-qty
                    low,high=map(Q,(bar.low,bar.high) if qty>0 else (bar.high,bar.low))
                    both=False
                    if (op-stop)*qty<=0:
                        reason="gap_stop"
                    elif take and (op-take)*qty>=0:
                        raw,reason=take,"gap_take"
                    elif e.get("by") and signed[e["by"]]["action"]=="exit":
                        reason="exit"
                    elif timed<=t:
                        reason="time"
                    elif (low-stop)*qty<=0:
                        raw,reason=stop,"stop"
                        both=bool(take and (high-take)*qty>=0)
                    else:
                        require(take and (high-take)*qty>=0,"UNTRIGGERED_EXIT")
                        raw,reason=take,"take"
                    require(reason==e["reason"] and e["ambiguous"]==both,"EXIT_PATH")
                    ambiguous+=both
                value=Q(e.get("price",e.get("entry")))
                fee=abs(change)*value*RATE
                require(value==raw*(1+SLIP if change>0 else 1-SLIP) and fee==Q(e["fee"]),"COST_MISMATCH")
                wallet-=change*value+fee
                fees+=fee
                slip+=abs(change)*abs(value-raw)
                qty+=change
                fills+=1
            else:
                raise ValueError("INVALID_EVENT")
        if qty:
            low,high=map(Q,(bar.low,bar.high) if qty>0 else (bar.high,bar.low))
            require((low-stop)*qty>0 and (not take or (high-take)*qty<0) and t<timed,"MISSED_PROTECTION")
            if (t+60)%28800==0:
                funding.append(t+60)
        equity=wallet+qty*Q(bar.close)
        require(close_enough(equity,Q(mark[1])) and bool(qty)==mark[2],"EQUITY_OR_EXPOSURE")
        peak=max(peak,equity)
        dd=max(dd,(peak-equity)/peak)
    pos=after["position"] or {}
    require(qty==Q(pos.get("qty",0)) and (not qty or stop==Q(pos["stop"])) and
            close_enough(wallet+qty*Q(pos.get("entry",0)),Q(after["cash"])) and
            close_enough(equity,Q(after["equity"])) and funding==interval["fundingUnknownAt"],
            "SETTLEMENT_MISMATCH")
    base=Q(before["equity"])
    return dict(minutes=len(rows),patrols=len(regular),fills=fills,ambiguous=ambiguous,
                unpricedFunding=len(funding),netPct=float((equity-base)/base*100),
                feePct=float(fees/base*100),slippagePct=float(slip/base*100),drawdownPct=float(dd*100),
                heldCloses=sum(m[2] for m in interval["marks"]),proof=digest(interval))


def probe():
    file=HERE/"clock-probe.json"
    plan=load(file)
    p=PRIVATE/plan["name"]
    result=[]
    prior=None
    with registered(),guarded(load(GRID)["policy"]):
        check_site()
        offset=0
        for r in plan["ranges"]:
            record=load(p/(str(r["start"])+".json"))
            require((not prior or prior==record["initialState"]) and
                    (record["start"],record["end"])==(r["start"],r["end"]),"CROSS_DAY")
            records=[load(PRIVATE/(plan["name"]+"-d"+str(i))/"decision.json")["result"]
                     for i in range(offset,offset+record["count"])]
            result.append(check(record,records))
            offset+=len(records)
            prior=record["finalState"]
        require(offset==load(p/"complete.json")["count"],"MISSING_DECISIONS")
    seal(HERE/"clock-cash.json",dict(registration=digest(file.read_bytes()),paths=result))
    print(result)


if __name__=="__main__":
    probe()
