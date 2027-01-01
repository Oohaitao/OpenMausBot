"""Versioned session for approved development dates with same-bar conjunctions for both arms."""
from decimal import Decimal as D
import operator
import re

from decision import parse, state
from extension_tape import Tape, scope
from guard import digest, iso, require
from investment.replay_risk import ReplayRisk
from plans import CASH, SLIPS, TERMS, Session, check_plan as single_plan, condition, minute, number, price
from replay import Alarm, LENGTH
from trade_memory import report, trading

OPS={"gte":operator.ge,"lte":operator.le,"gt":operator.gt,"lt":operator.lt}


class All(dict):
    """A conjunction has no memory between minutes. Its complete wire form is visible while pending."""
    def __init__(self, obj):
        require(type(obj) is dict and set(obj)=={"all"} and type(obj["all"]) is list
                and len(obj["all"])>=2,"INVALID_CONJUNCTION")
        atoms=[]
        keys=set()
        for c in obj["all"]:
            require(type(c) is dict and set(c)=={"field","op","value"} and type(c["op"]) is str and
                    c["op"] in OPS and c["field"] in ("close","high","low","volume","buy","sell","delta"),
                    "INVALID_ENTRY_CONDITION")
            field=c["field"]
            if field in ("close","high","low"):
                price(c["value"])
            else:
                require(number(c["value"],signed=True)>=0 or field=="delta","NEGATIVE_VOLUME")
            key=(field,c["op"],D(c["value"]))
            require(key not in keys,"DUPLICATE_CONDITION")
            keys.add(key)
            atoms.append(c.copy())
        super().__init__(all=atoms)

    def fires(self, bar):
        return all(OPS[c["op"]](getattr(bar,c["field"]),D(c["value"])) for c in self["all"])


def compound(p):
    return type(p) is dict and type(p.get("trigger")) is dict and "all" in p["trigger"]


def check_plan(obj,now,end):
    if not compound(obj):
        return single_plan(obj,now,end)
    require(set(obj)-{"take"}=={"side","quantity","worst","stop","trigger","expires","exit"},
            "EXPECTED_COMPLETE_PLAN")
    require(obj["side"] in ("long","short"),"INVALID_SIDE")
    qty=number(obj["quantity"])
    require(qty>=TERMS["min_qty"] and qty%TERMS["step_size"]==0,"INVALID_QUANTITY_STEP")
    direction=1 if obj["side"]=="long" else -1
    expiry=minute(obj["exit"],now,end-60)
    return dict(direction=direction,qty=direction*qty,trigger=All(obj["trigger"]),
                expires=minute(obj["expires"],now,expiry),exit=expiry,
                take=price(obj["take"]) if obj.get("take") is not None else None,
                worst=price(obj["worst"]),stop=price(obj["stop"]))


class Book(Session):
    """Same event clock, risk, fills, sizing and position management as the frozen original."""
    def __init__(self,tape,policy,*,equity=CASH,slip=SLIPS[0]):
        require(type(tape) is Tape and len(tape.rows)==240 and scope(tape.start)[2] is policy,
                "FULL_LOCKED_TAPE_REQUIRED")
        require(type(policy) is ReplayRisk and type(equity) is D and equity>0 and slip in SLIPS,
                "CURRENT_ACCOUNT_REQUIRED")
        policy.check_current()
        self.tape,self.policy,self.mode=tape,policy,"projection"
        self.slip,self.favorable=slip,False
        self.now,self.end=tape.start+3600,tape.start+LENGTH
        self.cash=equity
        self.pending=self.position=None
        self.checks,self.events,self.decisions,self.marks=[],[],{},[]
        self.version=0
        self.event=self.wake("warmup")

    def decide(self,key,obj,receipt):
        scope(self.tape.start)
        if type(obj) is not dict or obj.get("action") not in ("submit","replace") or not compound(obj.get("plan")):
            return super().decide(key,obj,receipt)
        require(type(receipt) is str and receipt.strip(),"ANSWER_REQUIRED")
        identity=digest([obj,receipt])
        if key in self.decisions:
            require(self.decisions[key]==identity,"RECEIPT_CONFLICT")
            return False
        require(self.event and key==self.event["id"],"NOT_CURRENT_EVENT")
        base={"action","thesis","counter","claim"}
        require(all(type(obj.get(k)) is str and obj[k].strip() for k in base),"REASON_AND_COUNTER_REQUIRED")
        require(self.mode=="projection" and obj.get("signed") is True,"SIGNED_PROJECTION_ONLY")
        if obj["action"]=="replace":
            require(self.pending and type(obj.get("version")) is int and
                    self.pending["version"]==obj["version"],"CURRENT_VERSION_REQUIRED")
            base.add("version")
        else:
            require(not self.pending and not self.position and self.now<self.end-60,"NOT_FLAT_OR_TOO_LATE")
        alarm=None
        if "next" in obj:
            nxt=obj["next"]
            require(type(nxt) is dict and "at" in nxt,"EXPECTED_NEXT_DEADLINE")
            due=minute(nxt["at"],self.now,self.end-60)
            alarm=Alarm(due) if len(nxt)==1 else condition({k:v for k,v in nxt.items() if k!="at"},self.now,due)
            base.add("next")
        require(set(obj)==base|{"plan","signed"},"UNEXPECTED_OR_MISSING_FIELD")
        p=dict(**check_plan(obj["plan"],self.now,self.end),version=self.version+1,receipt=receipt)
        self.policy.check_current()
        self.examine(p,p["worst"],"submit")
        if self.pending:
            self.record("replaced",self.now,self.pending,by=receipt)
        self.version+=1
        self.pending=p
        self.record("submitted",self.now,p,plan=p.copy())
        self.decisions[key]=identity
        self.event=None
        self.advance(alarm)
        return True


def point(tape,policy,chain,stage="trade"):
    require(stage in ("trade","review"),"BAD_STAGE")
    book=Book(tape,policy)
    history=[]
    for i,item in enumerate(chain):
        event=book.event
        require(event and item["id"]==event["id"] and item["at"]==book.now and
                re.fullmatch(r"[a-f0-9]{64}",item["receipt"]),"BAD_EVENT_CHAIN")
        before=digest(state(book))
        try:
            obj=parse(item["text"])
            book.decide(event["id"],obj,item["receipt"])
        except ValueError as exc:
            require(i==len(chain)-1 and digest(state(book))==before and
                    not str(exc).startswith(("ACCOUNT_RISK_CHANGED","REPLAY_","UNRESOLVED_","MISSING_","NOT_CURRENT_"))
                    and re.fullmatch(r"[A-Z0-9_]+",str(exc)),"INVALIDATED_REPLAY")
            return dict(error=str(exc))
        stable=digest(state(book))
        require(not book.decide(event["id"],obj,item["receipt"]) and
                stable==digest(state(book)),"DUPLICATE_BOOKING")
        history.append({"at":iso(event["at"]),**{k:v for k,v in obj.items() if k!="claim"}})
    return report(book,history) if stage=="review" else trading(book,history)
