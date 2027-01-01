"""Post-seal attribution only. Keep the signed protection and time exit; never feed this back."""
import sys

from decision import parse
from guard import PRIVATE, ROOT, load, require, seal, digest
from learning_pair_verify import PAIR
from plans import CASH, SLIPS
from replay import replay_guard, DEV, load_window
from settlement import reconcile, report
from verify_plans import wire_hash


def commands(directory,stream,start,verified):
    resized={e["at"] for e in verified["base"]["events"] if e["type"] in ("added","reduced")}
    receipts={}
    for f in directory.glob("*.response"):
        reply=load(f)["reply"]
        receipts[wire_hash(reply)]=reply
    version=0
    for trace in stream["trading"]["trace"]:
        answer=parse(receipts[trace["receipt"]]["text"])
        require(answer["action"]==trace["action"],"UNSIGNED_CHANGE")
        if not answer.get("signed"):
            continue
        command={k:v for k,v in answer.items() if k not in ("thesis","counter","claim","next")}
        if "plan" in command:
            if "version" in command:
                command["replaces"]=command["version"]
            version+=1
            command["version"]=version
        elif command["action"] in ("reduce","add"):
            require(command["version"]==version,"INCORRECT_VERSION")
            if start+trace["n"]*60 in resized:
                version+=1
        yield dict(**command,at=start+trace["n"]*60,receipt=trace["receipt"])


def compare_exits(tape,policy,signed,verified):
    measured=[]
    for slip,k in zip(SLIPS,("base","conservative"),strict=True):
        paths=reconcile(tape,policy,signed,slip=slip)
        require(report(paths)==verified[k],"UNVERIFIED_ACCOUNT_PATH")
        run=paths[0]
        opened=None
        for event in run.events:
            if event.type=="entered":
                opened=event.at
            elif event.type=="exited":
                require(opened is not None,"EXIT_NOT_LINKED")
                if event.reason=="exit":
                    # The alternative is exactly the last standing signed plan,
                    # without this discretionary exit or any subsequent decision.
                    prefix=[c for c in signed if c["at"]<event.at]
                    other=reconcile(tape,policy,prefix,slip=slip)
                    for path in other:
                        require(path.marks[:(event.at-tape.start)//60]==run.marks[:(event.at-tape.start)//60]
                                and path.events[-1].type=="exited" and path.events[-1].reason!="exit",
                                "ALTERNATIVE_DRIFT")
                    settled=run.marks[(event.at-tape.start)//60].cash
                    measured.append(dict(cost=k,minutes=(event.at-opened)//60,
                        protectedExit=other[0].events[-1].reason,paths=len(other),
                        holdMinusExitPp=str((other[0].equity-settled)*100/CASH),
                        upperPp=str((max(x.equity for x in other)-settled)*100/CASH)))
                opened=None
        require(opened is None,"UNSETTLED")
    return measured


def audit(index):
    require(index in (3,4,5),"DEVELOPMENT_ONLY")
    name=f"{PAIR}-{index+1}"
    result=load(ROOT/(name+"-result.json"))
    verified=load(ROOT/(name+"-check.json"))
    require(verified["result"]==digest((ROOT/(name+"-result.json")).read_bytes()),"NOT_VERIFIED")
    with replay_guard(learning=True) as policy:
        tape=load_window(DEV[index])
        outcomes={}
        for arm in ("v0","v2"):
            signed=list(commands(PRIVATE/(name+"-"+arm),result[arm],tape.start,verified[arm]))
            outcomes[arm]=compare_exits(tape,policy,signed,verified[arm])
    return dict(index=index,verified=verified["result"],scope="All discretionary exits separately against prior signed protection and deadline. Do not add path differences or feed back.",**outcomes)


if __name__=="__main__":
    i=int(sys.argv[1])
    evidence=audit(i)
    seal(ROOT/f"{PAIR}-{i+1}-exits.json",evidence)
    print(evidence["v0"],evidence["v2"])
