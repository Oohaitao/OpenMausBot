"""Verify packets and tool continuations against their own clock, never the peer's state."""
from dataclasses import dataclass
from decimal import Decimal as D
import json
import re

from decision import unique
from guard import load, require, digest, stamp
from learning_pair_verify import unseal
from replay import Window, market, tool
from verify_plans import wire_hash


@dataclass
class Reply:
    start: int
    end: int
    packet: dict
    text: str
    receipt: str
    body: dict


def decode(raw):
    return json.loads(re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$","",raw.strip()),object_pairs_hook=unique)


def stripped(history):
    return [{k:v for k,v in row.items() if k not in ("thesis","counter","information","costOfActing","claim")}
            for row in history]


def normalized(v):
    if isinstance(v,str) and re.fullmatch(r"-?\d+\.\d+",v):
        return v.rstrip("0").rstrip(".")
    if isinstance(v,dict):
        return {k:normalized(x) for k,x in v.items() if x is not None}
    return v


def material(a):
    return normalized({k:a.get(k) for k in ("action","version","plan","next","quantity","worst","stop")})


def link(reference,decision,field):
    before,after=map(material,(reference,decision))
    status=re.match(r"^(Absent|Inapplicable|Declined|Unchanged|Applied)\.\s+\S",decision["thesis"],re.I)
    label=status[1].lower() if status else "unverified"
    def target(d):
        return d.get(field,d.get("plan",{}).get(field))
    return dict(status=label,changed=before!=after,linked=bool(field and label=="applied" and
                target(before)!=target(after)),referenceDigest=wire_hash(before),finalDigest=wire_hash(after))


def static(body):
    messages=body["messages"]
    require(set(messages[0])==set(messages[1])=={"role","content"} and messages[0]["role"]=="system" and
            messages[1]["role"]=="user","MESSAGE_TYPE")
    guide,style=messages[0]["content"].split("\nStyle: ",1)
    packet=json.loads(messages[1]["content"],object_pairs_hook=unique)
    standard=("identity","domain","timezone","goal","limits","liveMode","scope","tradeList","results",
              "available","tradeListRevision","capital","shown")
    binding={k:packet[k] for k in standard}
    require(binding["identity"]["botId"].startswith("4cdd601e") and binding["domain"]=="investment" and
            binding["liveMode"]==dict(enabled=False,authority="none",mode="observation") and
            not any(binding[x] for x in ("results","available","shown")) and
            [x["function"]["name"] for x in body["tools"]]==["read_minutes"],"UNSAFE_PACKET")
    return ({k:v for k,v in body.items() if k!="messages"},style,binding),guide,packet


def conversation(path,summary,plan,start,ids,tape,policy,role,template,lesson=None):
    stage={"reference":"development_reference","final":"development_trade",
           "review":"development_validation_review"}[role]
    budget=plan["cost"]["review" if role=="review" else "trade"]
    directory=sorted(path.glob("*.request"),key=lambda f:load(f)["started"])
    require(0<len(directory)<=budget["calls"],"CALL_BUDGET")
    messages=[]
    calls=[]
    tokens=elapsed=0
    answers=[]
    for f,a in zip(directory,summary["attempts"],strict=True):
        body,r=unseal(f,a,plan,start,ids)
        begin=load(f)["started"]
        start=begin+a["elapsedMs"]
        current,guide,m=static(body)
        require(current==template and digest(guide.encode())==plan["guides"][role] and
                m["stage"]==stage and body["max_completion_tokens"]==budget["output"] and
                m.get("amendment")==lesson,"REQUEST_DRIFT")
        common=set(current[2])|{"stage","market","now","observedAt","windowEnd"}
        extra={"reference":{"instrument","replay"},"final":{"instrument","replay","reference"},
               "review":{"original","revised","analysis"}}[role]
        if lesson is not None:
            extra.add("amendment")
        if "correction" in m and role!="reference":
            extra.add("correction")
        require(set(m)==common|extra,"UNDECLARED_CONTEXT")
        at=m["observedAt"]
        require(at==stamp(m["now"]) and tape.start+3600<=at<=m["windowEnd"]==tape.start+14400
                and (at-tape.start)%60==0,"BAD_CUTOFF")
        view=Window(tape.start,tuple(x.visible() for x in tape.rows[:(at-tape.start)//60]))
        require(m["market"]==market(view),"MARKET_DRIFT")
        displayed=m["capital"]["limits"]
        actual=policy.limits.model_dump()
        require(set(displayed)==set(actual) and all(displayed[k]==v if k.endswith("_leverage") else
                displayed[k].endswith("%") and D(displayed[k][:-1])==D(str(v))*100 for k,v in actual.items()),"RISK")
        tokens+=a["usage"]["input"]+a["usage"]["output"]
        elapsed+=a["elapsedMs"]
        if not messages:
            question=begin
            messages=body["messages"][:2]
        require(messages==body["messages"],"TOOL_OR_PROMPT_DRIFT")
        tools=r.get("toolCalls") or []
        if not tools:
            require(r["finishReason"]=="stop" and r["text"].strip(),"INCOMPLETE_RESPONSE")
            answers.append(Reply(question,start,m,r["text"],a["receipt"],body))
            messages=[]
            continue
        require(len(tools)<=4 and len({x["id"] for x in tools})==len(tools),"DUPLICATE_TOOL")
        messages.append(dict(role="assistant",content=r["text"],tool_calls=[dict(id=x["id"],type="function",
            function=dict(name=x["name"],arguments=x["arguments"])) for x in tools]))
        for call in tools:
            require(call["name"]=="read_minutes" and call["id"],"TOOL")
            data=tool(view,json.loads(call["arguments"],object_pairs_hook=unique))
            calls.append(wire_hash([call,data]))
            messages.append(dict(role="tool",tool_call_id=call["id"],content=json.dumps(data,separators=(",",":"))))
    require(answers and not messages and calls==summary["tools"] and tokens<=budget["tokens"] and
            summary["spent"]==dict(calls=len(directory),tokens=tokens),"COST_OR_COMPLETENESS")
    return answers,dict(calls=len(directory),tokens=tokens,tools=len(calls),ms=elapsed)
