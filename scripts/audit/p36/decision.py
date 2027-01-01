"""Rebuild a read-only development decision from its sealed reply chain."""
import json
import re
import sys
from guard import ROOT, digest, iso, load, require
from plans import Session, export
from replay import DEV, load_window, replay_guard


def unique(pairs):
    result = dict(pairs)
    require(len(result)==len(pairs),"DUPLICATE_KEY")
    return result


def parse(text):
    raw = re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",text.strip())
    try:
        obj = json.loads(raw,object_pairs_hook=unique,parse_constant=lambda _: require(False,"INVALID_NUMBER"))
    except json.JSONDecodeError:
        raise ValueError("EXPECTED_JSON_OBJECT") from None
    require(type(obj) is dict,"EXPECTED_JSON_OBJECT")
    for k in ("thesis","counter","information","costOfActing"):
        if k in obj:
            require(type(obj[k]) is str and re.search("[a-zA-Z]",obj[k]) and not re.search("[\u3400-\u9fff]",obj[k]),
                    "INTERNAL_TEXT_IN_ENGLISH")
    require(type(obj.get("claim")) is str and re.search("[\u3400-\u9fff]",obj["claim"]),"CHINESE_CLAIM_REQUIRED")
    return obj


def state(b):
    return export(dict(event=b.event,now=b.now,cash=b.cash,pending=b.pending,position=b.position,
                       checks=b.checks,events=b.events,marks=b.marks,decisions=b.decisions))


def project(b, history):
    """Never project the tape handle, receipts, solver hashes or future events to a lead."""
    def public(item):
        return {k:v for k,v in item.items() if k not in ("signedBy","receipt","by","plan")} if item else None
    waits=0
    for item in reversed(history):
        if item["action"]!="wait":
            break
        waits+=1
    return export(dict(mode=b.mode,event=b.event and b.event["kind"],at=iso(b.now),end=iso(b.end),
                       lastExit=iso(b.end-60),cash=b.cash,position=public(b.position),pending=public(b.pending),
                       previous=history[-3:],events=[public(e) for e in b.events[-5:]],consecutiveWaits=waits))


def summary(b):
    result=state(b)
    return dict(proof=digest(result),decisions=len(b.decisions),at=b.now,
                active=bool(b.pending or b.position),marks=len(b.marks),events=[
                    {k:v for k,v in item.items() if k in ("type","version","at","reason","signedBy","by","ambiguous")}
                    | {"digest":digest(item)} for item in result["events"]],
                checks=[dict(phase=item["phase"],version=item["version"],at=item["at"],digest=digest(item))
                        for item in result["checks"]])


def decide(policy,index,mode,chain,*,report=None):
    require(type(index) is int and 0<=index<len(DEV),"UNREGISTERED_DEVELOPMENT_WINDOW")
    b=Session(load_window(DEV[index]),policy,mode)
    history=[]
    for i,item in enumerate(chain):
        event=b.event
        require(event and item["id"]==event["id"] and item["at"]==b.now and
                re.fullmatch(r"[a-f0-9]{64}",item["receipt"]),"BAD_EVENT_CHAIN")
        before=digest(state(b))
        try:
            obj=parse(item["text"])
            b.decide(event["id"],obj,item["receipt"])
        except ValueError as e:
            require(i==len(chain)-1 and digest(state(b))==before and
                    not str(e).startswith(("ACCOUNT_RISK_CHANGED","REPLAY_","UNRESOLVED_","MISSING_","NOT_CURRENT_")),
                    "INVALIDATED_REPLAY")
            require(re.fullmatch(r"[A-Z0-9_]+",str(e)),"UNEXPECTED_FAILURE")
            return dict(error=str(e))
        stable=digest(state(b))
        require(not b.decide(event["id"],obj,item["receipt"]) and stable==digest(state(b)),"DUPLICATE_BOOKING")
        history.append({"at":iso(event["at"]),**{k:v for k,v in obj.items() if k!="claim"}})
    if report is not None:
        return report(b,history)
    return dict(id=b.event and b.event["id"],n=(b.now-b.tape.start)//60,
                replay=project(b,history),summary=summary(b),rules=load(ROOT/"contract.json")["filters"])


if __name__=="__main__":
    with replay_guard() as account:
        result=decide(account,**json.load(sys.stdin))
    print(json.dumps(result,ensure_ascii=False,allow_nan=False,separators=(",",":")))
