"""Verification of the new development series. No independent prices or outbound calls."""
import sys
from datetime import datetime
from decimal import Decimal as D

from formation_verify import registered, verify as source_check
from guard import load, ROOT, PRIVATE, digest, require, seal, stamp
from learning import point
from paired_path import verify_arm, review_evidence
from paired_receipts import conversation, static, decode
from preflight import fingerprint
from replay import replay_guard, DEV, load_window
from settlement import reconcile,report
from verify_plans import wire_hash


NAME="paired-2"


def selection(index):
    require(type(index) is int and index in (2,5),"DEVELOPMENT_ONLY")
    plan,started=registered(NAME)
    require(plan["indices"]==[2,5] and plan["source"]=="formation-2" and plan["field"]=="next"
            and [stamp(t) for t in plan["windows"]]==[DEV[i] for i in (2,5)] and DEV[1]+14400<=DEV[index],
            "DEVELOPMENT_SCOPE")
    if index==5:
        prior=load(ROOT/"paired-2-3-verdict.json")
        require(prior["disposition"]=="insufficient" and not prior["holdoutAuthorized"]
                and prior["result"]==fingerprint("paired-2-3-result.json")
                and prior["check"]==fingerprint("paired-2-3-check.json"),"PREMATURE_CONTINUATION")
        started=max(started,start_time(PRIVATE/"paired-2-3-judge-session","finished"))
    key=f"{NAME}-{index+1}"
    source=load(ROOT/"formation-2-check.json")["source"]
    proof=load(PRIVATE/"formation-2"/"review.json")
    require(plan["version"]==source["version"]==proof["choice"]["version"]==wire_hash(proof["choice"]["lesson"])
            and source["decision"]==plan["sourceDecision"]==proof["choice"]["source"] and
            source["field"]==plan["field"],"INVALID_VERSION")
    template=static(load(PRIVATE/"formation-2"/"form-0-0.request")["body"])[0]
    return key,plan,started,proof["choice"]["lesson"],template


def start_time(directory,name):
    return round(datetime.fromisoformat(load(directory/(name+".json"))["at"]).timestamp()*1000)


def settled_session(directory,earliest):
    start=start_time(directory,"started")
    end=start_time(directory,"finished")
    require(earliest<=start<=end and not (directory/"stopped.json").exists(),"SESSION_ORDER")
    return start,end


def arm(key,arm,path,tape,policy,plan,started,ids,template,amendment,index):
    require(path==load(PRIVATE/(key+"-"+arm)/"sealed.json"),"ARM_DRIFT")
    refs,rc=conversation(PRIVATE/(key+"-"+arm+"-ref"),path["references"],plan,started,ids,tape,policy,
                         "reference",template)
    finals,fc=conversation(PRIVATE/(key+"-"+arm),path,plan,started,ids,tape,policy,"final",template,amendment)
    def compute(chain,stage):
        return point(policy,index,chain,stage)
    result,review,_,last=verify_arm(path,tape,policy,compute,refs,finals,[rc,fc],amendment)
    return result,review,last,refs[0].body["messages"][:2],[(x,y) for x,y in zip(refs,path["links"],strict=True)]


def verify(index):
    key,plan,earliest,lesson,template=selection(index)
    require(source_check(1)==load(ROOT/"formation-2-check.json"),"SOURCE")
    sealed=load(ROOT/(key+"-paths.json"))
    session=PRIVATE/(key+"-session")
    started,end=settled_session(session,earliest)
    require(not sealed["holdoutAuthorized"] and sealed["index"]==index and sealed["registration"]==
            fingerprint(NAME+".json") and sealed["version"]==plan["version"],"SEALED_RUN")
    ids=set()
    outcomes={}
    records={}
    first=[]
    for_review={}
    with replay_guard(learning=True) as policy:
        require(policy.version==plan["policyVersion"],"RISK_CHANGED")
        tape=load_window(DEV[index])
        cash=report(reconcile(tape,policy,[]))
        require(not cash["events"] and all(D(cash[k])==0 for k in ("netPct","drawdownPct","feePct")),"CASH")
        for who,label in (("v0","original"),("v2","revised")):
            verified,record,last,initial,refs=arm(key,who,sealed[who],tape,policy,plan,started,ids,template,
                                                lesson if who=="v2" else None,index)
            require(last<=end,"UNSEALED_ARM")
            outcomes[who]=verified
            records[label]=record
            first.append(initial)
            for_review[label]=review_evidence(verified)
            for_review[label]["references"]=[dict(decision=i,status=link["status"],choice=decode(ref.text))
                for i,(ref,link) in enumerate(refs,1) if link["changed"] or link["status"] not in ("absent","inapplicable")]
        require(records==load(session/"paths.json") and first[0]==first[1],"REQUEST_OR_CLOSING_RECORD")
    first_link=next((c["decision"] for c in outcomes["v2"]["linkedChanges"] if c["valid"]),None)
    analysis=dict(**for_review,firstLinked=first_link,cashNetPct=cash["netPct"])
    seal(session/"analysis.json",analysis)
    diff={c:str(D(outcomes["v2"][c]["netPct"])-D(outcomes["v0"][c]["netPct"])) for c in ("base","conservative")}
    return dict(index=index,paths=fingerprint(key+"-paths.json"),analysis=digest((session/"analysis.json").read_bytes()),
        firstLinked=first_link,**outcomes,cash=cash,deltaPp=diff,holdoutAuthorized=False)


def judge(index):
    key,plan,_,lesson,template=selection(index)
    session=PRIVATE/(key+"-session")
    checked=load(ROOT/(key+"-check.json"))
    result=load(ROOT/(key+"-result.json"))
    require(checked==verify(index) and result["check"]==fingerprint(key+"-check.json") and
            result["registration"]==fingerprint(NAME+".json") and not result["holdoutAuthorized"] and
            plan["version"]==result["version"] and result["index"]==index,"INCOMPLETE_VERIFICATION")
    started,end=settled_session(PRIVATE/(key+"-judge-session"),start_time(session,"finished"))
    analysis=load(session/"analysis.json")
    records=load(session/"paths.json")
    with replay_guard(learning=True) as policy:
        require(plan["policyVersion"]==policy.version,"RISK_CHANGED")
        tape=load_window(DEV[index])
        answers,rc=conversation(PRIVATE/(key+"-judge"),result["review"],plan,started,set(),tape,policy,
                                "review",template,lesson)
        require(1<=len(answers)<=2 and answers[-1].end<=end and answers[-1].receipt==result["receipt"],
                "REVIEW_CALLS")
        for i,a in enumerate(answers):
            correction=None if not i else dict(rejected=answers[0].text,
                instruction="Correct format or language only. No substantive change.")
            require(a.packet["observedAt"]==tape.start+14400 and a.packet["analysis"]==analysis and
                    all(a.packet[k]==v for k,v in records.items()) and a.packet.get("correction")==correction,
                    "REVIEW_INPUT")
    raw=decode(answers[-1].text)
    require(set(raw)=={"claim","rationale","decision","supported","counterexample","sourceDecision"}
            and raw["decision"] in ("retain","retire","insufficient") and type(raw["supported"]) is bool
            and type(raw["counterexample"]) is bool,"REVIEW_SCHEMA")
    decision={k:v for k,v in raw.items() if k not in ("claim","rationale")}
    status="insufficient"
    if decision["counterexample"] or decision["decision"]=="retire":
        status="retired"
    elif decision["decision"]=="retain":
        supported=(decision["supported"] and checked["firstLinked"] is not None
                   and decision["sourceDecision"]==checked["firstLinked"])
        status="verify" if supported else "unsupported"
    require(result["verdict"]==decision and result["disposition"]==status,"DECISION_DRIFT")
    totals={k:v+sum(checked[arm]["confirmed"][k] for arm in ("v0","v2")) for k,v in rc.items()}
    return dict(index=index,result=fingerprint(key+"-result.json"),check=fingerprint(key+"-check.json"),
                verdict=decision,disposition=status,firstLinked=checked["firstLinked"],confirmed=totals,
                holdoutAuthorized=False)


if __name__=="__main__":
    mode,idx=sys.argv[1:]
    i=int(idx)
    require(mode in ("check","verdict"),"UNKNOWN_MODE")
    evidence=verify(i) if mode=="check" else judge(i)
    seal(ROOT/f"{NAME}-{i+1}-{mode}.json",evidence)
    if mode=="check":
        for who in ("v0","v2"):
            stream=evidence[who]
            print(who,stream["actions"],stream["status"],stream["base"]["netPct"],
                  stream["conservative"]["netPct"],stream["confirmed"])
        print("First linked decision",evidence["firstLinked"])
    else:
        print(evidence["disposition"],evidence["confirmed"])
