"""Advance exposed historical markets under sealed choices, never a wall-clock or a live venue."""
from copy import deepcopy
from decimal import Decimal as D
from typing import Literal

from pydantic import Field, model_validator

from feed import bounds, derivatives, book_issue, query
from historical_replay import candles, development_frame, market_quotes, minutes, signature, verify
from investment.conditional import Fixed, Trigger, Plan, Market, close_test
from investment.research import observe_conditions, rule_bars
from investment.scenario import (BP, LOT, TICK, Sample, Directive, Withdraw, TradeStudy,
                                 Replay, timestamp, plain)
from scenario_review import SCOPE, audited, settlement


class Terms(Fixed):
    lots: int = Field(strict=True)
    limit: D
    stop: D
    take: D
    trigger: Trigger | None = None
    life: int = Field(strict=True,gt=0,le=42)


class Review(Fixed):
    atMinute: int | None = Field(None,strict=True)
    on: Trigger | None = None
    onPosition: bool = Field(False,strict=True)

    @model_validator(mode="after")
    def one(self):
        verify(sum((self.atMinute is not None,self.on is not None,self.onPosition))==1,"ambiguous review")
        return self


class Choice(Fixed):
    kind: Literal["commit","replace","cancel","manage","watch","finish"]
    order: Terms | None = None
    review: Review | None = None

    @model_validator(mode="after")
    def purpose(self):
        verify((self.order is not None)==(self.kind in ("commit","replace","manage")),"unexpected order")
        verify(self.kind!="watch" or self.review,"watch requires new evidence")
        verify(self.kind!="finish" or self.review is None,"no further decision")
        return self


def supported(gate):
    if not gate:
        return
    verify(gate.source in ("bid","ask","close") and gate.period in (180,900)
           and gate.price%TICK==0 and all(rule_bars(r)<=21 for r in gate.factors)
           and all(r.metric not in ("funding_pct","oi_change_pct") or
                   (gate.period==900 and rule_bars(r)<=6) for r in gate.factors),"unsupported data request")


def close_tick(db,gate,end):
    """Build the minimum versioned bar evidence, including OI when explicitly needed."""
    period=gate.period
    length=max(map(rule_bars,gate.rules()))
    start=end-length*period
    cut=end+60
    bars=candles(*minutes(db,start,end,cut),period,cut)
    if any(r.metric in ("funding_pct","oi_change_pct") for r in gate.factors):
        observations=derivatives(db,end-6*900,end,cut)
        for b,m in zip(bars[-6:],observations[-len(bars):],strict=True):
            if m:
                b["derivatives"]=dict(t=m["t"],available_at=m["available"],source="binance",
                                      funding_rate=m["fundingIndicative"],open_interest=m["oi"])
    value=observe_conditions(bars,gate.rules(),period,cut)
    if value is None:
        return None
    at=value["available_at"]
    # Do not expose optional columns whose clocks are later than the signal.
    for b in bars:
        if b["flow_available_at"]>at:
            for key in ("taker_buy_ratio","taker_buy_volume","taker_sell_volume","flow_available_at"):
                b.pop(key,None)
        if b.get("derivatives",{}).get("available_at",0)>at:
            b.pop("derivatives")
    event=Market(kind="market",event=str(end),venue="binance",product="BTC",source="close",
                 at=at,visible=at,observed=end,price=bars[-1]["c"],bars=bars)
    verify(end<=at<=cut and close_test(gate,event,"binance")== (value["matched"],at),"invalid close")
    return event


def project(engine):
    state=engine.book.output("as_of")
    keys=("state","version","holding","position","protected","triggered","deadline","filled","remaining")
    plan=engine.book.plan if state["state"]=="prepared" else None
    return {**{k:state[k] for k in keys},"planned":plain(plan.target) if plan else None,
            "stop":plain(engine.book.stop) if engine.book.stop else None,
            "fees":plain(engine.fees),"funding":plain(engine.funding),"fills":deepcopy(engine.fills),
            "unresolved":sorted(engine.missing)}


def direction(price,gate):
    return (price-gate.price)*(1 if gate.direction=="above" else -1)>0


def arrivals_between(db,after,through):
    """Increment on visibility, not the minute of observation. A quote may straddle two reads."""
    verify(type(after)==type(through)==int and 0<after<through,"clock order")
    rows=query(db,f"""SELECT toUnixTimestamp64Milli(ts),toUnixTimestamp64Milli(last_observed_at),
        toUnixTimestamp64Milli(ingested_at),version,best_bid_avg,best_ask_avg,bid_depth_avg,ask_depth_avg
        FROM market_orderbook_1m FINAL WHERE source='binance' AND symbol='BTC' AND sample_count=1
        AND ts>=fromUnixTimestamp({(after//60000-1)*60}) AND ts<fromUnixTimestamp({(through//60000+1)*60})
        AND toUnixTimestamp64Milli(ingested_at)<={through} AND version BETWEEN 1 AND {through*1000000}
        ORDER BY ts""")
    result=[]
    for t,observed,receipt,ver,bid,ask,bd,ad in rows:
        visible=max(receipt,(ver+999999)//1000000)
        if after<visible<=through and not book_issue(t,observed,receipt,1):
            result.append(Sample(observed_ms=observed,visible_ms=visible,bid=bid,ask=ask,
                                 bid_depth=round(bd,8),ask_depth=round(ad,8)))
    return result


def instructions(terms,kind,clock,expiry,engine,label,version):
    """Only a replay scope is representable. No identifiers, grants or execution flags from the caller."""
    p=terms
    qty=LOT*p.lots
    previous=engine.book.position
    effect="open"
    if previous:
        verify(kind=="manage" and previous*qty>0 and abs(previous)!=abs(qty),"no reversal or repeated order")
        effect="increase" if abs(qty)>abs(previous) else "reduce"
        verify((p.stop-engine.book.stop)*previous>=0,"stop widening")
    sign=1 if qty>0 else -1
    verify(qty and min(p.limit,p.stop,p.take)>0 and all(x%TICK==0 for x in (p.limit,p.stop,p.take))
           and (p.limit-p.stop)*sign>0 and (p.take-p.limit)*sign>0,"invalid protection")
    if effect!="reduce":
        verify(abs(qty)*p.limit<=2000 and abs(qty)*(abs(p.limit-p.stop)+p.limit*D(".0044"))<=25
               and abs(p.limit-p.stop)*BP>=45*p.limit and abs(p.take-p.limit)*BP>=50*p.limit,
               "outside research budget")
    until=clock+60*p.life
    verify(until<=expiry and (p.trigger or p.life==3),"invalid lifetime")
    guards={}
    if g:=p.trigger:
        supported(g)
        verify(g.source in ("close","ask" if qty>previous else "bid") and min(p.stop,p.take)<g.price<max(p.stop,p.take),
               "incorrect price source or gate")
        guards=dict(invalidate_above=max(p.stop,p.take),invalidate_below=min(p.stop,p.take))
    return Directive(plan=Plan(idea=label,version=version,start=clock,approved=clock,grant=1,until=until,
                ttl=180,trigger=p.trigger,intent=effect,limit=p.limit,target=qty,stop=p.stop,take=p.take,
                **guards),exit_at=expiry)


class Episode:
    """Expose only a causal prompt to the decision maker. Recreate each prefix from committed actions."""
    def __init__(self,db,window):
        self.db,self.window=db,window
        _,self.anchor,self.now=bounds(window,0)
        self.end=bounds(window,3)[-1]
        self.exit=self.end-360
        self.start=self.anchor-960
        self.events=list(market_quotes(db,self.start,self.now,self.now))
        self.done=False
        self._records=[]
        self.version=0
        self._refresh(dict(kind="initial"))

    @property
    def records(self):
        return deepcopy(self._records)

    def _tape(self):
        return TradeStudy(scope=SCOPE,start=self.start,end=self.end,events=sorted(self.events,key=timestamp))

    def _base(self):
        tape=self._tape()
        engine=Replay(tape,"base")
        for event in tape.events:
            engine.push(event)
        return engine

    def _refresh(self,wake):
        engine=self._base()
        verify(all(timestamp(e)<=self.now*1000 for e in self.events),"future input")
        f=development_frame(self.db,self.window,(self.now-self.anchor-60)//60)
        facts=dict(market=f,state=project(engine),wake=wake,exitAt=self.exit,prior=self.records)
        self._prompt=dict(key=signature([self.window,facts]),**facts)

    def prompt(self):
        return None if self.done else deepcopy(self._prompt)

    def submit(self,key,raw):
        verify(not self.done and key==self._prompt["key"],"stale or closed decision")
        decision=Choice.model_validate(raw)
        review=decision.review
        engine=self._base()
        pending=engine.book.state=="prepared"
        pos=engine.book.position
        activate=self.now+120
        minute=(self.now-self.anchor-60)//60
        if review:
            supported(review.on)
            verify(review.atMinute is None or (minute<review.atMinute<=36 and review.atMinute%3==0),
                   "outside decision horizon")
            verify(not review.onPosition or decision.order or pending,"no position change pending")
        actions=[]
        if decision.kind in ("cancel","replace"):
            verify(pending and not engine.book.client,"nothing pending")
            actions.append(Withdraw(at=activate,version=engine.book.plan.version))
        if decision.order:
            verify((decision.kind=="replace" or not pending) and bool(pos)==(decision.kind=="manage"),
                   "current exposure is inconsistent with the instruction")
            actions.append(instructions(decision.order,decision.kind,activate,self.exit,engine,
                                         self.window,self.version+1))
        # A new exposure decision becomes effective only after the fixed delay.
        self._records.append(dict(key=key,at=self.now,decision=decision.model_dump(mode="json",exclude_none=True)))
        self.events.extend(actions)
        if decision.order:
            self.version+=1
        self._advance(review,activate,pos)

    def _advance(self,review,activate,pos):
        for d in range((self.now-self.anchor-60)//60+3,46,3):
            close=self.anchor+60*d
            cut=close+60
            arrivals=arrivals_between(self.db,self.now*1000,cut*1000)
            self.events.extend(arrivals)
            if self.window=="W06":
                fact=settlement()
                if self.now*1000<fact.at_ms<=cut*1000:
                    self.events.append(fact)
            # A close must occur strictly after activation. The previous bar is never relabelled.
            active=next((e.plan for e in reversed(self.events) if isinstance(e,Directive)),None)
            if active and (g:=active.trigger) and g.source=="close" and active.start<close<active.until and close%g.period==0:
                tick=close_tick(self.db,g,close)
                if tick:
                    self.events.append(tick)
            self.now=cut
            if not review or d>36:
                continue
            if review.atMinute==d:
                return self._refresh(dict(kind="time",at=cut))
            if review.onPosition and self._base().book.position!=pos:
                return self._refresh(dict(kind="position",at=cut))
            g=review.on
            if not g or close<activate:
                continue
            if g.source=="close":
                if close%g.period or close<=activate:
                    continue
                tick=close_tick(self.db,g,close)
                if tick and close_test(g,tick,"binance")[0]:
                    return self._refresh(dict(kind="condition",observed=close,visible=tick.visible))
            else:
                hit=next((q for q in arrivals if q.observed_ms>activate*1000 and direction(getattr(q,g.source),g)),None)
                if hit:
                    return self._refresh(dict(kind="quote",observed=hit.observed_ms,visible=hit.visible_ms))
        self.done=True

    def tape(self):
        verify(self.done and self.now==self.end,"open decisions")
        return self._tape()

    def result(self,owner=None):
        return audited(self.tape(),owner)


def replay_steps(db,window,records):
    episode=Episode(db,window)
    for r in records:
        verify(r["at"]==episode.now,"clock drift")
        episode.submit(r["key"],r["decision"])
    verify(episode.records==records,"changed historical decisions")
    return episode
