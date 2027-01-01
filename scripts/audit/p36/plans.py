"""In-process historical arithmetic. No execution, persistence or strategy."""
import re
from decimal import Decimal as D

from guard import ROOT, digest, load, require, stamp
from replay import ACTIVE, Alarm, LENGTH, Tape
from investment.replay_risk import ReplayRisk

require(digest((ROOT/"contract.json").read_bytes()) ==
        "f31866f267ab44e40c4b3e99691af2a1f376db68d26c7bb1af801eca9ffdc76a", "INSTRUMENT_RULES_CHANGED")
TERMS = {k:D(v) for k,v in load(ROOT/"contract.json")["filters"].items()}
FEE = D("0.0005")
SLIPS = (D("0.0004"), D("0.0017"))
CASH = D(10000)


def number(s, *, signed=False):
    require(type(s) is str and re.fullmatch(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?",s)
            and len(s) <= 24 and (signed or D(s) > 0), "EXPECTED_DECIMAL_STRING")
    return D(s)


def price(s):
    p = number(s)
    require(p % TERMS["tick_size"] == 0, "INVALID_PRICE_TICK")
    return p


def minute(s, now, last):
    require(type(s) is str and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:00Z",s), "EXPECTED_UTC_MINUTE")
    try:
        t = stamp(s)
    except ValueError:
        raise ValueError("EXPECTED_UTC_MINUTE") from None
    require(now < t <= last, "OUTSIDE_DEADLINE")
    return t


def condition(obj, now, due):
    require(type(obj) is dict and set(obj) == {"field","op","value"}, "INVALID_CONDITION")
    field,op,value = obj["field"],obj["op"],obj["value"]
    if field in ("close","high","low"):
        price(value)
    else:
        require(number(value,signed=True) >= 0 or field=="delta", "NEGATIVE_VOLUME")
    gate = Alarm(due,field,op,value)
    gate.validate(now,due)
    return gate


def check_plan(obj, now, end):
    require(type(obj) is dict and set(obj)-{"take"}=={"side","quantity","worst","stop","trigger","expires","exit"},
            "EXPECTED_COMPLETE_PLAN")
    require(obj["side"] in ("long","short"), "INVALID_SIDE")
    qty = number(obj["quantity"])
    require(qty >= TERMS["min_qty"] and qty % TERMS["step_size"] == 0, "INVALID_QUANTITY_STEP")
    direction = 1 if obj["side"]=="long" else -1
    exit_at = minute(obj["exit"], now, end-60)
    expires = minute(obj["expires"], now, exit_at)
    trigger = None if obj["trigger"]=="next_open" else condition(obj["trigger"],now,expires)
    return dict(direction=direction,qty=direction*qty,trigger=trigger,expires=expires,exit=exit_at,
                take=price(obj["take"]) if obj.get("take") is not None else None,
                worst=price(obj["worst"]),stop=price(obj["stop"]))


def adverse(p, direction, slip):
    return p * (1 + direction * slip)


def export(obj):
    if type(obj) is D:
        return format(obj,"f")
    if type(obj) is Alarm:
        return dict(field=obj.field,op=obj.op,value=obj.threshold)
    if type(obj) is dict:
        return {k: export(v) for k,v in obj.items()}
    if type(obj) in (tuple,list):
        return [export(v) for v in obj]
    return obj


class Session:
    """One product and one reserved or held position. Time is blocked at each decision."""
    def __init__(self, tape, policy, mode="projection", *, equity=CASH, slip=SLIPS[0], favorable=False):
        require(ACTIVE.get() and type(tape) is Tape and len(tape.rows)==240, "FULL_LOCKED_TAPE_REQUIRED")
        require(type(policy) is ReplayRisk and type(equity) is D and equity>0, "CURRENT_ACCOUNT_REQUIRED")
        require(mode in ("projection","observation") and slip in SLIPS and type(favorable) is bool, "BAD_MODE")
        policy.check_current()
        self.tape,self.policy,self.mode = tape,policy,mode
        self.slip,self.favorable = slip,favorable
        self.now,self.end = tape.start+3600,tape.start+LENGTH
        self.cash = equity
        self.pending = self.position = None
        self.checks, self.events, self.decisions, self.marks = [],[],{},[]
        self.version = 0
        self.event = self.wake("warmup")

    def wake(self, kind):
        key = digest([self.mode,self.tape.start,self.now,kind,list(self.decisions.items())])
        return dict(id=key,at=self.now,kind=kind)

    def record(self, kind, at, p, **data):
        self.events.append(dict(type=kind,at=at,version=p["version"],signedBy=p["receipt"],**data))

    def examine(self, p, value, phase):
        require(abs(p["qty"])*value >= TERMS["min_notional"], "BELOW_MIN_NOTIONAL")
        self.policy.check_entry(equity=self.cash,held=D(0),target=p["qty"],price=value,
                                stop=p["stop"],take=p["take"],fee=FEE)
        self.checks.append(dict(phase=phase,at=self.now,version=p["version"],price=value,
                                equity=self.cash,limits=self.policy.version))

    def decide(self, key, obj, receipt):
        require(type(obj) is dict and type(receipt) is str and receipt.strip(), "ANSWER_REQUIRED")
        identity = digest([obj,receipt])
        if key in self.decisions:
            require(self.decisions[key]==identity, "RECEIPT_CONFLICT")
            return False
        require(ACTIVE.get() and self.event and key==self.event["id"], "NOT_CURRENT_EVENT")
        base = {"action","thesis","counter","claim"}
        require(all(type(obj.get(k)) is str and obj[k].strip() for k in base), "REASON_AND_COUNTER_REQUIRED")
        kind = obj["action"]
        require(kind in ("observe","pass","wait","submit","replace","cancel","exit","protect","hold","add","reduce"),"UNKNOWN_ACTION")
        last = self.end-60
        alarm = None
        if "next" in obj:
            nxt = obj["next"]
            require(type(nxt) is dict and "at" in nxt,"EXPECTED_NEXT_DEADLINE")
            due = minute(nxt["at"],self.now,last)
            alarm = Alarm(due) if len(nxt)==1 else condition({k:v for k,v in nxt.items() if k!="at"},self.now,due)
            base.add("next")
        current = self.pending or self.position
        if kind in ("observe","pass","wait"):
            require(not current, "MANAGE_ACTIVE_VERSION_FIRST")
            if kind=="wait":
                require(alarm and all(type(obj.get(k)) is str and obj[k].strip() for k in ("information","costOfActing")),
                        "WAIT_REQUIRES_INFORMATION_AND_COST_OF_ACTING_NOW")
                base.update(("information","costOfActing"))
            else:
                require(not alarm, "TERMINAL_HAS_NO_WAKE")
        else:
            require(self.mode=="projection" and obj.get("signed") is True, "SIGNED_PROJECTION_ONLY")
            base.add("signed")
            if kind=="submit":
                require(not current and self.now<last,"NOT_FLAT_OR_TOO_LATE")
            else:
                require(current and type(obj.get("version")) is int and obj["version"]==current["version"],
                        "CURRENT_VERSION_REQUIRED")
                require(self.position if kind in ("exit","protect","add","reduce") else self.pending if kind in ("replace","cancel") else True,
                        "WRONG_PLAN_STATE")
                base.add("version")
            if kind in ("submit","replace"):
                base.add("plan")
            elif kind in ("add","reduce"):
                require(not alarm and self.now < current["exit"], "RESIZE_UNAVAILABLE")
                base.add("quantity")
                if kind=="add":
                    base.update(("stop","worst"))
            elif kind=="protect":
                base.add("stop")
            elif kind in ("cancel","exit"):
                require(not alarm, "TERMINAL_HAS_NO_WAKE")
        require(set(obj)==base, "UNEXPECTED_OR_MISSING_FIELD")
        if kind in ("submit","replace"):
            p = dict(**check_plan(obj["plan"],self.now,self.end),version=self.version+1,receipt=receipt)
            self.policy.check_current()
            self.examine(p,p["worst"],"submit")
            if self.pending:
                self.record("replaced",self.now,self.pending,by=receipt)
            self.version += 1
            self.pending = p
            self.record("submitted",self.now,p,plan=p.copy())
        elif kind in ("add","reduce"):
            self.resize(obj,receipt)
        elif kind=="cancel":
            self.record("cancelled",self.now,self.pending,by=receipt)
            self.pending = None
        elif kind=="protect":
            stop = price(obj["stop"])
            direction = current["direction"]
            require((stop-current["stop"])*direction>0, "CANNOT_WIDEN_OR_REPEAT_STOP")
            last_close = self.tape.rows[(self.now-self.tape.start)//60-1].close
            require((last_close-stop)*direction>0, "STOP_DIRECTION_INVALID")
            current["stop"] = stop
            self.record("protected",self.now,current,stop=stop,by=receipt)
        self.decisions[key] = identity
        self.event = None
        if kind in ("add","reduce"):
            self.advance(Alarm(self.now+60))
        elif kind=="cancel":
            self.event = self.wake("cancelled")
        elif kind not in ("pass","observe"):
            self.advance(alarm,receipt if kind=="exit" else None)
        return True

    def resize(self,obj,receipt):
        """Execute a signed change at the next open. Gap protection takes priority."""
        p = self.position
        bar = self.tape.rows[(self.now-self.tape.start)//60]
        sign, held = p["direction"], p["qty"]
        qty = number(obj["quantity"])
        require(qty >= TERMS["min_qty"] and qty % TERMS["step_size"] == 0, "INVALID_QUANTITY_STEP")
        add = obj["action"]=="add"
        self.policy.check_current()
        def check(value):
            equity = self.cash + held*(value-p["entry"])
            self.policy.check_entry(equity=equity,held=held,target=held+sign*qty,price=value,
                                    stop=stop,take=p["take"],fee=FEE)
            require(qty*value >= TERMS["min_notional"], "BELOW_MIN_NOTIONAL")
            require((abs(held)+qty)*value/self.policy.limits.max_leverage+qty*value*FEE<=equity,
                    "INSUFFICIENT_MARGIN")
        if add:
            stop,worst = price(obj["stop"]),price(obj["worst"])
            require((stop-p["stop"])*sign>=0,"CANNOT_WIDEN_STOP")
            check(worst)
        else:
            require(abs(held)-qty>=TERMS["min_qty"],"INVALID_REDUCTION")
        value = adverse(bar.open,sign if add else -sign,self.slip)
        if ((bar.open-p["stop"])*sign<=0 or
                p["take"] is not None and (bar.open-p["take"])*sign>=0):
            self.record("not_filled",bar.t,p,reason="gap_protection",by=receipt)
            return
        fee = qty*value*FEE
        if add:
            try:
                require((value-worst)*sign<=0,"worst_price")
                check(value)
            except ValueError as error:
                self.record("not_filled",bar.t,p,reason=str(error),by=receipt)
                return
            original=p["entry"]
            p["entry"]=(abs(held)*p["entry"]+qty*value)/(abs(held)+qty)
            p["stop"]=stop
            self.checks.extend(dict(phase=phase,at=self.now,version=self.version+1,price=px,
                equity=self.cash+held*(px-old),limits=self.policy.version)
                for phase,px,old in (("add_submit",worst,original),("add_fill",value,original)))
        else:
            self.cash += sign*qty*(value-p["entry"])
        self.cash -= fee
        self.version += 1
        p.update(qty=held+sign*qty*(1 if add else -1),version=self.version,receipt=receipt)
        self.record("added" if add else "reduced",bar.t,p,quantity=qty,price=value,fee=fee)

    def enter(self, bar):
        p = self.pending
        self.pending = None
        value = adverse(bar.open,p["direction"],self.slip)
        self.policy.check_current()
        try:
            require(self.now < p["expires"], "expired")
            require((value-p["worst"])*p["direction"]<=0, "worst_price")
            self.examine(p,value,"fill")
        except ValueError as e:
            self.record("not_filled",bar.t,p,reason=str(e))
            return
        fee = abs(p["qty"])*value*FEE
        self.cash -= fee
        self.position = dict(**p,entry=value,opened=bar.t)
        self.record("entered",bar.t,p,entry=value,fee=fee)

    def close(self, bar, manual):
        p = self.position
        sign,stop,take = p["direction"],p["stop"],p["take"]
        low,high = (bar.low,bar.high) if sign>0 else (bar.high,bar.low)
        hit_stop = (low-stop)*sign<=0
        hit_take = take is not None and (high-take)*sign>=0
        ambiguous = False
        at = bar.t
        if (bar.open-stop)*sign<=0:
            price_out,reason = bar.open,"gap_stop"
        elif take is not None and (bar.open-take)*sign>=0:
            price_out,reason = take,"gap_take"
        elif manual or bar.t>=p["exit"]:
            price_out,reason = bar.open,"exit" if manual else "time"
        elif hit_stop or hit_take:
            ambiguous = hit_stop and hit_take
            use_stop = hit_stop and not (ambiguous and self.favorable)
            price_out,reason = (stop,"stop") if use_stop else (take,"take")
            at += 60
        else:
            return
        value = adverse(price_out,-sign,self.slip)
        fee = abs(p["qty"])*value*FEE
        self.cash += p["qty"]*(value-p["entry"])-fee
        self.record("exited",at,p,price=value,fee=fee,reason=reason,ambiguous=ambiguous,by=manual)
        self.position = None

    def advance(self, alarm, manual=None):
        while self.now<self.end:
            bar = self.tape.rows[(self.now-self.tape.start)//60]
            require(bar.t==self.now,"MISSING_MINUTE")
            start = len(self.events)
            if self.pending and self.pending["trigger"] is None:
                self.enter(bar)
            if self.position:
                self.close(bar,manual)
            self.now += 60
            p = self.position
            equity = self.cash + (p["qty"]*(bar.close-p["entry"]) if p else D(0))
            self.marks.append((self.now,equity))
            if self.pending:
                p = self.pending
                if self.now >= p["expires"]:
                    self.record("expired",self.now,p)
                    self.pending = None
                elif p["trigger"].fires(bar):
                    self.policy.check_current()
                    self.examine(p,p["worst"],"trigger")
                    self.record("triggered",self.now,p)
                    p["trigger"] = None
                    # A simultaneous lead review can still withdraw the signed order.
                    if alarm and (alarm.fires(bar) or self.now>=alarm.due):
                        self.event = self.wake("review_at_trigger")
                        return
                    continue
            if len(self.events)>start:
                self.event = self.wake(self.events[-1]["type"])
                return
            if alarm and (alarm.fires(bar) or self.now>=alarm.due):
                self.event = self.wake("condition" if alarm.fires(bar) else "deadline")
                return
        require(not self.position and not self.pending,"UNRESOLVED_RISK")
