"""Serial, in-memory evaluation of a continuous, admitted market interval.
No import of a dispatch client. Persistence is limited to the caller's sealed answers.
"""
from copy import deepcopy
from dataclasses import dataclass
from decimal import Decimal as D
import re

from access import CADENCE, PRODUCT, allowed, history, market, market_tool
from coverage_grid import DAY, check_rows, segments
from decision import parse
from extension_book import All, compound
from guard import ROOT, digest, iso, load, require, stamp
from investment.replay_risk import ReplayRisk
from plans import CASH, FEE, SLIPS, Session, export
from replay import ACTIVE, Alarm, Minute

INSTRUMENT = load(ROOT/"contract.json")["filters"]
NEVER = stamp("9999-12-31T23:58:00Z")


def day_rows(day):
    rows=tuple(row for a,b in segments(day) for row in history(a,b))
    check_rows(day,rows)
    return rows


def public(item):
    if not item:
        return None
    return {k:v for k,v in item.items() if k not in ("receipt","signedBy","by","plan","uses")
            and not (k=="exit" and v==NEVER)}


def wake_info(alarm):
    if hasattr(alarm,"wire"):
        return alarm.wire
    if not alarm:
        return None
    return dict(at=iso(alarm.due), **(export(alarm) if alarm.field else {}))


@dataclass(frozen=True, slots=True, repr=False)
class Interval:
    start:int
    rows:tuple[Minute,...]


def english(text):
    return type(text) is str and re.search("[a-zA-Z]",text) and not re.search("[\u3400-\u9fff]",text)


def answer(text, consulted):
    obj=parse(text)
    require(english(obj.get("change")), "CHANGE_CONDITION_REQUIRED")
    evidence=obj.get("uses",[])
    require(type(evidence) is list and all(type(u) is dict and set(u)=={"ref","use","reason"} and
        type(u["ref"]) is str and (u["ref"]=="market" or u["ref"] in consulted) and
        u["use"] in ("adopt","adjust","reject","cite") and english(u["reason"]) for u in evidence),
        "INVALID_VISIBLE_REFERENCE")
    return obj


class Patrol(Session):
    """Apply the existing Quant-checked plan and fill rules without a forced session exit."""
    def __init__(self, policy, start, until, rows, prior=None):
        require(ACTIVE.get() and type(policy) is ReplayRisk and allowed(start,until)
                and start//DAY==(until-60)//DAY,"UNREGISTERED_INTERVAL")
        policy.check_current()
        require(rows and rows[0].t<=start and rows[-1].t+60==until and allowed(rows[0].t,until)
                and all(type(r) is Minute and r.t==rows[0].t+60*i for i,r in enumerate(rows)),"INVALID_TAPE")
        self.tape=Interval(rows[0].t,tuple(rows))
        self.begin,self.now,self.until,self.end=start,start,until,NEVER+60
        self.policy,self.mode,self.slip,self.favorable=policy,"projection",SLIPS[0],False
        self.checks,self.events,self.decisions,self.marks,self.history=[],[],{},[],[]
        self.patrols,self.funding=[],[]
        self.pending_all=None
        self.cash,self.version=CASH,0
        self.position=self.pending=self.alarm=self.origin=self.deferred=None
        self.previous=[]
        self.chain=digest([start,policy.version])
        self.event=None
        if prior is not None:
            require(prior.until==prior.now==self.now and not prior.event and prior.policy is self.policy
                    and prior.tape.rows==self.tape.rows[:len(prior.tape.rows)],"INVALID_CONTINUATION")
            self.cash,self.version,self.chain=prior.cash,prior.version,prior.chain
            self.position,self.pending,self.alarm,self.origin,self.deferred=deepcopy((
                prior.position,prior.pending,prior.alarm,prior.origin,prior.deferred))
            self.previous=(prior.previous+prior.history)[-2:]
            require(self.boundary()==prior.boundary(),"CARRY_MISMATCH")
        self.initial=self.boundary()
        self.initial_equity=self.equity()
        self.initial_state=self.at_risk()
        if self.now==self.tape.start:
            # The first close after a gap is the first usable observation.
            self.advance(None,first=True)
        else:
            self.wakeup(self.deferred or "patrol")

    def visible(self):
        return self.tape.rows[:(self.now-self.tape.start)//60]

    def equity(self):
        p=self.position
        return self.cash+(p["qty"]*(self.visible()[-1].close-p["entry"]) if p else D(0))

    def at_risk(self):
        return export(dict(cash=self.cash,equity=self.equity(),position=self.position,pending=self.pending,
                           monitor=wake_info(self.alarm),deferred=self.deferred,origin=self.origin,
                           previous=(self.previous+self.history)[-2:],version=self.version))

    def boundary(self):
        return digest([self.now,self.chain,self.at_risk(),self.policy.version])

    def wakeup(self, reason):
        self.deferred=None
        slot=self.now//CADENCE*CADENCE
        regular=not self.patrols or self.patrols[-1][0]!=slot
        if regular:
            self.patrols.append([slot,self.now])
        self.event=dict(id=digest([self.chain,self.now,reason,regular]),kind=reason,at=self.now,patrol=regular)

    def packet(self):
        require(self.event and self.now<self.until,"NO_DECISION_DUE")
        active=self.pending or self.position
        leverage=self.policy.limits.max_leverage
        reserved=abs(self.pending["qty"])*self.pending["worst"]/leverage if self.pending else D(0)
        margin=abs(self.position["qty"])*self.visible()[-1].close/leverage if self.position else D(0)
        return export(dict(mode=self.mode,event=self.event["kind"],patrol=self.event["patrol"],at=iso(self.now),
            nextPatrol=iso((self.now//CADENCE+1)*CADENCE),cash=self.cash,equity=self.equity(),
            reserved=reserved,available=self.equity()-margin-reserved,position=public(self.position),
            pending=public(self.pending),originalThesis=self.origin if active else None,
            monitor=wake_info(self.alarm),previous=[public(x) for x in (self.previous+self.history)[-2:]],
            events=[public(e) for e in self.events[-3:]]))

    def examine(self,p,value,phase):
        if phase=="submit" and self.pending_all:
            p["trigger"]=self.pending_all
        require(abs(p["qty"])*value*(1/D(self.policy.limits.max_leverage)+FEE)<=self.cash,"INSUFFICIENT_MARGIN")
        super().examine(p,value,phase)

    def decide(self,key,obj,receipt):
        identity=digest([obj,receipt])
        if key in self.decisions:
            require(identity==self.decisions[key],"RECEIPT_CONFLICT")
            return False
        require(self.event and self.event["id"]==key and re.fullmatch(r"[0-9a-f]{64}",receipt),"WRONG_RECEIPT")
        request={k:v for k,v in obj.items() if k not in ("change","uses")}
        action=request.get("action")
        self.pending_all=None
        if action in ("submit","replace") and isinstance(request.get("plan"),dict):
            plan=request["plan"].copy()
            plan.setdefault("exit",iso(NEVER))
            if compound(plan):
                self.pending_all=All(plan["trigger"])
                # Session validates all remaining fields. examine installs the full
                # condition before submission, recording or reading a single bar.
                plan["trigger"]="next_open"
            request["plan"]=plan
        at=self.now
        trigger=self.event.copy()
        ok=super().decide(key,self.instruction(request),receipt)
        require(ok,"STALE_RECEIPT")
        if action in ("pass","observe"):
            self.advance(None)
        self.decisions[key]=identity
        self.chain=digest([self.chain,key,identity])
        item=dict(at=iso(at),**{k:v for k,v in obj.items() if k!="claim"})
        self.history.append(item)
        if action in ("submit","replace"):
            self.origin=dict(at=iso(at),thesis=obj["thesis"],counter=obj["counter"],change=obj["change"])
        if not (self.position or self.pending):
            self.origin=None
        if action=="cancel":
            self.alarm=None
            self.wakeup("cancelled")
        if self.event:
            self.event["id"]=digest([self.chain,self.now,self.event["kind"],self.event["patrol"]])
        require(self.now>at or action=="cancel","STALLED_CLOCK")
        return trigger

    def instruction(self,request):
        return request

    def advance(self, alarm, manual=None, *, first=False):
        self.alarm=alarm
        while self.now<self.until:
            bar=self.tape.rows[(self.now-self.tape.start)//60]
            require(bar.t==self.now,"MISSING_MINUTE")
            before=len(self.events)
            if self.pending and self.pending["trigger"] is None:
                self.enter(bar)
            if self.position:
                self.close(bar,manual)
            self.now+=60
            if self.position and self.now%28800==0:
                self.funding.append(self.now)
            self.marks.append((self.now,self.equity(),self.position is not None))
            reason=None
            if self.pending:
                p=self.pending
                if self.now>=p["expires"]:
                    self.record("expired",self.now,p)
                    self.pending=None
                elif p["trigger"].fires(bar):
                    self.policy.check_current()
                    self.examine(p,p["worst"],"trigger")
                    self.record("triggered",self.now,p)
                    p["trigger"]=None
                    # The signed entry proceeds at the next open unless a concurrent
                    # patrol or a review condition gives the lead a chance to cancel.
                    reason="review_at_trigger"
            if alarm and (alarm.fires(bar) or self.now>=alarm.due):
                self.alarm=None
                reason=reason or ("condition" if alarm.fires(bar) else "deadline")
            elif reason=="review_at_trigger" and self.now%CADENCE:
                continue
            changed=len(self.events)>before
            if changed and not reason:
                reason=self.events[-1]["type"]
            if reason or first or self.now%CADENCE==0:
                reason=reason or ("first_close" if first else "patrol")
                if self.now<self.until:
                    self.wakeup(reason)
                else:
                    self.deferred=reason
                return

    def submit(self,key,text,receipt,consulted):
        before=self.boundary()
        first=len(self.events)
        try:
            obj=answer(text,consulted)
            trigger=self.decide(key,obj,receipt)
        except ValueError as exc:
            reason=str(exc)
            require(before==self.boundary() and len(self.events)==first and
                    re.fullmatch("[A-Z0-9_]+",reason) and not reason.startswith(("ACCOUNT_RISK_CHANGED",
                    "REPLAY_","MISSING_","NOT_CURRENT_","INVALIDATED_","CARRY_","STALE_","WRONG_RECEIPT")),
                    "INVALIDATED_DECISION")
            return dict(error=reason)
        after=self.boundary()
        require(trigger and not self.decide(key,obj,receipt) and self.boundary()==after,"DUPLICATE_BOOKING")
        return export(dict(trigger=trigger,decision=obj,events=self.events[first:],receipt=receipt,
                           before=before,after=after,until=self.now))

    def close_interval(self):
        require(self.now==self.until and not self.event and len(self.decisions)==len(self.history),
                "INCOMPLETE_INTERVAL")
        require([x[0] for x in self.marks]==list(range(self.begin+60,self.now+60,60)) and
                [x[0] for x in self.patrols]==list(range(self.begin//CADENCE*CADENCE,self.now,CADENCE)),
                "PATROL_OR_MINUTE_GAP")
        return export(dict(start=self.begin,end=self.now,initial=self.initial,final=self.boundary(),
            count=len(self.decisions),patrols=self.patrols,initialState=self.initial_state,finalState=self.at_risk(),
            version=self.policy.version,marks=self.marks,checks=self.checks,events=self.events,
            fundingUnknownAt=self.funding))
