"""Independent reconciliation of the lead's own closed-minute signal studies."""
from decimal import Decimal as D
import json
import math
import re
from guard import PRIVATE,ROOT,digest,load,require,stamp
from replay import DEV,load_window,replay_guard
from verify_plans import wire_hash

NAME="research-1"
FOLDER=PRIVATE/NAME


def feature(rows,test):
    lag=test["lag"]
    stop=len(rows)-lag
    n=test["bars"]
    if n<=0 or lag<0 or stop<n:
        return None
    group=rows[stop-n:stop]
    opening,close=group[0].open,group[-1].close
    high,low=max(r.high for r in group),min(r.low for r in group)
    bought=sum(r.buy for r in group)
    sold=sum(r.sell for r in group)
    size=sum(r.volume for r in group)
    values=dict(changeBps=(close/opening-1)*10000,rangeBps=(high-low)/opening*10000,
                closeLocation=(close-low)/(high-low) if high>low else None,
                fromHighBps=(close/high-1)*10000,fromLowBps=(close/low-1)*10000,
                deltaShare=(bought-sold)/size if size else None,buyShare=bought/size if size else None,
                delta=bought-sold,buy=bought,sell=sold,volume=size)
    if test["feature"]=="volumeRatio":
        prior=sum(r.volume for r in rows[stop-2*n:stop-n]) if stop>=2*n else 0
        return size/prior if prior else None
    return values[test["feature"]]


def signal(rows,definition):
    hits=[]
    values=[]
    for side in ("long","short"):
        tests=definition[side]
        flags=[]
        for test in tests:
            x=feature(rows,test)
            values.append(x)
            y=D(str(test["value"]))
            flags.append(None if x is None else dict(gte=x>=y,lte=x<=y,gt=x>y,lt=x<y)[test["op"]])
        if tests and all(flags):
            hits.append(side)
    return ("insufficient" if None in values else "conflict" if len(hits)>1 else hits[0] if hits else "none"),values


def check_output(rows,definition,output):
    require(rows and len(rows)==output["count"] and rows[0].t==output["start"] and rows[-1].t+60==output["end"]
            and output["period"]==60 and output["feeBps"]==5 and output["slippageBps"]==4,"VOLUME_OR_CLOCK")
    computed=[]
    horizon=definition["horizon"]
    blocked=overlap=pending=0
    for n in range(1,len(rows)+1):
        side,observations=signal(rows[:n],definition)
        if side not in ("long","short"):
            continue
        if rows[n-1].t<blocked:
            overlap+=1
            continue
        if n+horizon>=len(rows):
            pending+=1
            continue
        a,b=rows[n],rows[n+horizon]
        sign=1 if side=="long" else -1
        paid=a.open*(10000+sign*4)/10000
        received=b.open*(10000-sign*4)/10000
        net=(sign*(received-paid)-(paid+received)/2000)*10000/a.open
        computed.append((a.t,b.t,side,net,sign*(b.open-a.open)*10000/a.open))
        blocked=b.t
    require((output["events"],output["positive"],output["pending"],output["overlap"],output["skippedLate"])==
            (len(computed),sum(x[3]>0 for x in computed),pending,overlap,0),"SIGNAL_COUNT")
    expected=sum(x[3] for x in computed)/len(computed) if computed else None
    require(expected is None and output["meanNetBps"] is None or expected is not None and
            abs(expected-D(str(output["meanNetBps"])))<D("0.000000011"),"SIGNAL_NET")
    require(output["latest"]["at"]==rows[-1].t+60 and output["latest"]["side"]==side,"LATEST_SIGNAL")
    for x,y in zip(observations,output["latest"]["values"],strict=True):
        require(x is None and y is None or x is not None and math.isclose(float(x),y,rel_tol=1e-11,abs_tol=1e-9),"FEATURE")
    for (start,end,direction,value,raw),obs in zip(computed[-32:],output["examples"],strict=True):
        require(start==obs["at"]==obs["entryAt"] and end==obs["exitAt"] and direction==obs["side"] and
                max(abs(value-D(str(obs["netBps"]))),abs(raw-D(str(obs["grossBps"]))))<D("0.000000006"),"SIGNAL_EVENT")
    return computed


def verify(policy):
    proof=load(ROOT/(NAME+"-result.json"))
    path=ROOT/(NAME+".json")
    plan=load(path)["plan"]
    require(digest(path.read_bytes())==proof["registration"] and plan["policyVersion"]==policy.version,"RESEARCH_DRIFT")
    paths=sorted(FOLDER.glob("*.request"),key=lambda f:load(f)["started"])
    require(len(paths)==proof["spent"]["calls"],"MISSING_REQUEST")
    windows={}
    definitions={}
    references=set()
    total=duration=0
    calls={}
    found=[]
    for i,(f,expected) in enumerate(zip(paths,proof["attempts"],strict=True)):
        raw=load(f)
        body=raw["body"]
        receipt=load(f.with_suffix(".response"))
        r=receipt["reply"]
        require(raw["hash"]==expected["request"]==wire_hash(body) and raw["lock"]==plan["lock"] and
                (i or raw["hash"]==plan["initial"]) and expected["receipt"]==wire_hash(r) and
                r["actualModel"]==body["model"]==plan["route"]["model"] and r["requestId"] not in references and
                digest(r["requestId"].encode())==expected["ref"] and not r.get("error"),"UNVERIFIED_REQUEST")
        references.add(r["requestId"])
        total+=r["usage"]["input"]+r["usage"]["output"]
        duration+=receipt["elapsed"]
        m=json.loads(body["messages"][1]["content"])
        at=stamp(m["now"])
        begin=m["market"]["start"]
        require(begin in DEV[3:] and at in (begin+3600,begin+14400) and at==m["observedAt"]==m["market"]["asOf"]
                and not m["liveMode"]["enabled"] and m["liveMode"]["authority"]=="none" and
                m["identity"]["botId"].startswith("4cdd601e") and set(t["function"]["name"] for t in body["tools"])
                <= {"program","skill"},"OUTSIDE_RESEARCH")
        if begin not in windows:
            windows[begin]=load_window(begin)
        window=windows[begin]
        require(D(m["market"]["last"]["close"])==window.rows[(at-begin)//60-1].close,"MARKET_MISMATCH")
        for turn in body["messages"][2:]:
            if turn["role"]!="tool":
                continue
            delivered=json.loads(turn["content"])
            if "rejected" in delivered:
                require(proof["fixes"],"UNRECORDED_REJECTION")
                continue
            ref=delivered["ref"]
            require(ref in calls and delivered["result"]==calls[ref]["result"] and calls[ref]["as_of"]==at,"TOOL_NOT_VISIBLE")
            found.append(ref)
        for call in r.get("toolCalls") or ():
            ref=wire_hash([expected["receipt"],call])
            if not (FOLDER/(ref+".tool")).is_file():
                require(any(x["receipt"]==expected["receipt"] for x in proof["fixes"]),"MISSING_TOOL")
                continue
            item=load(FOLDER/(ref+".tool"))
            x=item["result"]
            require(call==item["call"] and item["evidence"] in proof["tools"] and x["as_of"]==at
                    and wire_hash(x)==item["evidence"]["receipt"] and x["status"]=="COMPLETED" and
                    x["orders_sent"]==0 and x["orders_authorized"] is False,"TOOL_RECEIPT")
            args=json.loads(call["arguments"])
            require(not any(args.get(k) for k in ("source","sourceMode","fromMethod","refs")),"CROSS_SOURCE")
            code=x["code_hash"]
            if call["name"]=="program":
                require(begin==DEV[3] and args["code"].startswith("paired/1 ") and
                        digest(args["code"].encode())==code and code not in definitions,"ORIGIN_CODE")
                spec=json.loads(args["code"].removeprefix("paired/1 "))
                definitions[code]=(spec,args["saveAs"],ref)
            else:
                require(call["name"]=="skill" and code in definitions,"MISSING_METHOD")
                spec,saved,origin=definitions[code]
                require(saved["name"]==args["name"] and saved["version"]==args["version"]
                        and item["evidence"]["origin"]==origin and any(
                          entry["name"]==saved["name"] and entry["version"]==saved["version"] and entry["executable"]
                          and digest(entry["definition"].encode())==code for entry in m["capabilities"]["skills"]),
                        "UNREGISTERED_OR_INVISIBLE")
            count=(at-begin)//60
            check_output(window.rows[:count],spec,x["result"])
            calls[ref]=x
        if not r.get("toolCalls") and not any(v["receipt"]==expected["receipt"] for v in proof["fixes"]):
            a=json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",r["text"].strip()))
            entry,=[v for v in proof["trace"] if v["receipt"]==expected["receipt"]]
            require(entry["action"]==a["action"] and entry["asOf"]==at and entry["input"]==wire_hash(m["market"]),
                    "WRONG_ATTRIBUTION")
    require(len(calls)==len(proof["tools"]) and set(found)==set(calls) and total==proof["spent"]["tokens"],"INCOMPLETE_TRACE")
    for row in proof["observations"]:
        tape=windows[DEV[row["window"]-1]]
        for (spec,_,_),check in zip(definitions.values(),row["checks"],strict=True):
            if check["action"]=="monitor":
                trigger=next(((tape.start+n*60,side) for n in range(61,241)
                              if (side:=signal(tape.rows[:n],spec)[0]) in ("long","short")),None)
                require((check.get("firstAt"),check.get("side"))==trigger if trigger else check.get("expired"),"MONITOR")
    print(dict(calls=len(paths),tools=len(calls),tokens=total,elapsedMs=duration,methods=len(definitions),status=proof["status"]))


if __name__=="__main__":
    with replay_guard() as account:
        verify(account)
