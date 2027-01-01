"""Deterministic settlement of already sealed instructions. No model or order client."""
from decimal import Decimal as D, localcontext
from fractions import Fraction as F

from guard import digest, require
from plans import CASH, SLIPS, Session, check_plan, price
from settlement_types import Event, Mark, Result
from settlement_ref import calculate


def settle(tape,policy,commands,equity,slip,favorable):
    book=Session(tape,policy,equity=equity,slip=slip)
    seen,versions={},set()
    fees=D(0)
    peak,dd=equity,F(0)
    events,marks=[],[]
    for bar in tape.rows:
        at=bar.t
        book.now=at
        manual=None
        for cmd in (c for c in commands if c["at"]==at):
            key=cmd["receipt"]
            if key in seen:
                require(seen[key]==digest(cmd),"RECEIPT_CONFLICT")
                continue
            seen[key]=digest(cmd)
            version=cmd["version"]
            kind=cmd["action"]
            active=book.pending or book.position
            if cmd.get("signed") is not True:
                events.append(Event("blocked",version,at,"unsigned"))
                continue
            if ((kind=="submit" and active) or (kind!="submit" and
                    (not active or active["version"]!=cmd.get("replaces",version))) or
                    (kind in ("exit","protect","add","reduce") and not book.position) or
                    (kind in ("cancel","replace") and not book.pending)):
                events.append(Event("inactive",version,at,"stale"))
                continue
            if kind in ("submit","replace"):
                require(version not in versions,"DUPLICATE_VERSION")
                versions.add(version)
                policy.check_current()
                try:
                    p=dict(**check_plan(cmd["plan"],at,book.end),version=version,receipt=key)
                    book.examine(p,p["worst"],"submit")
                except ValueError as e:
                    events.append(Event("blocked",version,at,str(e)))
                    continue
                if book.pending:
                    events.append(Event("replaced",book.pending["version"],at))
                book.pending=p
                events.append(Event("submitted",version,at))
            elif kind=="cancel":
                book.pending=None
                events.append(Event("cancelled",version,at))
            elif kind=="exit":
                manual=key
            elif kind in ("add","reduce"):
                require(at<active["exit"],"RESIZE_UNAVAILABLE")
                book.version=version
                before=active["qty"]
                try:
                    book.resize(cmd,key)
                except ValueError as err:
                    if str(err) not in ("ACCOUNT_MARGIN_LIMIT","INSUFFICIENT_MARGIN","ACCOUNT_STOP_RISK_LIMIT"):
                        raise
                    events.append(Event("blocked",version,at,str(err)))
                    continue
                change=book.events[-1]
                if change["type"]=="not_filled":
                    events.append(Event("not_filled",version,at,change["reason"]))
                else:
                    fees+=change["fee"]
                    events.append(Event(change["type"],book.version,at,"",active["qty"]-before,
                                        change["price"],change["fee"]))
            elif kind=="protect":
                new=price(cmd["stop"])
                direction=active["direction"]
                require((new-active["stop"])*direction>0 and
                        (tape.rows[(at-tape.start)//60-1].close-new)*direction>0,"BAD_PROTECTION")
                active["stop"]=new
                events.append(Event("protected",version,at,price=new))
            else:
                require(kind=="hold","UNRECOGNIZED_SIGNED_INSTRUCTION")
        if book.pending and book.pending["trigger"] is None:
            p=book.pending
            book.enter(bar)
            last=book.events[-1]
            if book.position:
                events.append(Event("entered",p["version"],at,"",p["qty"],last["entry"],last["fee"]))
                fees+=last["fee"]
            else:
                events.append(Event("not_filled",p["version"],at,last["reason"]))
        if book.position:
            p=book.position
            book.favorable=p["version"] in favorable
            book.close(bar,manual)
            if not book.position:
                last=book.events[-1]
                fees+=last["fee"]
                events.append(Event("exited",p["version"],last["at"],last["reason"],-p["qty"],
                                    last["price"],last["fee"],last["ambiguous"]))
        book.now+=60
        p=book.pending
        if p:
            if book.now>=p["expires"]:
                events.append(Event("expired",p["version"],book.now))
                book.pending=None
            elif p["trigger"].fires(bar):
                policy.check_current()
                book.examine(p,p["worst"],"trigger")
                events.append(Event("triggered",p["version"],book.now))
                p["trigger"]=None
        held=book.position or {}
        qty=held.get("qty",0)
        entry=held.get("entry",0)
        value=book.cash+qty*(bar.close-entry)
        peak=max(peak,value)
        dd=max(dd,F(peak-value)/F(peak))
        marks.append(Mark(book.now,book.cash,qty,entry,held.get("stop",0),held.get("take") or 0,fees,value))
    require(not book.position and not book.pending and len(seen)==len({x["receipt"] for x in commands}),
            "UNRESOLVED_OR_OUTSIDE_CLOCK")
    return Result(events,marks,book.cash,fees,dd)


def reconcile(tape,policy,commands,*,equity=CASH,slip=SLIPS[0]):
    require(all(type(x["at"]) is int and tape.start+3600<=x["at"]<tape.start+14400
                and x["at"]%60==0 and type(x["version"]) is int and x["version"]>0
                and len(x["receipt"])==64 for x in commands),"COMMAND_OUTSIDE_WINDOW")
    require([x["at"] for x in commands]==sorted(x["at"] for x in commands),"OUT_OF_ORDER")
    paths=[]
    visited=set()
    queue=[frozenset()]
    while queue:
        choices=queue.pop()
        if choices in visited:
            continue
        visited.add(choices)
        run=settle(tape,policy,commands,equity,slip,choices)
        other=calculate(tape,policy,commands,equity,slip,choices)
        require(run.events==other.events,"EVENT_OR_FEE_DISAGREEMENT")
        require(run.marks==other.marks,"HOLDING_OR_EQUITY_DISAGREEMENT")
        require(run==other,"TOTAL_OR_DRAWDOWN_DISAGREEMENT")
        paths.append(run)
        for e in run.events:
            if e.ambiguous and e.version not in choices:
                queue.append(choices|{e.version})
    return paths


def percent(ratio):
    with localcontext() as ctx:
        ctx.prec=38
        ratio=F(ratio)
        return format(D(ratio.numerator)*100/D(ratio.denominator),"f")


def report(paths,equity=CASH):
    r=paths[0]
    def pct(v):
        return percent(F(v-equity)/F(equity))
    return dict(netPct=pct(r.equity),drawdownPct=percent(r.drawdown),feePct=percent(F(r.fees)/F(equity)),
                lowerPct=pct(min(x.equity for x in paths)),upperPct=pct(max(x.equity for x in paths)),
                ambiguous=sum(e.ambiguous for e in r.events),fills=sum(e.type=="entered" for e in r.events),
                paths=len(paths),minutes=len(r.marks),equityAndInventory=digest([list(map(str,m)) for m in r.marks]),
                events=[dict(type=e.type,at=e.at,version=e.version,reason=e.reason,ambiguous=e.ambiguous,
                        proof=digest(list(map(str,e)))) for e in r.events])


def outcome(autonomous,early,wait,failed=False):
    if failed:
        return "unresolved","system_failure"
    action="wrong_action" if autonomous<0 else "positive_action" if autonomous>0 else "flat"
    if wait==early:
        return "equal",action
    return ("effective_wait" if wait>early else "missed_gain" if early>0 else "costly_wait"),action


def run_cases(tape,policy):
    from execution_cases import examples
    return {k:report(reconcile(tape,policy,commands)) for k,commands in examples(tape).items()}
