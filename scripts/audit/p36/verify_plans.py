"""Independent checks of sealed lead decisions on the development windows.

This checker uses neither the strategy adapter nor its execution/pricing functions.
The originals remain private to the site.
"""
from decimal import Decimal as D
import json
import re
import sys
from guard import ROOT, PRIVATE, digest, load, require, stamp
from replay import DEV, replay_guard, load_window


def wire_hash(obj):
    return digest(json.dumps(obj,ensure_ascii=False,separators=(",",":"),allow_nan=False).encode())


def crossed(item,c):
    x=getattr(item,c["field"])
    y=D(c["value"])
    return x>=y if c["op"]=="gte" else x<=y


def first(tape,at,limit,c):
    return next((r.t+60 for r in tape.rows if at<=r.t<limit and crossed(r,c)),limit)


def verify_inputs(name,policy,tape,plan,proof):
    require(plan["window"]==tape.start and plan["policyVersion"]==policy.version,"SCOPE")
    directory=PRIVATE/name
    requests=sorted(directory.glob("*.request"),key=lambda f:load(f)["started"])
    responses={}
    references=set()
    totals=[0,0,0]
    for f,attempt in zip(requests,proof["attempts"],strict=True):
        req=load(f)
        raw=load(f.with_suffix(".response"))
        body,r=req["body"],raw["reply"]
        m=json.loads(body["messages"][1]["content"])
        at=m["observedAt"]
        require(r.get("requestId") and r["requestId"] not in references,"DUPLICATE_RESPONSE")
        references.add(r["requestId"])
        require(r["usage"]==attempt["usage"] and raw["elapsed"]==attempt["elapsedMs"]
                and r.get("costUsd")==attempt["costUsd"],"USAGE_DRIFT")
        require(req["lock"]==plan["lock"] and req["hash"]==wire_hash(body)==attempt["request"]
                and attempt["receipt"]==wire_hash(r) and attempt["ref"]==digest(r["requestId"].encode())
                and body["model"]==r["actualModel"]==plan["route"]["model"]
                and not r.get("error") and not body.get("reasoning_effort"),"RECEIPT")
        require(m["liveMode"]["enabled"] is False and m["liveMode"]["authority"]=="none"
                and m["identity"]["botId"].startswith("4cdd601e") and len(m["tradeList"])==1
                and [t["function"]["name"] for t in body["tools"]]==["read_minutes"],"ROUTE")
        shown=m["capital"]["limits"]
        actual=policy.limits
        require(shown["min_leverage"]==actual.min_leverage and shown["max_leverage"]==actual.max_leverage and all(
            shown[k].endswith("%") and D(shown[k][:-1])==100*D(str(getattr(actual,k)))
            for k in ("margin_per_entry","margin_total","stop_risk","stop_min","take_profit_min")),"POLICY")
        require(at==stamp(m["now"])==stamp(m["replay"]["at"])==m["market"]["asOf"] and
                m["market"]["start"]==tape.start and tape.start+3600<=at<=tape.start+14400,"CUTOFF")
        recent=tape.rows[(at-tape.start)//60-1]
        require(recent.close==D(m["market"]["last"]["close"]) and recent.delta==D(m["market"]["flow"]["delta"]),
                "CLOSED_MINUTE")
        for k in (5,15,60):
            for bar,flow in zip(m["market"][f"bars{k}m"],m["market"][f"flow{k}m"],strict=True):
                require(bar["end"]==flow["end"]==bar["start"]+k*60<=at and
                        bar["start"]==flow["start"]>=tape.start,"LEAK")
                block=tape.rows[(bar["start"]-tape.start)//60:(bar["end"]-tape.start)//60]
                require((D(bar["high"]),D(bar["low"]),D(bar["volume"]),D(flow["delta"]))==
                    (max(x.high for x in block),min(x.low for x in block),sum(x.volume for x in block),
                     sum(x.delta for x in block)),"FACTS")
        if m["replay"]["mode"]=="observation":
            require(not any(m["replay"][k] for k in ("position","pending","events")),"OBSERVATION_RISK")
        for call in r.get("toolCalls") or ():
            q=json.loads(call["arguments"])
            require(call["name"]=="read_minutes" and tape.start<=q["start"]<q["end"]<=at,"TOOL_CUTOFF")
            totals[2]+=1
        totals[0]+=r["usage"]["input"]+r["usage"]["output"]
        totals[1]+=raw["elapsed"]
        if not r.get("toolCalls") and not any(c["original"]==attempt["receipt"] for c in proof["fixes"]):
            a=json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",r["text"].strip()))
            responses[attempt["receipt"]]=(m,a)
    require(len(responses)==len(proof["traces"]) and len(proof["tools"])==totals[2] and
            proof["spent"]==dict(calls=len(requests),tokens=totals[0]),"MISSING_RECEIPTS")
    return responses,totals


def audit_risk(policy,cash,order,p):
    l=policy.limits
    q,s=map(D,(order["quantity"],order["stop"]))
    t=D(order["take"]) if order.get("take") is not None else None
    sign=1 if order["side"]=="long" else -1
    require(sign*(p-s)>0 and (t is None or sign*(t-p)>0),"DIRECTION")
    require(abs(s-p)*l.max_leverage>=p*D(".99")*D(str(l.stop_min)) and (t is None or abs(t-p)*l.max_leverage>=p*D(".99")*D(str(l.take_profit_min))), "ACCOUNT_DISTANCE")
    margin=q*p/l.max_leverage
    require(margin<=cash and margin<=cash*D("1.01")*D(str(l.margin_per_entry)) and margin<=cash*D("1.01")*D(str(l.margin_total)) and
            q*(abs(s-p)+(p+s)/2000)<=margin*D("1.01")*D(str(l.stop_risk)),"ACCOUNT_LIMIT")
    terms=load(ROOT/"contract.json")["filters"]
    require(q>=D(terms["min_qty"]) and not q%D(terms["step_size"]) and p*q>=D(terms["min_notional"])
            and all(D(order[k])%D(terms["tick_size"])==0 for k in ("worst","stop","take") if k!="take" or t is not None),"INSTRUMENT")


def audit_mode(tape,policy,responses,proof,mode,record):
    chain=[(x,*responses[x["receipt"]]) for x in proof["traces"] if x["mode"]==mode]
    require(chain and not record["active"] and len(chain)==record["decisions"] and
            chain[0][0]["n"]==60 and chain[-1][2]["action"] in ("observe","pass"),"TERMINAL")
    waits,orders,opened=0,0,0
    for i,(event,m,a) in enumerate(chain):
        require(event["asOf"]==m["observedAt"] and event["kind"]==m["replay"]["event"]
                and event["action"]==a["action"] and m["replay"]["mode"]==mode,"DECISION_JOIN")
        at=event["asOf"]
        if mode=="observation":
            require(not record["checks"] and not record["events"] and not a.get("signed")
                    and "plan" not in a,"NOT_OBSERVATION")
        if a["action"]=="wait":
            waits+=1
            require(a["information"].strip() and a["costOfActing"].strip() and not a.get("signed"),"WAIT")
            n=a["next"]
            due=stamp(n["at"])
            actual=first(tape,at,due,n) if "field" in n else due
            require(chain[i+1][0]["asOf"]==actual,"MISSED_CONDITION")
        if a["action"] not in ("observe","pass","wait"):
            require(mode=="projection" and a["signed"] is True,"UNSIGNED")
        if a["action"] in ("cancel","replace","exit","protect","hold"):
            live=m["replay"]["pending"] or m["replay"]["position"]
            require(live and live["version"]==a["version"],"STALE_VERSION")
        if a["action"] not in ("submit","replace"):
            continue
        orders+=1
        order=a["plan"]
        v=[x for x in record["events"] if x["signedBy"]==event["receipt"]]
        require(v and v[0]["type"]=="submitted" and v[0]["at"]==at and
                v[-1]["type"] in ("cancelled","replaced","exited","not_filled","expired"),"UNSETTLED")
        worst=D(order["worst"])
        cash=D(m["replay"]["cash"])
        audit_risk(policy,cash,order,worst)
        deadline=stamp(order["expires"])
        require(at<deadline<=stamp(order["exit"])<=tape.start+14340,"ORDER_CUTOFF")
        trigger=order["trigger"]
        when=at if trigger=="next_open" else first(tape,at,deadline,trigger)
        tests=[x["phase"] for x in record["checks"] if x["version"]==v[0]["version"]]
        if v[-1]["type"] in ("cancelled","replaced"):
            require(v[-1]["at"]<=when and any(r[0]["receipt"]==v[-1]["by"] for r in chain),"WITHDRAWAL")
            continue
        if when==deadline:
            require(v[-1]["type"]=="expired" and v[-1]["at"]==when and tests==["submit"],"EXPIRY")
            continue
        sign=1 if order["side"]=="long" else -1
        bar=tape.rows[(when-tape.start)//60]
        value=bar.open*(10000+sign*4)/10000
        if v[-1]["type"]=="not_filled":
            require(v[-1]["at"]==when,"BAD_NO_FILL")
            if v[-1]["reason"]=="worst_price":
                require(sign*(value-worst)>0,"VALID_WORST")
            else:
                try:
                    audit_risk(policy,cash,order,value)
                except ValueError:
                    continue
                raise ValueError("UNEXPLAINED_NONFILL")
            continue
        audit_risk(policy,cash,order,value)
        require((value-worst)*sign<=0 and tests==["submit"]+([] if when==at else ["trigger"])+["fill"]
                and next(x for x in v if x["type"]=="entered")["at"]==when,"FILL_TIMING")
        opened+=1
        qty=D(order["quantity"])
        stop,take=D(order["stop"]),D(order["take"]) if order.get("take") is not None else None
        version=v[0]["version"]
        manual={e["asOf"]:a1 for e,_,a1 in chain if a1.get("version")==version}
        if at!=when:
            require(any(x["type"]=="triggered" and x["at"]==when for x in v),"MISSING_TRIGGER")
        for j,(wake,packet,change) in enumerate(chain[i+1:],i+1):
            held=packet["replay"]["position"]
            if not held or held["version"]!=version:
                continue
            require(D(held["qty"])==sign*qty and D(held["entry"])==value and (D(held["take"]) if held["take"] is not None else None)==take
                    and held["opened"]==when and D(packet["replay"]["cash"])==cash-qty*value/2000,"ENTRY_CASH")
            if "next" in change:
                next_review=change["next"]
                due=stamp(next_review["at"])
                expected=first(tape,wake["asOf"],due,next_review) if "field" in next_review else due
                following=chain[j+1][0]
                require(following["asOf"]<=expected and
                        (following["asOf"]==expected or following["kind"]=="exited"),"MISSED_REVIEW")
        for r in tape.rows[(when-tape.start)//60:]:
            change=manual.get(r.t,{})
            if change.get("action")=="protect":
                require((D(change["stop"])-stop)*sign>0,"STOP_WIDENED")
                stop=D(change["stop"])
            mark=r.t
            if sign*(r.open-stop)<=0:
                price,reason=r.open,"gap_stop"
            elif take is not None and sign*(r.open-take)>=0:
                price,reason=take,"gap_take"
            elif change.get("action")=="exit" or r.t==stamp(order["exit"]):
                price,reason=r.open,"exit" if change.get("action")=="exit" else "time"
            elif r.low<=stop<=r.high:
                price,reason,mark=stop,"stop",mark+60
            elif take is not None and r.low<=take<=r.high:
                price,reason,mark=take,"take",mark+60
            else:
                continue
            out=price*(10000-sign*4)/10000
            expected=cash+qty*(sign*(out-value)-(out+value)/2000)
            require(v[-1]["reason"]==reason and v[-1]["at"]==mark,"EXIT_PATH")
            follow=next(packet for evt,packet,_ in chain[i+1:] if evt["asOf"]==r.t+60 and
                        packet["replay"]["event"]=="exited")
            require(D(follow["replay"]["cash"])==expected and not follow["replay"]["position"],"NET_CASH")
            break
        else:
            raise ValueError("NO_EXIT")
    return dict(waits=waits,plans=orders,entries=opened,decisions=len(chain),events=len(record["events"]))


def verify(name):
    require(re.fullmatch("plans-[1-6]",name),"DEVELOPMENT_ONLY")
    path=ROOT/(name+".json")
    plan=load(path)["plan"]
    proof=load(ROOT/(name+"-result.json"))
    require(proof["registration"]==digest(path.read_bytes()) and proof["row"]=="P3.6-07","BAD_REGISTRATION")
    with replay_guard() as policy:
        tape=load_window(DEV[int(name[-1])-1])
        responses,totals=verify_inputs(name,policy,tape,plan,proof)
        summaries={x["mode"]:audit_mode(tape,policy,responses,proof,**x) for x in proof["results"]}
        require(list(summaries)==plan["modes"],"INCOMPLETE_MODES")
    print(name,summaries,dict(zip(("tokens","ms","tools"),totals,strict=True)))


if __name__=="__main__":
    for batch in sys.argv[1:]:
        verify(batch)
