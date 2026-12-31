"""One-way conditional order controller. Only venue receipts can change position.

A book consumes one ordered, scoped stream. Rebuild from the same events on recovery.
The public projection has no exchange client, dispatch, clock, ledger or notification writer.
All times are UTC seconds. Quantities are signed final exposure, not order deltas.
"""
from decimal import Decimal as D
from threading import RLock
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from services.evidence_hash import digest
from .research import observe_conditions, rule_bars
from .risk import plain_quantity as plain, position_effect

Key = Annotated[str, Field(min_length=1, max_length=192, pattern=r"^\S+$")]
Stamp = Annotated[int, Field(strict=True, ge=0)]
Amount = Annotated[D, Field(max_digits=24, decimal_places=12, allow_inf_nan=False)]
Positive = Annotated[Amount, Field(gt=0)]
Source = Literal["mark", "last", "bid", "ask", "close"]


class Fixed(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)


class Scope(Fixed):
    # No self-asserted live privilege on the public research endpoint.
    environment: Literal["replay", "observation", "nautilus"]
    account: Key
    venue: Key
    product: Key


class Factor(Fixed):
    metric: Literal["close", "volume_ratio", "taker_buy_ratio", "funding_pct", "oi_change_pct"]
    window: int = Field(strict=True, ge=1, le=2000)
    operator: Literal["gt", "gte", "lt", "lte"]
    threshold: float

    @model_validator(mode="after")
    def units(self):
        if self.metric in ("close", "funding_pct") and self.window != 1:
            raise ValueError("ONE_CLOSE_REQUIRED")
        if self.metric == "taker_buy_ratio" and not 0 <= self.threshold <= 1:
            raise ValueError("FLOW_MUST_BE_A_FRACTION")
        if self.metric == "volume_ratio" and self.threshold < 0:
            raise ValueError("NEGATIVE_VOLUME_RATIO")
        return self


class Trigger(Fixed):
    source: Source
    direction: Literal["above", "below"]
    price: Positive
    period: Literal[60, 180, 300, 900, 3600, 14400, 86400] = 900
    factors: tuple[Factor, ...] = Field(default=(), max_length=8)

    @model_validator(mode="after")
    def consistent(self):
        if self.source != "close" and self.factors:
            raise ValueError("FACTORS_REQUIRE_A_CLOSE")
        return self

    def rules(self):
        first = Factor(metric="close", window=1, operator="gt" if self.direction == "above" else "lt",
                       threshold=float(self.price))
        return (first, *self.factors)


class Plan(Fixed):
    idea: Key
    version: int = Field(strict=True, gt=0)
    start: Stamp
    until: Stamp
    ttl: int = Field(strict=True, gt=0)
    grant: int = Field(strict=True, gt=0)
    approved: Stamp | None = None
    trigger: Trigger | None  # Explicit null means an immediate research decision, never live authority.
    intent: Literal["open", "increase", "reduce", "close", "reverse"]
    target: Amount
    limit: Positive
    stop: Positive | None = None
    take: Positive | None = None
    invalidate_above: Positive | None = None
    invalidate_below: Positive | None = None

    @model_validator(mode="after")
    def geometry(self):
        if self.until <= self.start or self.approved is not None and self.approved > self.start:
            raise ValueError("INVALID_LIFETIME")
        if (self.intent == "close") != (self.target == 0):
            raise ValueError("INVALID_TARGET")
        if self.target and (not self.stop or (self.limit-self.stop)*self.target <= 0 or
                            self.take and (self.take-self.limit)*self.target <= 0):
            raise ValueError("INVALID_PROTECTION")
        if self.invalidate_above and self.invalidate_below and self.invalidate_above <= self.invalidate_below:
            raise ValueError("INVALID_INVALIDATION")
        return self

    def terms(self):
        return self.model_dump(exclude={"version", "start", "approved"})


class Event(Fixed):
    event: Key
    at: Stamp


class Prepare(Event):
    kind: Literal["prepare"]
    plan: Plan


class Market(Event):
    kind: Literal["market"]
    venue: Key
    product: Key
    source: Source
    observed: Stamp
    visible: Stamp
    price: Positive
    bars: tuple[dict, ...] = Field(default=(), max_length=2001)


class Check(Event):
    kind: Literal["check"]
    program: Key
    grant: int = Field(strict=True, gt=0)
    authorized: bool = Field(strict=True)
    risk: bool = Field(strict=True)
    valid_until: Stamp
    checked: Stamp
    position: Amount
    bound: Positive
    bid: Positive
    ask: Positive
    clear: bool = Field(strict=True)
    protection_ok: bool = Field(strict=True)
    other_entry: bool = Field(strict=True)


class Receipt(Event):
    kind: Literal["receipt"]
    client: Key
    status: Literal["sent", "ack", "partial", "filled", "cancelled", "rejected", "expired", "unknown"]
    cumulative: Amount = Field(ge=0)
    position: Amount


class Alert(Event):
    kind: Literal["alert", "clear"]
    alert: Literal["high_news", "risk"]
    product: Key
    ref: Key = "aggregate"


class Cancel(Event):
    kind: Literal["cancel", "invalidate"]
    program: Key


class Protected(Event):
    kind: Literal["protected"]
    position: Amount
    stop: Positive


class Tick(Event):
    kind: Literal["tick"]


Input = Annotated[Prepare | Market | Check | Receipt | Alert | Cancel | Protected | Tick,
                  Field(discriminator="kind")]
parse = TypeAdapter(Input)


class Trace(Fixed):
    scope: Scope
    position: Amount = D(0)
    stop: Positive | None = None
    events: list[Input] = Field(min_length=1, max_length=4096)


def close_test(trigger: Trigger, event: Market, venue: str):
    """Reuse the actual close/flow/derivatives calculator. No incomplete bars or later revisions."""
    rules = trigger.rules()
    length = max(map(rule_bars, rules))
    rows = event.bars[-length:]
    if len(rows) != length or event.observed % trigger.period:
        return None
    try:
        if (rows[-1]["close_at"] != event.observed or D(str(rows[-1]["c"])) != event.price or
                any(r["source"] != venue or r.get("sources") != [venue] or
                    r.get("available_at", event.at+1) > event.visible for r in rows)):
            return None
        for rule in rules:
            if rule.metric in ("oi_change_pct", "funding_pct"):
                for row in rows[-rule_bars(rule):]:
                    sample = row["derivatives"]
                    if not sample or sample.get("source") != venue or sample["available_at"] < sample["t"]:
                        return None
        value = observe_conditions(rows, rules, trigger.period, event.visible)
        if value is not None and value["available_at"] <= event.visible:
            return value["matched"], value["available_at"]
    except (AttributeError, KeyError, TypeError, ValueError, ArithmeticError):
        return None


class ConditionalBook:
    """Single master and at most one outstanding primary leg in one environment/account/venue/product."""
    def __init__(self, scope: Scope, position=D(0), stop=None):
        self.scope = scope
        self.position, self.stop = D(position), D(stop) if stop is not None else None
        self.protected = self.position if self.stop else D(0)
        self.was_open = bool(self.position)
        self.required_stop = self.stop
        self.plan = self.replacement = None
        self.program = self.client = None
        self.state = "terminated"
        self.triggered = self.deadline = self.submitted = self.acknowledged = None
        self.requested = self.filled = D(0)
        self.unknown = self.cancelling = self.reversing = self.quarantined = False
        self.withdraw = None
        self.seen, self.versions, self.issued, self.alerts = {}, {}, {}, set()
        self.at = self.require_after = self.market_at = 0
        self._lock = RLock()

    @property
    def remaining(self):
        return abs(self.requested)-self.filled

    def output(self, reason, effect="none", **more):
        holding = ("exiting" if self.client and self.position*self.requested < 0 else "open"
                   ) if self.position else ("closed" if self.was_open else "flat")
        return dict(reason=reason, effect=effect, state=self.state, program=self.program, client=self.client,
                    version=self.plan.version if self.plan else None, position=plain(self.position),
                    filled=plain(self.filled), remaining=plain(self.remaining), unknown=self.unknown,
                    cancelling=self.cancelling, triggered=self.triggered, deadline=self.deadline,
                    holding=holding, quarantined=self.quarantined, paused=bool(self.alerts),
                    submitted=self.submitted, acknowledged=self.acknowledged, protected=plain(self.protected), **more)

    def accept(self, raw):
        event = parse.validate_python(raw)
        identity = digest(event.model_dump(mode="json"))
        with self._lock:
            if event.event in self.seen:
                if identity == self.seen[event.event]:
                    return self.output("duplicate")
                self.quarantined = True
            if self.quarantined:
                return self.output("conflicting_receipt", "reconcile")
            if event.at < self.at:
                if isinstance(event, Receipt):
                    self.quarantined = True
                    return self.output("late_receipt", "reconcile")
                return self.output("stale_event")
            self.seen[event.event] = identity
            self.at = event.at
            return self._apply(event)

    def _apply(self, e):
        if isinstance(e, Receipt):
            return self._receipt(e)
        if isinstance(e, Protected):
            if e.position != self.position or not self.position or (
                    self.required_stop and (e.stop-self.required_stop)*self.position < 0):
                return self.output("protection_mismatch", "reconcile")
            self.protected, self.stop = self.position, e.stop
            self.required_stop = e.stop
            self.require_after = self.at
            return self.output("protection_confirmed")
        if isinstance(e, Alert):
            if e.product != self.scope.product:
                return self.output("other_product")
            key = (e.alert, e.ref)
            self.require_after = self.at
            if e.kind == "alert":
                if key in self.alerts:
                    return self.output("already_paused")
                self.alerts.add(key)
                return self.output("paused", "wake_lead")
            self.alerts.discard(key)
            return self.output("alert_cleared")
        active = self.plan and self.state not in ("terminated", "filled")
        if active and isinstance(e, Cancel):
            if self.program != e.program:
                return self.output("stale_cancel")
            self.replacement = None
            return self._cancel(e.kind)
        if active and (expired := self._expiry()):
            return self._cancel(expired)
        if active and isinstance(e, Market):
            return self._market(e)
        if (self.client and isinstance(e, Check) and e.program == self.program and
                self.require_after <= e.checked <= self.at < e.valid_until and
                (not e.authorized or e.grant != self.plan.grant or not e.risk or not e.clear or
                 not e.protection_ok or abs(self.plan.target) > e.bound)):
            self.replacement = None
            return self._cancel("precheck_revoked")
        if self.unknown:
            return self.output("unknown_order", "reconcile")
        if isinstance(e, Prepare):
            return self._prepare(e.plan)
        if not self.plan or self.state in ("terminated", "filled"):
            return self.output("inactive")
        if self.client or self.cancelling:
            return self.output("already_requested")
        if isinstance(e, Check):
            return self._check(e)
        return self.output("waiting")

    def _prepare(self, p):
        if p == self.plan and self.state not in ("filled", "terminated"):
            return self.output("cancel_pending" if self.cancelling else "kept")
        if p == self.replacement:
            return self.output("replacement_pending")
        if p.version <= self.versions.get(p.idea, 0):
            return self.output("stale_version")
        if self.at >= p.until or p.start > self.at:
            return self.output("outside_lifetime")
        if self.plan and (self.state not in ("filled", "terminated") or self.position):
            if self.plan.idea != p.idea:
                return self.output("master_exists")
            if self.cancelling or self.replacement:
                return self.output("cancel_pending")
            if self.plan.terms() == p.terms() and p.approved == self.plan.approved:
                self.versions[p.idea] = p.version
                return self.output("kept")
            if p.start < self.plan.start:
                return self.output("stale_version")
            if self.client:
                if self.plan.target*p.target <= 0 or p.intent != self.plan.intent or p.intent == "reverse":
                    return self.output("settle_first", "wake_lead")
                self.replacement = p
                self.versions[p.idea] = p.version
                return self._cancel("replace")
        return self._activate(p)

    def _activate(self, p, replacing=False):
        effect = position_effect(self.position, p.target)
        residual = replacing and p.intent == "open" and effect == "increase"
        if self.at >= p.until or (p.intent != effect and not residual):
            return self.output("recheck_position", "wake_lead")
        if (self.position and effect in ("increase", "reduce") and self.required_stop and
                (p.stop-self.required_stop)*self.position < 0):
            return self.output("stop_widening", "wake_lead")
        self.plan = p
        self.versions[p.idea] = p.version
        self.program = digest([self.scope.model_dump(), p.model_dump(mode="json")])
        self.triggered = self.deadline = self.submitted = self.acknowledged = self.client = None
        self.state, self.reversing = "prepared", effect == "reverse"
        self.withdraw = None
        self.require_after = self.market_at = self.at
        self.requested = self.filled = D(0)
        if p.trigger is None:
            self.triggered, self.deadline = p.start, min(p.until,p.start+p.ttl)
            if self.at >= self.deadline:
                return self._cancel("execution_expired")
        return self.output("prepared")

    def _expiry(self):
        if self.at >= self.plan.until:
            return "plan_expired"
        if self.deadline is not None and self.at >= self.deadline:
            return "execution_expired"

    def _cancel(self, reason):
        self.withdraw = reason
        if self.unknown:
            return self.output("unknown_order", "reconcile")
        if self.cancelling:
            return self.output("cancel_pending")
        if self.client:
            self.cancelling = True
            return self.output(reason, "cancel")
        self.state = "terminated"
        return self.output(reason)

    def _market(self, e):
        p, trig = self.plan, self.plan.trigger
        if trig is None:
            return self.output("already_triggered")
        if (e.source, e.venue, e.product) != (trig.source, self.scope.venue, self.scope.product):
            return self.output("source_mismatch")
        if not self.market_at < e.observed <= e.visible <= self.at:
            return self.output("unavailable_or_old")
        if trig.source == "close":
            test = close_test(trig, e, self.scope.venue)
            if test is None:
                return self.output("factors_unavailable")
            outcome, available = test
        else:
            outcome = e.price > trig.price if trig.direction == "above" else e.price < trig.price
            available = e.visible
        self.market_at = e.observed
        if (p.invalidate_above and e.price >= p.invalidate_above or
                p.invalidate_below and e.price <= p.invalidate_below):
            self.replacement = None
            return self._cancel("invalidation")
        if self.unknown:
            return self.output("unknown_order", "reconcile")
        if self.triggered is not None:
            return self.output("already_triggered")
        if not outcome:
            return self.output("not_met")
        self.triggered = available
        self.deadline = min(p.until, available+p.ttl)
        self.require_after = self.at
        if self.at >= self.deadline:
            return self._cancel("execution_expired")
        return self.output("triggered")

    def _check(self, e):
        p = self.plan
        if self.triggered is None:
            return self.output("not_triggered")
        if self.alerts:
            return self.output("paused")
        if self.scope.environment == "observation" or p.approved is None or not e.authorized or e.grant != p.grant:
            return self.output("unapproved", "wake_lead")
        if (e.program != self.program or not self.require_after <= e.checked <= self.at < e.valid_until or
                e.position != self.position or e.bid > e.ask or not e.risk or not e.clear or e.other_entry or
                not e.protection_ok or self.protected != self.position or
                self.position and self.required_stop and p.intent in ("increase", "reduce", "open")
                and (p.stop-self.required_stop)*self.position < 0):
            return self.output("precheck_failed", "wake_lead")
        target = D(0) if self.reversing else p.target
        delta = target-self.position
        reducing = abs(target) < abs(self.position)
        if not delta or abs(target) > e.bound:
            return self.output("size_outside")
        price = e.ask if delta > 0 else e.bid
        if (price-p.limit)*delta > 0 or (target and not reducing and
                ((price-p.stop)*target <= 0 or p.take and (p.take-price)*target <= 0)):
            return self.output("price_outside")
        phase = "exit" if self.reversing else "target"
        self.client = digest([self.program, phase])
        self.requested, self.filled = delta, D(0)
        self.issued[self.client] = D(0)
        return self.output("approved", "submit", delta=plain(delta), reduce_only=reducing, limit=plain(p.limit))

    def _receipt(self, e):
        if e.client != self.client:
            if e.client in self.issued and self.issued[e.client] != e.cumulative:
                self.quarantined = True
                return self.output("late_fill_conflict", "reconcile")
            return self.output("not_active_primary")
        amount = e.cumulative
        change = amount-self.filled
        expected = self.position+(change if self.requested > 0 else -change)
        if (e.status == "unknown" or expected != e.position or change < 0 or change > self.remaining or
                e.status in ("sent", "rejected") and self.acknowledged is not None or
                e.status in ("rejected", "sent", "ack") and amount or
                e.status == "filled" and amount != abs(self.requested) or
                e.status == "partial" and not 0 < amount < abs(self.requested)):
            self.unknown = True
            return self.output("unconfirmed", "reconcile")
        if e.status == "sent":
            self.submitted = self.submitted or self.at
            if self.unknown:
                return self.output("unknown_order", "reconcile")
            return self.output("sent")
        self.unknown = False
        self.acknowledged = self.acknowledged or self.at
        self.filled = self.issued[e.client] = amount
        self.position = expected
        self.was_open |= bool(self.position)
        if not self.position:
            self.protected, self.stop, self.required_stop = D(0), None, None
        elif change and self.requested*self.position > 0:
            if not self.required_stop or (self.plan.stop-self.required_stop)*self.position > 0:
                self.required_stop = self.plan.stop
        if e.status in ("ack", "partial"):
            self.state = "working" if not amount else "partially_filled"
            if self.withdraw or self._expiry():
                return self._cancel(self.withdraw or self._expiry())
            return self.output("accepted", delta_filled=plain(change))
        self.client, self.cancelling = None, False
        self.state = "filled" if self.remaining == 0 else "terminated"
        replacement, self.replacement = self.replacement, None
        if self.reversing and not self.position and self.state == "filled" and not self.withdraw and not self._expiry():
            self.reversing = False
            self.state = "prepared"
            self.require_after = self.at+1
            self.submitted = self.acknowledged = None
            return self.output("independent_recheck", delta_filled=plain(change))
        if replacement and self.state != "filled" and e.status == "cancelled":
            return self._activate(replacement, replacing=True)
        return self.output("settled", delta_filled=plain(change))


def project(trace: Trace):
    book = ConditionalBook(trace.scope, trace.position, trace.stop)
    results = [book.accept(e) for e in trace.events]
    return dict(read_only=True, position=plain(book.position), results=results)
