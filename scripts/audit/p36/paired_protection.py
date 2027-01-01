"""One change at a time against the standing signed instructions, no later decisions."""
from guard import PRIVATE, ROOT, load, require, seal
from learning_exits import commands
from plans import CASH, SLIPS
from preflight import fingerprint
from replay import DEV, load_window, replay_guard
from settlement import reconcile, report


def compare(tape,policy,signed,verified):
    comparisons=[]
    for cost,slip in zip(("base","conservative"),SLIPS,strict=True):
        require(report(reconcile(tape,policy,signed,slip=slip))==verified[cost],"UNCHECKED_PATH")
        for i,c in enumerate(signed):
            if c["action"] not in ("protect","exit"):
                continue
            a=reconcile(tape,policy,signed[:i],slip=slip)
            b=reconcile(tape,policy,signed[:i+1],slip=slip)
            n=(c["at"]-tape.start)//60
            require(all(run.marks[:n]==a[0].marks[:n] for run in a+b),"DIFFERENT_PRIOR_HOLDINGS")
            if not a[0].marks[n-1].qty:
                comparisons.append(dict(cost=cost,minute=n,action=c["action"],status="no_position"))
                continue
            require(all(run.events[-1].type=="exited" for run in a+b),"UNSETTLED")
            def finish(paths):
                return dict(minute=(paths[0].events[-1].at-tape.start)//60,reason=paths[0].events[-1].reason,
                            bounds=len(paths))
            delta=(b[0].equity-a[0].equity)*100/CASH
            if c["action"]=="exit":
                require(b[0].events[-1].reason=="exit" and b[0].events[-1].at==c["at"],"EXIT_NOT_EXECUTED")
            comparisons.append(dict(cost=cost,minute=n,action=c["action"],status="closed",
                 prior=finish(a),chosen=finish(b),chosenMinusPriorPp=str(delta)))
    return comparisons


def audit():
    windows=[]
    with replay_guard(learning=True) as policy:
        for i in (2,5):
            key=f"paired-2-{i+1}"
            c=load(ROOT/(key+"-check.json"))
            require(c["paths"]==fingerprint(key+"-paths.json"),"CHANGED_PATH")
            result=load(ROOT/(key+"-paths.json"))
            tape=load_window(DEV[i])
            rows={}
            for arm in ("v0","v2"):
                signed=list(commands(PRIVATE/(key+"-"+arm),result[arm],tape.start,c[arm]))
                rows[arm]=compare(tape,policy,signed,c[arm])
            windows.append(dict(window=i+1,check=fingerprint(key+"-check.json"),**rows))
    return dict(scope="After review only. All protective changes and discretionary exits independently. "
                      "Do not add these comparisons or assume the later trading path is available.",
                windows=windows,holdoutAuthorized=False)


if __name__=="__main__":
    evidence=audit()
    seal(ROOT/"paired-2-protection.json",evidence)
    print([(w["window"],len(w["v0"]),len(w["v2"])) for w in evidence["windows"]])
