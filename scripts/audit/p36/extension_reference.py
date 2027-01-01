"""Versioned oracle for the extension. Keep the originally registered settlement_ref.py immutable.
Use exact rational comparisons for all atoms on one and the same completed minute.
"""
from datetime import datetime
from fractions import Fraction as Q
from guard import ROOT,load,require
from settlement_types import Event,Mark,Result


def utc(s):
    return int(datetime.strptime(s,"%Y-%m-%dT%H:%M:%S%z").timestamp())


def condition(c,bar):
    if "all" not in c:
        return {"gte":Q(getattr(bar,c["field"]))>=Q(c["value"]),
                "lte":Q(getattr(bar,c["field"]))<=Q(c["value"])}[c["op"]]
    require(set(c)=={"all"} and len(c["all"])>1,"ORACLE_CONJUNCTION")
    hits=0
    for test in c["all"]:
        key=test["field"]
        require(key in ("close","low","high","buy","sell","volume","delta"),"ORACLE_FIELD")
        sign=Q(getattr(bar,key))-Q(test["value"])
        hits+=int({"gte":sign>=0,"lte":sign<=0,"gt":sign>0,"lt":sign<0}[test["op"]])
    return hits==len(c["all"])


def calculate(tape,policy,commands,equity,slip,favorable):
    limits=policy.limits
    filters={k:Q(v) for k,v in load(ROOT/"contract.json")["filters"].items()}
    fee=Q(5,10000)
    cash=Q(equity)
    fees=Q(0)
    history,changes=[],[]
    actions={}
    identities={}
    for c in commands:
        if c["receipt"] not in identities:
            actions.setdefault(c["at"],[]).append(c)
            identities[c["receipt"]]=c
        else:
            require(identities[c["receipt"]]==c,"ORACLE_RECEIPT_CONFLICT")
    working=None
    amount,entry,stop,target=0,0,0,0
    trigger_at=None
    version=None

    def risk(plan,p,held=0):
        qty=Q(plan["quantity"])
        direction={"long":1,"short":-1}[plan["side"]]
        if qty<filters["min_qty"] or qty%filters["step_size"]:
            return "INVALID_QUANTITY_STEP"
        if any(Q(plan[k])%filters["tick_size"] for k in ("worst","stop","take") if k!="take" or plan.get("take") is not None):
            return "INVALID_PRICE_TICK"
        if p*qty<filters["min_notional"]:
            return "BELOW_MIN_NOTIONAL"
        margin=p*qty/limits.max_leverage
        equity=cash+(p-entry)*held
        total=margin+p*abs(held)/limits.max_leverage
        if (total>equity or margin>equity*Q(101,100)*Q(str(limits.margin_per_entry))
                or total>equity*Q(101,100)*Q(str(limits.margin_total))):
            return "ACCOUNT_MARGIN_LIMIT"
        if held and total+p*qty*fee>equity:
            return "INSUFFICIENT_MARGIN"
        loss_price=Q(plan["stop"])
        diff=direction*(p-loss_price)
        if diff<=0:
            return "STOP_DIRECTION_INVALID"
        if plan.get("take") is not None and direction*(Q(plan["take"])-p)<=0:
            return "TAKE_PROFIT_DIRECTION_INVALID"
        if diff*limits.max_leverage<p*Q(99,100)*Q(str(limits.stop_min)):
            return "STOP_DISTANCE_TOO_SMALL"
        if plan.get("take") is not None and abs(Q(plan["take"])-p)*limits.max_leverage<p*Q(99,100)*Q(str(limits.take_profit_min)):
            return "TAKE_PROFIT_DISTANCE_TOO_SMALL"
        if (diff+(loss_price+p)*fee)*qty>Q(101,100)*Q(str(limits.stop_risk))*margin:
            return "ACCOUNT_STOP_RISK_LIMIT"
        return ""

    for i,r in enumerate(tape.rows):
        t=r.t
        require(t==tape.start+60*i,"ORACLE_MISSING_BAR")
        request_exit=False
        for c in actions.get(t,()):
            action,n=c["action"],c["version"]
            if c.get("signed") is not True:
                changes.append(Event("blocked",n,t,"unsigned"))
                continue
            applicable={"submit":working is None,"cancel":bool(working and not amount),
                        "replace":bool(working and not amount),"protect":bool(amount),
                        "hold":bool(working),"exit":bool(amount),"add":bool(amount),"reduce":bool(amount)}
            if not applicable[action] or (action!="submit" and c.get("replaces",n)!=version):
                changes.append(Event("inactive",n,t,"stale"))
                continue
            if action in ("submit","replace"):
                candidate=c["plan"]
                require(t<utc(candidate["expires"])<=utc(candidate["exit"])<=tape.rows[-1].t,"ORACLE_TIME")
                bad=risk(candidate,Q(candidate["worst"]))
                if bad:
                    changes.append(Event("blocked",n,t,bad))
                    continue
                if working:
                    changes.append(Event("replaced",version,t))
                working=candidate
                trigger_at=t if working["trigger"]=="next_open" else None
                version=n
                changes.append(Event("submitted",version,t))
            if action=="cancel":
                changes.append(Event("cancelled",version,t))
                working=None
            if action=="exit":
                request_exit=True
            if action in ("add","reduce"):
                require(t<utc(working["exit"]),"ORACLE_TIME")
                side=1 if amount>0 else -1
                size=Q(c["quantity"])
                require(size>=filters["min_qty"] and not size%filters["step_size"],"ORACLE_QUANTITY")
                opening=Q(r.open)
                increase=action=="add"
                delta=size*side*(1 if increase else -1)
                executed=opening*(1+(1 if delta>0 else -1)*Q(slip))
                if increase:
                    addition={**working,"quantity":c["quantity"],"stop":c["stop"],"worst":c["worst"]}
                    require((Q(c["stop"])-stop)*side>=0,"ORACLE_WIDENING")
                    limit=Q(c["worst"])
                    error=risk(addition,limit,amount)
                    if error:
                        changes.append(Event("blocked",n,t,error))
                        continue
                else:
                    require(abs(amount)-size>=filters["min_qty"],"ORACLE_REDUCTION")
                if side*(opening-stop)<=0 or target is not None and side*(opening-target)>=0:
                    changes.append(Event("not_filled",n,t,"gap_protection"))
                    continue
                if increase:
                    error="worst_price" if side*(executed-limit)>0 else risk(addition,executed,amount)
                    if error:
                        changes.append(Event("not_filled",n,t,error))
                        continue
                    entry=(amount*entry+delta*executed)/(amount+delta)
                    stop=Q(c["stop"])
                else:
                    cash+=delta*(entry-executed)
                charge=size*executed*fee
                fees+=charge
                cash-=charge
                amount+=delta
                version+=1
                changes.append(Event("added" if increase else "reduced",version,t,"",delta,executed,charge))
            if action=="protect":
                new=Q(c["stop"])
                require(new%filters["tick_size"]==0 and amount*(new-stop)>0 and
                        amount*(Q(tape.rows[i-1].close)-new)>0,"ORACLE_WIDENING")
                stop=new
                changes.append(Event("protected",version,t,price=new))
        if working and not amount:
            if trigger_at==t:
                side=1 if working["side"]=="long" else -1
                limit=Q(working["worst"])
                price=Q(r.open)+side*Q(r.open)*Q(slip)
                error="worst_price" if side*price>side*limit else risk(working,price)
                if error:
                    changes.append(Event("not_filled",version,t,error))
                    working=None
                else:
                    amount=side*Q(working["quantity"])
                    entry=price
                    stop,target=Q(working["stop"]),Q(working["take"]) if working.get("take") is not None else None
                    charge=abs(amount*entry)*fee
                    cash-=charge
                    fees+=charge
                    changes.append(Event("entered",version,t,"",amount,entry,charge))
            elif utc(working["expires"])<=t+60:
                working=None
                changes.append(Event("expired",version,t+60))
            elif condition(working["trigger"],r):
                changes.append(Event("triggered",version,t+60))
                trigger_at=t+60
        if amount:
            op,lo,hi=map(Q,(r.open,r.low,r.high))
            long=amount>0
            stop_touch=lo<=stop<=hi
            take_touch=target is not None and lo<=target<=hi
            uncertain=False
            reason=""
            when=t
            if (op<=stop if long else op>=stop):
                raw,reason=op,"gap_stop"
            elif target is not None and (op>=target if long else op<=target):
                raw,reason=target,"gap_take"
            elif request_exit or utc(working["exit"])==t:
                raw,reason=op,("exit" if request_exit else "time")
            elif stop_touch or take_touch:
                when+=60
                uncertain=stop_touch and take_touch
                if take_touch and (not stop_touch or version in favorable):
                    raw,reason=target,"take"
                else:
                    raw,reason=stop,"stop"
            if reason:
                close=raw-raw*Q(slip) if long else raw+raw*Q(slip)
                charge=fee*abs(amount*close)
                fees+=charge
                cash=cash-entry*amount+close*amount-charge
                changes.append(Event("exited",version,when,reason,-amount,close,charge,uncertain))
                amount,entry,stop,target=0,0,0,0
                working=None
        history.append(Mark(t+60,cash,amount,entry,stop,target or 0,fees,cash+amount*Q(r.close)-amount*entry))
    require(not working and not amount and len(history)==240,"ORACLE_UNRESOLVED")
    # Reconstruct drawdown from the entire equity curve, with opening equity as the first peak.
    from itertools import accumulate
    values=[Q(equity),*(m.equity for m in history)]
    dd=max(1-v/high for v,high in zip(values,accumulate(values,max),strict=True))
    return Result(changes,history,cash,fees,dd)
