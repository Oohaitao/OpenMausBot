"""Read-only check against frozen roads through all six development windows, including both stopped prefixes."""
from decimal import Decimal as D
from fractions import Fraction as F
import json

from current_score_check import confirmed_prefix
from guard import ROOT, PRIVATE, digest, iso, load, require, seal
from learning_exits import commands
from preflight import fingerprint, git
from replay import DEV, replay_guard, load_window
from settlement import reconcile, report
from trade_memory import point
from verify_plans import wire_hash


def published(name):
    require(fingerprint(name) == digest(git("show","origin/main:scripts/audit/p36/"+name)), "UNPUBLISHED")
    return load(ROOT/name)


def expected(run):
    """Use changes in independently reconciled cash and fees between flat checkpoints."""
    previous = run.marks[0]
    current = None
    result = []
    for event in run.events:
        if event.type == "entered":
            require(current is None, "MULTIPLE_ENTRIES")
            current = event
        if event.type != "exited":
            continue
        require(current is not None, "MISSING_ENTRY")
        mark = next(m for m in run.marks if m.at >= event.at and not m.qty and m.at > current.at)
        delta = mark.cash - previous.cash
        fee = mark.fees - previous.fees
        initial = run.marks[0].cash
        result.append(dict(side="long" if current.qty>0 else "short",
            openedAt=iso(current.at),closedAt=iso(event.at),reason=event.reason,
            netPct=F(delta)*100/F(initial),feePct=F(fee)*100/F(initial),
            outcome="profit" if delta>0 else "loss" if delta<0 else "flat"))
        current, previous = None, mark
    require(current is None and previous.cash==run.equity and previous.fees==run.fees, "UNCLOSED_FILLS")
    return result


def check_cutoff(p, run, rows):
    visible = p["replay"]["closedTrades"]
    through = p["n"]
    require(60<=through<=240 and p["summary"]["at"] == run.marks[through-1].at and
            D(p["replay"]["cash"]) == run.marks[through-1].cash, "CUTOFF_CASH")
    # A signed manual exit at t uses the next open. It is absent in the question at t.
    flat = [r for r in rows if r["closedAt"]<p["replay"]["at"] or
            (r["closedAt"]==p["replay"]["at"] and r["reason"] in ("stop","take"))]
    normalized = [r | dict(netPct=F(r["netPct"]),feePct=F(r["feePct"])) for r in visible]
    require(normalized==flat, "TRADE_FACTS_DRIFT")


def evidence(policy, index, name, arm=None):
    interrupted = index==4
    tape = load_window(DEV[index])
    directory = PRIVATE/(name+"-"+arm if arm else name)
    verification = name+("-prefix.json" if interrupted else "-check.json")
    source = published(verification)
    base = source[arm] if arm else source
    originals = {}
    for f in sorted(directory.glob("*.summary"),key=lambda x:load(x.with_suffix(".request"))["started"]):
        reply = load(f.with_suffix(".response"))["reply"]
        if reply.get("toolCalls"):
            continue
        receipt = load(f)["receipt"]
        require(receipt==wire_hash(reply) and receipt not in originals, "CHANGED_ANSWER")
        packet = json.loads(load(f.with_suffix(".request"))["body"]["messages"][1]["content"])
        if packet["stage"]=="development_trade":
            originals[receipt] = (reply["text"], packet["observedAt"])
    if interrupted:
        signed = confirmed_prefix(tape,policy,name,arm,source).commands
        trace = list(originals)
        proof = base["proof"]
        require(len(trace)==base["decisions"], "PREFIX_DRIFT")
    else:
        result = published(name+("-paths.json" if name.startswith("paired-") else "-result.json"))
        stream = result[arm] if arm else result
        signed = list(commands(directory,stream,tape.start,base))
        trace = [x["receipt"] for x in stream["trading"]["trace"]]
        proof = stream["trading"]["proof"]
    paths = reconcile(tape,policy,signed)
    require(interrupted or report(paths)==base["base"], "SETTLEMENT_CHANGED")
    rows = expected(paths[0])
    chain = []
    checks = []
    p = point(policy,index,chain)
    for receipt in trace:
        text, at = originals[receipt]
        require(p["id"] and p["summary"]["at"]==at, "OUT_OF_SEQUENCE")
        check_cutoff(p,paths[0],rows)
        checks.append([p["n"],p["replay"]["closedTrades"]])
        chain.append(dict(id=p["id"],at=at,text=text,receipt=receipt))
        p = point(policy,index,chain)
    require(p["summary"]["proof"]==proof and bool(p["id"])==interrupted and
            not p["summary"]["active"], "CHANGED_DECISIONS")
    check_cutoff(p,paths[0],rows)
    if not interrupted:
        review = point(policy,index,chain,"review")
        require(review.pop("closedTrades")==p["replay"]["closedTrades"] and
                wire_hash(review)==stream["trading"]["reviewDigest"], "REVIEW_DRIFT")
    return dict(path=directory.name,source=fingerprint(verification),decisions=len(chain),closed=len(rows),
                withTrades=sum(bool(x[1]) for x in checks),closedHistory=digest(checks),
                stoppedPrefix=interrupted,proof=proof)


def audit():
    results=[]
    with replay_guard(learning=True) as policy:
        closed = published("paired-2-closed.json")
        require(policy.version==closed["policyVersion"] and closed["holdoutAuthorized"] is False, "SCOPE")
        for i,name in enumerate(("learning-1","formation-2","paired-2-3","learning-pair-1-4",
                                 "learning-pair-1-5","paired-2-6")):
            for arm in ([None] if i<2 else ["v0","v2"]):
                results.append(evidence(policy,i,name,arm))
    return dict(row="P3.6-10",scope="Input regression only. No replay of inference or change to sealed answers.",
                policyVersion=policy.version,files={k:fingerprint(k) for k in ("trade_memory.py","memory_audit.py")},
                paths=results,totals={k:sum(x[k] for x in results) for k in ("decisions","closed","withTrades")},
                newCalls=0,holdoutAuthorized=False,independentScore=None)


if __name__=="__main__":
    data=audit()
    seal(ROOT/"memory-facts.json",data)
    print(data["totals"])
