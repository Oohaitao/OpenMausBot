"""Deterministic BTCUSDT-PERP scenario estimates, denominated in USDT.

No venue, account balances, clock changes or notifications. Read only the bound account's limits.
Replay consumes the same
time-ordered samples incrementally or in one call. Never infer a fill from a candle.
"""
from decimal import Decimal as D, ROUND_FLOOR, ROUND_CEILING
from typing import Annotated, Literal

from pydantic import Field, model_validator

from services.evidence_hash import digest
from .conditional import ConditionalBook, Fixed, Market, Plan, Positive, Scope, Stamp
from .risk import plain_quantity as plain
from .replay_risk import local_policy

LOT, TICK, FEE = D(".001"), D(".1"), D(".0005")
BP = D(10000)
PERIOD = 28800000
# November calibration, stratified by 15-minute RMS and five-level depth.
# Price movement and receipt latency are stress proxies, not measured fills.
# Each tuple contains the 50th/95th percentile absolute move (bp) and receipt delay (ms).
GROUPS = {
    "quiet_deep": ("2.723318","10.797059",449,1010),
    "quiet_thin": ("2.859842","10.943095",443,979),
    "volatile_deep": ("5.549874","21.872262",459,1250),
    "volatile_thin": ("5.199707","22.511254",454,1133),
    "all": ("3.834391","16.620393",451,1082),
}
FRACTION = {"conservative":D(".10"),"base":D(".20"),"optimistic":D(".50")}


def floor(x, step=LOT):
    return (x/step).to_integral_value(rounding=ROUND_FLOOR)*step


def seconds(ms):
    return (ms+999)//1000


class Sample(Fixed):
    """Single quote only. Depth is total BTC on the closest five levels, not displayed top size."""
    kind: Literal["quote"] = "quote"
    observed_ms: Stamp
    visible_ms: Stamp
    bid: Positive
    ask: Positive
    bid_depth: Positive
    ask_depth: Positive

    @model_validator(mode="after")
    def check(self):
        if self.bid >= self.ask or self.bid%TICK or self.ask%TICK or not 0 <= self.visible_ms-self.observed_ms <= 60000:
            raise ValueError("UNUSABLE_QUOTE")
        return self

    @property
    def mid(self):
        return (self.bid+self.ask)/2


class Directive(Fixed):
    """One signed, lot-aligned final quantity, frozen before the first eligible market event."""
    kind: Literal["decision"] = "decision"
    plan: Plan
    exit_at: Stamp

    @model_validator(mode="after")
    def check(self):
        p = self.plan
        if p.target%LOT or p.limit%TICK or self.exit_at <= p.start or p.intent == "reverse":
            raise ValueError("LOT_TICK_OR_EXIT_INVALID_USE_SEPARATE_REVERSAL_LEGS")
        if p.trigger is None and (p.invalidate_below or p.invalidate_above):
            raise ValueError("INVALIDATION_NEEDS_SOURCE")
        return self


class Funding(Fixed):
    """Settlement facts, never injected into the earlier market or decision tape."""
    kind: Literal["funding"] = "funding"
    at_ms: Stamp
    rate: D = Field(ge=-1,le=1)
    mark: Positive
    grade: Literal["A","B","C"]

    @model_validator(mode="after")
    def check(self):
        if self.at_ms % PERIOD > 1000:
            raise ValueError("UNRECOGNIZED_FUNDING_SLOT")
        return self


class Withdraw(Fixed):
    kind: Literal["withdraw"] = "withdraw"
    at: Stamp
    version: int = Field(strict=True,gt=0)


Item = Annotated[Directive | Sample | Market | Funding | Withdraw,Field(discriminator="kind")]


def timestamp(e):
    if isinstance(e, Sample):
        return e.visible_ms
    if isinstance(e, Funding):
        return e.at_ms
    if isinstance(e, Directive):
        return e.plan.start*1000
    return e.at*1000


def stamp_key(e):
    if isinstance(e, Sample):
        key = e.observed_ms
    elif isinstance(e, Funding):
        key = e.at_ms//PERIOD
    elif isinstance(e, Market):
        key = (e.source, e.observed)
    elif isinstance(e, Directive):
        key = e.plan.version
    else:
        key = (e.at,e.version)
    return e.kind, key


class TradeStudy(Fixed):
    scope: Scope
    equity: Positive = D("10000")
    start: Stamp
    end: Stamp
    require_minutes: bool = Field(default=True,strict=True)
    events: tuple[Item,...] = Field(min_length=1,max_length=4096)

    @model_validator(mode="after")
    def chronological(self):
        if (self.scope.environment!="replay" or (self.scope.venue,self.scope.product)!=("binance","BTC")
                or self.end <= self.start or self.end-self.start > 86400*7):
            raise ValueError("BAD_RESEARCH_RANGE")
        prior = self.start*1000
        seen, ideas = {}, set()
        last_seen = -1
        for item in self.events:
            ms, key = timestamp(item), stamp_key(item)
            if not prior <= ms <= self.end*1000 or key in seen and seen[key]!=item:
                raise ValueError("UNORDERED_OR_CONFLICTING_EVENT")
            if isinstance(item, Directive):
                ideas.add(item.plan.idea)
                if len(ideas)>1 or item.exit_at>self.end:
                    raise ValueError("ONE_MASTER_AND_COMPLETE_EXIT_WINDOW_REQUIRED")
            if isinstance(item, Sample):
                if item.observed_ms < last_seen:
                    raise ValueError("OUT_OF_ORDER_QUOTE")
                last_seen = item.observed_ms
            if isinstance(item, Market) and (item.venue!="binance" or item.product!="BTC" or
                                            item.source in ("bid","ask") or item.at<item.visible):
                raise ValueError("WRONG_EVENT")
            prior,seen[key] = ms,item
        return self


def bucket(quotes):
    last=quotes[-1]
    end=last.observed_ms//60000
    by_minute={q.observed_ms//60000:q.mid for q in quotes[-16:]}
    if not all(m in by_minute for m in range(end-15,end+1)):
        return "all"
    rms=sum(((by_minute[i]/by_minute[i-1]-1)*BP)**2 for i in range(end-14,end+1)).sqrt()
    return ("volatile" if rms>=D("23.430469") else "quiet")+(
        "_deep" if min(last.bid_depth,last.ask_depth)>=D("2.428") else "_thin")


def execution_quote(quote, group, scenario):
    med, high, typical, tail = GROUPS[group]
    move, latency = {"base":(D(med),typical),"conservative":(D(high),tail),
                     "optimistic":(D(0),0)}[scenario]
    impact=quote.mid*move/BP
    bid=floor(quote.bid-impact,TICK)
    ask=((quote.ask+impact)/TICK).to_integral_value(rounding=ROUND_CEILING)*TICK
    fraction=FRACTION[scenario]
    return bid,ask,floor(quote.bid_depth*fraction),floor(quote.ask_depth*fraction),latency


class Replay:
    """The simulated venue replies only to a newly approved IOC. There are no resting entry orders."""
    def __init__(self, tape, scenario, *, policy=None):
        self.policy = policy if policy is not None else local_policy()
        if tape.scope.account not in ("normalized", self.policy.pool):
            raise ValueError("REPLAY_ACCOUNT_MISMATCH")
        self.tape, self.scenario=tape,scenario
        self.book=ConditionalBook(tape.scope)
        self.quotes, self.fills, self.orders, self.transitions, self.curve, self.charges = [], [], [], [], [], []
        self.seen, self.slots, self.missing=set(),set(),set()
        self.duplicates=self.index=self.seq=0
        self.directive=self.active=self.exiting=self.last_sample=None
        self.high=tape.equity
        self.drawdown=self.cash=self.fees=self.funding=self.slip=self.spread=self.mid_cash=D(0)
        self.last_ms=tape.start*1000

    def emit(self, kind, at, **values):
        self.seq+=1
        event=dict(kind=kind,at=at,event=str(self.seq),**values)
        out=self.book.accept(event)
        if out["reason"] not in ("already_triggered","waiting","inactive","not_met","not_triggered"):
            self.transitions.append(dict(at=at,version=out["version"],reason=out["reason"],state=out["state"],
                effect=out["effect"],position=out["position"],protected=out["protected"],
                triggered=out["triggered"],deadline=out["deadline"]))
        if out["quarantined"] or out["unknown"] or out["effect"] in ("cancel","reconcile"):
            raise ValueError("UNRESOLVED_ORDER")
        return out

    def mark(self, at, mid):
        value=self.tape.equity+self.cash+self.book.position*mid-self.fees-self.funding
        self.high=max(self.high,value)
        self.drawdown=max(self.drawdown,(self.high-value)*BP/self.high)
        self.curve.append([at,plain(value)])

    def check_slots(self, ms):
        # Settlement clock precedes any action at that time. A missing observation is not a zero rate.
        while (slot:=self.last_ms//PERIOD+1)*PERIOD<=ms:
            if self.book.position and slot not in self.slots:
                self.missing.add("missing_funding")
            self.last_ms=slot*PERIOD
        self.last_ms=ms

    def push(self,e):
        if self.index>=len(self.tape.events) or self.tape.events[self.index]!=e:
            raise ValueError("UNREGISTERED_EVENT")
        self.index+=1
        key=stamp_key(e)
        if key in self.seen:
            self.duplicates+=1
            return
        self.seen.add(key)
        ms=timestamp(e)
        at=seconds(ms)
        if isinstance(e,Funding):
            self.slots.add(e.at_ms//PERIOD)
        self.check_slots(ms)
        if isinstance(e,Funding):
            if self.book.position:
                cost=e.mark*self.book.position*e.rate
                self.funding+=cost
                self.charges.append(dict(at=e.at_ms,grade=e.grade,amount=plain(cost),position=plain(self.book.position)))
                self.mark(at,e.mark)
            return
        if isinstance(e,Directive):
            if self.exiting:
                return
            self.emit("tick",at)
            status=self.emit("prepare",at,plan=e.plan)
            if status["reason"]=="prepared":
                self.directive=e
            return
        if isinstance(e,Withdraw):
            if self.book.plan and self.book.plan.version==e.version:
                self.emit("invalidate",at,program=self.book.program)
            return
        if isinstance(e,Market):
            self.emit("market",e.at,**e.model_dump(exclude={"at","kind","event"}))
            return
        if self.tape.require_minutes and self.last_sample and self.book.position and (
                e.observed_ms//60000 > self.last_sample.observed_ms//60000+1):
            self.missing.add("missing_held_quote")
        self.quotes.append(e)
        self.last_sample=e
        self.mark(at,e.mid)
        self.emit("tick",at)
        if not self.directive:
            return
        p=self.directive.plan
        if self.book.position:
            active=self.active
            long=self.book.position>0
            ref=e.bid if long else e.ask
            stop=(ref-active.plan.stop)*(1 if long else -1)<=0
            take=active.plan.take and (ref-active.plan.take)*(1 if long else -1)>=0
            if not self.exiting:
                self.exiting=("stop" if stop else "take" if take else
                              "time" if e.observed_ms >= active.exit_at*1000 else None)
        if self.exiting:
            self.liquidate(at,e)
            return
        if self.book.state!="prepared":
            return
        if at>=self.directive.exit_at:
            self.emit("cancel",at,program=self.book.program)
            return
        if p.trigger and p.trigger.source in ("ask","bid"):
            self.emit("market",at,source=p.trigger.source,venue="binance",product="BTC",
                      observed=e.observed_ms//1000,visible=at,price=getattr(e,p.trigger.source))
        if self.book.triggered is not None:
            self.match(at,e,p.intent)

    def liquidate(self,at,e):
        """A standing exit is triggered on the specified executable side, including gaps."""
        if self.book.state=="prepared":
            self.emit("cancel",at,program=self.book.program)
        p=self.book.plan
        bid,ask,*_=execution_quote(e,bucket(self.quotes),self.scenario)
        closing=Plan(idea=p.idea,version=max(p.version,self.book.versions[p.idea])+1,start=at,until=at+1,
                     ttl=1,grant=p.grant,approved=at,trigger=None,intent="close",target="0",
                     limit=bid if self.book.position>0 else ask)
        prepared=self.emit("prepare",at,plan=closing)
        if prepared["reason"]!="prepared":
            raise ValueError("EXIT_PREPARATION_FAILED")
        self.match(at,e,self.exiting,standing=True)

    def match(self,at,e,effect,standing=False):
        p=self.book.plan
        group=bucket(self.quotes)
        bid,ask,bs,qs,lag=execution_quote(e,group,self.scenario)
        if not standing and e.observed_ms<self.book.triggered*1000+lag:
            return
        pos=self.book.position
        delta=p.target-pos
        buy=delta>0
        price,size=(ask,qs) if buy else (bid,bs)
        if size<LOT or bid<=0:
            self.missing.add("depth_below_lot")
            return
        increasing=abs(p.target)>abs(pos)
        equity = self.tape.equity + self.cash + pos * e.mid - self.fees - self.funding
        # Check the same account cap at admission and at the simulated fill.
        # An adverse short fill must not create additional buying power.
        bound = floor(self.policy.max_target(equity, pos, max(e.mid, price))) if increasing else max(abs(pos),LOT)
        closing_side=e.bid if buy else e.ask
        opening_side=e.ask if buy else e.bid
        intact=not increasing or ((closing_side-p.stop)*p.target>0 and
                                  (not p.take or (p.take-opening_side)*p.target>0))
        risk_ok = intact
        if increasing:
            try:
                self.policy.check_entry(equity=equity, held=pos, target=p.target,
                    price=price, stop=p.stop, take=p.take, fee=FEE)
            except ValueError:
                risk_ok = False
        result=self.emit("check",at,program=self.book.program,grant=p.grant,authorized=p.approved is not None,
                         risk=risk_ok,valid_until=at+1,checked=at,position=pos,bound=max(LOT,bound),
                         bid=bid,ask=ask,clear=True,protection_ok=True,other_entry=False)
        if result["effect"]!="submit":
            return
        if result["reduce_only"]==increasing or D(result["delta"])!=delta:
            raise ValueError("INCONSISTENT_APPROVAL")
        client=result["client"]
        self.orders.append(dict(key=client,at=at,amount=plain(delta),limit=plain(p.limit),reduce=result["reduce_only"],
            bid=plain(bid),ask=plain(ask),bid_size=plain(bs),ask_size=plain(qs),group=group,
            lag_ms=lag,observed=e.observed_ms,visible=e.visible_ms,triggered=result["triggered"]))
        def report(status, amount, before):
            return self.emit("receipt",at,client=client,status=status,cumulative=amount,position=before)
        report("sent",0,pos)
        report("ack",0,pos)
        units=min(abs(delta),size)
        amount=units if buy else -units
        final=pos+amount
        partial=units<abs(delta)
        report("partial" if partial else "filled",units,final)
        if partial:
            report("cancelled",units,final)
        if self.book.position!=final or self.book.client or increasing and abs(final)>bound:
            raise ValueError("EXCESS_OR_UNSETTLED_FILL")
        if final:
            if not standing:
                self.active=self.directive
            stop=self.active.plan.stop
            if self.emit("protected",at,position=final,stop=stop)["reason"]!="protection_confirmed":
                raise ValueError("UNPROTECTED")
        else:
            stop=None
            self.active=self.exiting=None
        self.cash-=amount*price
        self.mid_cash-=amount*e.mid
        fee=units*price*FEE
        self.fees+=fee
        spread=units*(e.ask-e.bid)/2
        slip=units*abs(price-(e.ask if buy else e.bid))
        self.spread+=spread
        self.slip+=slip
        self.fills.append(dict(at=at,effect=effect,price=plain(price),amount=plain(amount),
            spread=plain(spread),slippage=plain(slip),fee=plain(fee),position=plain(final),partial=partial,
            protected=plain(self.book.protected),stop=plain(stop) if stop else None))
        self.mark(at,e.mid)

    def finish(self):
        self.policy.check_current()
        if self.index!=len(self.tape.events):
            raise ValueError("INCOMPLETE_TAPE")
        self.check_slots(self.tape.end*1000)
        if self.book.state=="prepared":
            self.emit("tick",self.tape.end)
        if self.book.position:
            self.missing.add("open_position")
        if self.book.state=="prepared":
            self.missing.add("pending_decision")
        if self.cash != self.mid_cash-self.spread-self.slip or len(self.fills)!=len(self.orders):
            raise ValueError("COST_MISMATCH")
        net=self.cash-self.fees-self.funding
        return dict(estimate=True,scenario=self.scenario,risk_version=self.policy.version,
            transitions=self.transitions,orders=self.orders,
            fills=self.fills,settlements=self.charges,duplicates=self.duplicates,unresolved=sorted(self.missing),
            exposure=plain(self.book.position),drawdown_bps=plain(self.drawdown),equity=self.curve,
            mid_pnl=plain(self.mid_cash) if not self.book.position else None,spread=plain(self.spread),
            slippage=plain(self.slip),fees=plain(self.fees),funding=plain(self.funding),
            gross=plain(self.cash) if not self.book.position else None,pnl=None if self.missing else plain(net),
            net_bps=None if self.missing else plain(net*BP/self.tape.equity))


def replay(tape,scenario,*,policy=None):
    book=Replay(tape,scenario,policy=policy)
    for event in tape.events:
        book.push(event)
    return book.finish()


def compare(tape,*,policy=None):
    policy = policy if policy is not None else local_policy()
    return dict(read_only=True,inputs=digest(tape.model_dump(mode="json")),
                risk_version=policy.version, scenarios={k:replay(tape,k,policy=policy) for k in FRACTION})
