"""Validate the entire driver envelope, receipt and every continuation against the approved extension."""
import json
from decimal import Decimal as D

from decision import unique
from extension_tape import prefix,market,tool
from guard import load,require,digest,stamp
from learning_pair_verify import unseal
from paired_receipts import static,Reply
from verify_plans import wire_hash


def conversation(path,summary,plan,start,ids,tape,policy,role,template,lesson=None):
    stage={"reference":"development_reference","final":"development_trade",
           "review":"development_validation_review"}[role]
    budget=plan["cost"]["review" if role=="review" else "trade"]
    directory=sorted(path.glob("*.request"),key=lambda f:load(f)["started"])
    require(0<len(directory)<=budget["calls"],"CALL_BUDGET")
    require(len(directory)==len(list(path.glob("*.summary")))==len(list(path.glob("*.response"))),
            "UNCERTAIN_RECEIPT")
    messages=[]
    calls=[]
    tokens=elapsed=0
    answers=[]
    for f,a in zip(directory,summary["attempts"],strict=True):
        body,r=unseal(f,a,plan,start,ids)
        require(a["finish"]==r["finishReason"] and a["reportedModel"]==r["actualModel"] and
                a["tools"]==[c["name"] for c in r.get("toolCalls") or []],"SUMMARY_DRIFT")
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
        view=prefix(tape,(at-tape.start)//60)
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
