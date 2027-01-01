"""Rebuild both sealed arms, then independently trace the lead's disposition."""
import sys
from decimal import Decimal as D

from extension_paths import verify_path,review_summary
from extension_receipts import conversation
from extension_settlement import reconcile
from extension_tape import STARTS,admitted,load_window
from extension_proposal import verify as formation_check
from formation_verify import registered
from guard import ROOT,PRIVATE,load,require,seal,digest,stamp
from memory_audit import published
from paired_receipts import static,decode
from paired_verify import start_time,settled_session
from preflight import fingerprint
from settlement import report
from verify_plans import wire_hash


NAME="extension-pair"


def setup(index):
    require(type(index) is int and index in (0,1),"DEVELOPMENT_ONLY")
    plan,earliest=registered(NAME)
    choice=load(PRIVATE/"extension-proposal"/"review.json")["choice"]
    require(formation_check()==published("extension-proposal-check.json") and
            plan["version"]==wire_hash(choice["lesson"])==choice["version"] and
            plan["sourceDecision"]==choice["source"] and choice["lesson"]["field"]=="trigger" and
            [stamp(t) for t in plan["windows"]]==list(STARTS) and not plan["holdoutAuthorized"],"SOURCE_DRIFT")
    if index:
        earliest=max(earliest,start_time(PRIVATE/"extension-1-judge-session","finished"))
    template=static(load(PRIVATE/"extension-proposal"/"review-0.request")["body"])[0]
    return f"extension-{index+1}",plan,earliest,choice["lesson"],template


def verified_change(item):
    return item["valid"] and item["exactChange"] and not item["correction"]


def verify(index):
    name,plan,earliest,lesson,template=setup(index)
    session=PRIVATE/(name+"-session")
    started,end=settled_session(session,earliest)
    sealed=load(ROOT/(name+"-paths.json"))
    require(sealed["registration"]==fingerprint(NAME+".json") and sealed["version"]==plan["version"] and
            sealed["index"]==index and not sealed["holdoutAuthorized"],"WRONG_PAIR")
    first=[]
    ids=set()
    checks={}
    records={}
    summaries={}
    with admitted(index) as policy:
        require(policy.version==plan["policyVersion"],"ACCOUNT_DRIFT")
        tape=load_window(STARTS[index])
        cash=report(reconcile(tape,policy,[]))
        require(not cash["events"] and all(D(cash[k])==0 for k in ("netPct","feePct","drawdownPct")),"CASH_DRIFT")
        for key,label in (("v0","original"),("v2","revised")):
            directory=PRIVATE/(name+"-"+key)
            stream=sealed[key]
            require(load(directory/"sealed.json")==stream,"UNSEALED_ARM")
            revision=lesson if key=="v2" else None
            refs,rc=conversation(PRIVATE/(name+"-"+key+"-ref"),stream["references"],plan,started,ids,
                tape,policy,"reference",template)
            finals,fc=conversation(directory,stream,plan,started,ids,tape,policy,"final",template,revision)
            result,record,details,last=verify_path(tape,policy,stream,refs,finals,[rc,fc],revision)
            require(last<=end,"PREMATURE_SEAL")
            first.append(refs[0].body["messages"][:2])
            if index==0:
                require(wire_hash(refs[0].body)==plan["initial"],"INITIAL_REQUEST_DRIFT")
            checks[key]=result
            records[label]=record
            summaries[label]=review_summary(result,details)
        require(first[0]==first[1] and records==load(session/"paths.json"),"CONTEXT_DRIFT")
    links=[c for c in checks["v2"]["linkedChanges"] if verified_change(c)]
    first_link=links[0]["decision"] if links else None
    seal(session/"analysis.json",dict(**summaries,firstLinked=first_link,cashNetPct=cash["netPct"]))
    delta={k:str(D(checks["v2"][k]["netPct"])-D(checks["v0"][k]["netPct"])) for k in ("base","conservative")}
    return dict(index=index,paths=fingerprint(name+"-paths.json"),analysis=digest((session/"analysis.json").read_bytes()),
        firstLinked=first_link,**checks,cash=cash,deltaPp=delta,holdoutAuthorized=False)


def disposition(answer,first):
    if answer["counterexample"] or answer["decision"]=="retire":
        return "retired"
    if answer["decision"]=="retain":
        if answer["supported"] and first is not None and answer["sourceDecision"]==first:
            return "verify"
        return "unsupported"
    require(answer["decision"]=="insufficient" and not answer["supported"],"CONFLICTING_VERDICT")
    return "insufficient"


def judge(index):
    name,plan,_,lesson,template=setup(index)
    checked=verify(index)
    result=load(ROOT/(name+"-result.json"))
    require(checked==load(ROOT/(name+"-check.json")) and result["check"]==fingerprint(name+"-check.json") and
            result["registration"]==fingerprint(NAME+".json") and result["index"]==index and
            result["version"]==plan["version"] and not result["holdoutAuthorized"],"UNVERIFIED_CLOSURE")
    session=PRIVATE/(name+"-session")
    started,end=settled_session(PRIVATE/(name+"-judge-session"),start_time(session,"finished"))
    records=load(session/"paths.json")
    analysis=load(session/"analysis.json")
    with admitted(index) as policy:
        tape=load_window(STARTS[index])
        answers,cost=conversation(PRIVATE/(name+"-judge"),result["review"],plan,started,set(),
                                  tape,policy,"review",template,lesson)
        require(1<=len(answers)<=2 and answers[-1].receipt==result["receipt"] and answers[-1].end<=end,
                "UNSEALED_REVIEW")
        for i,answer in enumerate(answers):
            correction=None if not i else dict(rejected=answers[0].text,
                instruction="Correct format or language only. No substantive change.")
            require(answer.packet["observedAt"]==tape.start+14400 and answer.packet["analysis"]==analysis
                    and all(answer.packet[k]==v for k,v in records.items()) and
                    answer.packet.get("correction")==correction,"UNVERIFIED_REVIEW_CONTEXT")
    raw=decode(answers[-1].text)
    require(set(raw)=={"claim","rationale","decision","counterexample","sourceDecision","supported"} and
            type(raw["counterexample"]) is bool and type(raw["supported"]) is bool and
            (raw["sourceDecision"] is None or type(raw["sourceDecision"]) is int),"VERDICT_FORMAT")
    answer={k:v for k,v in raw.items() if k not in ("claim","rationale")}
    status=disposition(answer,checked["firstLinked"])
    require(result["verdict"]==answer and result["disposition"]==status,"VERDICT_CHANGED")
    totals={k:v+sum(checked[arm]["confirmed"][k] for arm in ("v0","v2")) for k,v in cost.items()}
    return dict(index=index,registration=fingerprint(NAME+".json"),result=fingerprint(name+"-result.json"),
                check=fingerprint(name+"-check.json"),firstLinked=checked["firstLinked"],verdict=answer,
                disposition=status,confirmed=totals,holdoutAuthorized=False)


if __name__=="__main__":
    stage,num=sys.argv[1:]
    i=int(num)-1
    require(stage in ("paths","judge"),"INVALID_STAGE")
    result=verify(i) if stage=="paths" else judge(i)
    seal(ROOT/f"extension-{i+1}-{'check' if stage=='paths' else 'verdict'}.json",result)
    print(stage,num,result["firstLinked"],result.get("disposition"),result.get("confirmed"))
