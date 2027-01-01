"""Account for an incomplete trial without another inference or an invented disposition."""
import json
from decision import project,state,summary
from guard import PRIVATE,ROOT,digest,iso,load,require,seal,stamp
from plans import Session
from replay import DEV,load_window,replay_guard
from settlement import outcome
from timing_check import compare
from verify_plans import first,verify_inputs


def recover(policy,source):
    proto=load(ROOT/"timing-1.json")["plan"]
    name=proto["autonomous"]["protocol"]
    failure=ROOT/(name+"-failure.json")
    require(source==load(failure) and not source["results"] and not source["fixes"] and
            len(source["traces"])==proto["autonomous"]["events"] and
            digest((ROOT/(name+".json")).read_bytes())==source["registration"],"UNEXPECTED_FAILURE")
    requests=list((PRIVATE/name).glob("*.request"))
    require(all(f.with_suffix(".response").exists() for f in requests),"UNKNOWN_RESULT")
    tape=load_window(DEV[2])
    inputs=load(ROOT/(name+".json"))["plan"]
    responses,_=verify_inputs(name,policy,tape,inputs,source)
    require(list(responses)==[x["receipt"] for x in source["traces"]],"UNMATCHED_ANSWER")
    book=Session(tape,policy)
    history=[]
    for step in source["traces"]:
        m,a=responses[step["receipt"]]
        require(step["asOf"]==book.now and step["event"]==book.event["id"] and step["kind"]==book.event["kind"]
                and m["replay"]==project(book,history) and step["action"]==a["action"]
                and step["signed"]==a.get("signed",False),"WRONG_REPLAY_STATE")
        if history and history[-1]["action"]=="wait":
            nxt=history[-1]["next"]
            end=stamp(nxt["at"])
            require(book.now==(first(tape,stamp(history[-1]["at"]),end,nxt) if "field" in nxt else end),"MISSED_WAKE")
        require(book.decide(step["event"],a,step["receipt"]) and step["proof"]==digest(state(book)),
                "HISTORY_DIVERGENCE")
        history.append({"at":iso(step["asOf"]),**{k:v for k,v in a.items() if k!="claim"}})
    require(history[-1]["action"]=="wait" and book.event and not book.pending and not book.position,
            "UNRESOLVED_OR_NO_PENDING_REVIEW")
    nxt=history[-1]["next"]
    end=stamp(nxt["at"])
    when=first(tape,stamp(history[-1]["at"]),end,nxt) if "field" in nxt else end
    require(when==book.now and all(json.loads(load(f)["body"]["messages"][1]["content"])["observedAt"]<when
                                   for f in requests),"PENDING_REVIEW_ALREADY_SENT")
    return {**source,"complete":False,"failure":digest(failure.read_bytes()),"auditRow":"P3.6-08",
            "missing":dict(**book.event,cause="event_budget_exhausted",issued=False,classification="system_failure"),
            "results":[dict(mode="projection",record=summary(book))]}


def settled(actual,before):
    if actual["minutes"]!=240:
        return False
    active={}
    for item in actual["events"]:
        event,v=item["type"],item["version"]
        if item["at"]>=before:
            return False
        if event in ("inactive","blocked"):
            continue
        if event=="submitted":
            if active:
                return False
            active[v]="pending"
        elif event in ("triggered","entered","expired","not_filled","cancelled","replaced"):
            if active.get(v)!="pending":
                return False
            if event=="entered":
                active[v]="held"
            elif event!="triggered":
                del active[v]
        elif event in ("exited","protected"):
            if active.get(v)!="held":
                return False
            if event=="exited":
                del active[v]
        else:
            return False
    return not active


def main():
    with replay_guard() as policy:
        partial=recover(policy,load(ROOT/"plans-3-failure.json"))
    seal(ROOT/"plans-3-result.json",partial)
    with replay_guard() as policy:
        scores=compare(policy)
        for item in scores["slippage"].values():
            actual=item["paths"]["lead"]
            require(settled(actual,partial["missing"]["at"]),"INCOMPLETE_SETTLEMENT")
        # Account for the missing decision independently of the already realized economics.
        result=dict(complete=False,missing=partial["missing"],inferenceStatus=outcome(0,0,0,True),
                    realized=scores,handling="No further instructions. Already flat. All fees, marks and realized losses retained. No simulated answer.")
    seal(ROOT/"execution-1-incomplete.json",result)
    print("Reconciled closed positions, unissued review at",iso(partial["missing"]["at"]))


if __name__=="__main__":
    main()
