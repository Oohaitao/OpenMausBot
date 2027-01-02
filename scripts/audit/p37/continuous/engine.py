"""BTCUSDT perpetual replay. Only the caller owns the clock, inputs and receipts."""
from collections import Counter
from dataclasses import asdict, dataclass
from decimal import Decimal as D, ROUND_CEILING, ROUND_FLOOR
import json
from pathlib import Path

from investment.risk import verify_exit_prices, verify_take_distance
from investment.replay_risk import ReplayRisk

FILTERS = json.loads((Path(__file__).resolve().parents[2] / "p36/contract.json").read_text())["filters"]
TICK, STEP, MIN_QTY, MIN_VALUE = map(D, (FILTERS[k] for k in ("tick_size", "step_size", "min_qty", "min_notional")))
MAKER, TAKER = D(".0002"), D(".0005")
INITIAL = D(10000)
SIDES = {"long": 1, "short": -1}
COUNTERS = ("placed filled replaced expired invalidate_above invalidate_below cancelled market_entry "
            "risk_rejected format_errors ambiguous_bars funding_missing").split()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def number(value):
    require(type(value) in (int, float, D), "INVALID_NUMBER")
    n = D(str(value))
    require(n.is_finite() and abs(n) < 10**12 and n.as_tuple().exponent >= -18, "INVALID_NUMBER")
    return n


def price(value):
    n = number(value)
    require(n > 0 and not n % TICK, "PRICE_PRECISION")
    return n


def check_wake(action, current):
    minutes = action.get("next_check_minutes")
    require(type(minutes) is int and 60 <= minutes <= 240, "CHECK_WINDOW")
    above, below = action.get("wake_price_above"), action.get("wake_price_below")
    if above is not None:
        require(price(above) > current, "ALERT_ABOVE")
    if below is not None:
        require(price(below) < current, "ALERT_BELOW")
    return minutes, above, below


@dataclass
class Fill:
    price: D
    bps: D
    source: str
    rate: D = TAKER


def sweep(bar, side, qty, anchor=None):
    """Use actual minute quotes for discretionary trades, rebase spread for triggers."""
    ref = anchor if anchor is not None else bar["open"]
    quote = bar.get("ask" if side > 0 else "bid")
    depth = bar.get("ask_depth" if side > 0 else "bid_depth")
    if not quote or not depth or depth <= 0 or not bar.get("bid") or not bar.get("ask"):
        px = ref * (1 + side * D(".0004"))
        source = "fallback_4bps"
    else:
        require(bar["ask"] >= bar["bid"] > 0, "INVALID_BOOK")
        if anchor is not None:
            quote = ref + side * (bar["ask"] - bar["bid"]) / 2
        impact = min(D(".0025"), max(D(".0001"), qty / (depth * 20)))
        px = quote * (1 + side * impact)
        source = "orderbook"
    px = (px / TICK).to_integral_value(rounding=ROUND_CEILING if side > 0 else ROUND_FLOOR) * TICK
    return Fill(px, (px / ref - 1) * side * 10000, source)


@dataclass
class Order:
    side: int
    kind: str
    qty: D
    leverage: int
    stop: D
    take: D | None
    submitted: int
    limit: D | None = None
    trigger: D | None = None
    above: D | None = None
    below: D | None = None
    expires: int | None = None
    triggered: bool = False


@dataclass
class Position:
    side: int
    leverage: int
    qty: D
    avg: D
    stop: D
    take: D | None
    fees: D
    funding: D
    lots: list

    def margin(self):
        return self.qty * self.avg / self.leverage


class Account:
    def __init__(self, policy: ReplayRisk):
        self.policy = policy
        self.pos = self.pending = self.delayed = None
        self.cash = self.peak = INITIAL
        self.drawdown = self.fees = self.funding = D(0)
        self.counts = Counter(dict.fromkeys(COUNTERS, 0))
        self.events, self.trades = [], []

    def equity(self, mark):
        p = self.pos
        return self.cash + ((mark - p.avg) * p.qty * p.side if p else 0)

    def record(self, t, event, **details):
        self.events.append(dict(t=t, event=event, **details))
        self.counts[event] += 1

    def validate(self, o, px, rate, mark=None):
        p, limits, s = self.pos, self.policy.limits, o.side
        require(not p or (p.side == s and p.leverage == o.leverage), "CLOSE_FIRST_OR_KEEP_LEVERAGE")
        require(type(o.leverage) is int and limits.min_leverage <= o.leverage <= limits.max_leverage, "LEVERAGE")
        require(o.qty >= MIN_QTY and o.qty * px >= MIN_VALUE and not o.qty % STEP, "SIZE")
        margin = o.qty * px / o.leverage
        equity = self.equity(mark or px)
        total = margin + (p.margin() if p else 0)
        fee = px * rate * o.qty
        require(margin <= equity * limits.entry_margin_cap and total <= equity * limits.total_margin_cap
                and total + fee <= equity, "MARGIN")
        require(not p or (o.stop - p.stop) * s >= 0, "STOP_LOOSENED")
        verify_exit_prices(s, o.stop, o.take, px, leverage=o.leverage, entry_limits=limits)
        loss = ((px - o.stop) * s + px * rate + o.stop * TAKER) * o.qty
        require(loss <= margin * limits.stop_risk_cap, "STOP_RISK")
        if p:
            avg = (p.avg * p.qty + px * o.qty) / (p.qty + o.qty)
            combined = loss + p.fees + p.qty * ((p.avg - o.stop) * s + o.stop * TAKER)
            require(combined <= total * limits.stop_risk_cap, "COMBINED_STOP_RISK")
            if o.take is not None:
                verify_take_distance(s, o.take, avg, limits, o.leverage)

    def order(self, a, now, current):
        require(isinstance(a.get("side"), str), "SIDE")
        s = SIDES.get(a.get("side"))
        require(s, "SIDE")
        kind = "market_entry" if a["action"] == "market_entry" else a.get("order_type")
        require((kind=="market_entry" and a["action"]=="market_entry") or kind in ("limit", "stop_limit"),
                "ENTRY_TYPE")
        limit = trigger = above = below = expires = None
        if kind != "market_entry":
            limit = price(a.get("limit_price"))
            if kind == "limit":
                require((current - limit) * s > 0 and a.get("trigger_price") is None, "LIMIT_DIRECTION")
            else:
                trigger = price(a.get("trigger_price"))
                require((trigger - current) * s > 0 and (limit - trigger) * s >= 0, "STOP_LIMIT_DIRECTION")
            if a.get("invalidate_above") is not None:
                above = price(a["invalidate_above"])
                require(above > current, "INVALIDATE_ABOVE")
            if a.get("invalidate_below") is not None:
                below = price(a["invalidate_below"])
                require(below < current, "INVALIDATE_BELOW")
            ttl = a.get("ttl_minutes")
            require(type(ttl) is int and ttl > 0, "TTL")
            expires = now + 60 * ttl
        px, lev = limit or current, a.get("leverage")
        limits = self.policy.limits
        require(type(lev) is int and limits.min_leverage <= lev <= limits.max_leverage, "LEVERAGE")
        pct = number(a.get("margin_pct")) / 100
        require(0 < pct <= limits.entry_margin_cap, "ENTRY_MARGIN")
        qty = (self.equity(current) * pct * lev / px // STEP) * STEP
        take = price(a["take_profit"]) if a.get("take_profit") is not None else self.pos.take if self.pos else None
        order = Order(s, kind, qty, lev, price(a.get("stop_loss")), take, now, limit, trigger, above, below, expires)
        self.validate(order, px, MAKER if kind == "limit" else TAKER, current)
        return order

    def submit(self, a, now, current):
        action, p = a["action"], self.pos
        if action == "wait":
            return
        if action == "cancel":
            require(self.pending, "NO_CONDITIONAL")
            self.pending = None
            self.record(now, "cancelled")
        elif action == "protect":
            require(p, "FLAT")
            stop = price(a.get("stop_loss"))
            require((stop - p.stop) * p.side >= 0 and (current - stop) * p.side > 0, "STOP_LOOSENED_OR_CROSSED")
            if a.get("take_profit") is not None:
                take = price(a["take_profit"])
                require((take - current) * p.side > 0, "TAKE_CROSSED")
                verify_take_distance(p.side, take, p.avg, self.policy.limits, p.leverage)
                p.take = take
            p.stop = stop
            self.record(now, "protected", stop=stop, take=p.take)
        elif action in ("close", "reduce"):
            require(p and not self.delayed, "NO_AVAILABLE_POSITION")
            qty = p.qty if action == "close" else p.qty * number(a.get("reduce_pct")) / 100 // STEP * STEP
            require(qty > 0 and (action == "close" or qty < p.qty), "REDUCE_SIZE")
            self.delayed = (now + 60, action, qty)
        else:
            require(action in ("market_entry", "conditional_entry") and not self.delayed, "INVALID_ACTION")
            order = self.order(a, now, current)
            if action == "market_entry":
                require(not self.pending, "CANCEL_CONDITIONAL_FIRST")
                self.delayed = (now + 60, action, order)
            else:
                if self.pending:
                    self.record(now, "replaced", original=self.pending.submitted)
                self.pending = order
                self.record(now, "placed", order=asdict(order))

    def enter(self, t, o, fill):
        self.policy.check_current()
        try:
            self.validate(o, fill.price, fill.rate)
        except ValueError as e:
            self.record(t, "risk_rejected", reason=str(e), order=o.submitted)
            return
        p = self.pos
        fee = fill.price * fill.rate * o.qty
        self.cash -= fee
        self.fees += fee
        lot = dict(t=t, kind=o.kind, qty=o.qty, price=fill.price, bps=fill.bps, source=fill.source, fee=fee)
        if p:
            p.avg = (p.avg * p.qty + o.qty * fill.price) / (p.qty + o.qty)
            p.qty += o.qty
            p.fees += fee
            p.stop, p.take = o.stop, o.take
            p.lots.append(lot)
        else:
            self.pos = Position(o.side, o.leverage, o.qty, fill.price, o.stop, o.take, fee, D(0), [lot])
        self.record(t, "market_entry" if o.kind == "market_entry" else "filled",
                    side=o.side, entry=lot.copy(), stop=o.stop, take=o.take)

    def exit(self, t, qty, fill, reason):
        p = self.pos
        fraction = qty / p.qty
        fee = qty * fill.price * fill.rate
        cost, funding = p.fees * fraction, p.funding * fraction
        gross = p.side * (fill.price - p.avg) * qty
        self.cash += gross - fee
        self.fees += fee
        legs = [dict(lot, qty=lot["qty"] * fraction, fee=lot["fee"] * fraction) for lot in p.lots]
        self.trades.append(dict(side=p.side, qty=qty, entries=legs, avg=p.avg, exit_at=t, reason=reason,
                                minutes=(t - p.lots[0]["t"]) // 60, exit=asdict(fill), gross=gross,
                                entry_fee=cost, exit_fee=fee, funding_paid=funding, net=gross-fee-cost-funding))
        self.record(t, reason, price=fill.price, qty=qty, net=gross-fee-cost-funding)
        if qty == p.qty:
            self.pos = None
            # An outstanding add belongs to this position only. Never reopen it
            # as an independent trade after its protection or exit fired.
            if self.pending:
                self.record(t, "cancelled", original=self.pending.submitted, reason="position_closed")
                self.pending = None
            if self.delayed:
                self.delayed = None
        else:
            p.qty -= qty
            p.fees -= cost
            p.funding -= funding
            for lot in p.lots:
                lot["qty"] *= 1 - fraction
                lot["fee"] *= 1 - fraction

    def protection(self, t, bar):
        p = self.pos
        if not p:
            return
        low, high, s = bar["low"], bar["high"], p.side
        stop = low <= p.stop if s > 0 else high >= p.stop
        take = p.take is not None and (high >= p.take if s > 0 else low <= p.take)
        if stop:
            if take:
                best = p.qty * (s * (p.take - p.avg) - p.take * MAKER) - p.fees - p.funding
                self.record(t, "ambiguous_bars", alternative_take=p.take, alternative_net=best)
            ref = (min if s > 0 else max)(bar["open"], p.stop)
            self.exit(t, p.qty, sweep(bar, -s, p.qty, ref), "stop_loss")
        elif take:
            self.exit(t, p.qty, Fill(p.take, D(0), "take_profit", MAKER), "take_profit")

    def conditional(self, t, bar):
        o = self.pending
        if not o:
            return
        high, low, s = bar["high"], bar["low"], o.side
        # If the opening print already executes the order, a later opposite
        # extreme cannot cancel it. Otherwise order competing barriers by
        # direction and distance. Unknown opposite-side path cancels first.
        direction = -s if o.kind == "limit" else s
        barrier = o.trigger or o.limit
        hit = high >= barrier if direction > 0 else low <= barrier
        opens = (bar["open"] - barrier) * direction >= 0
        if not o.triggered:
            candidates = [(1, o.above, "invalidate_above"), (-1, o.below, "invalidate_below")]
            for sign, threshold, reason in candidates:
                if not threshold or not (high >= threshold if sign > 0 else low <= threshold):
                    continue
                if hit:
                    if sign == direction and (threshold-barrier)*direction > 0:
                        continue
                    if sign != direction and opens:
                        continue
                self.record(t, reason, original=o.submitted, high=high, low=low, threshold=threshold,
                            competing_touch=hit)
                self.pending = None
                return
        if o.kind == "limit":
            if (low > o.limit if s > 0 else high < o.limit):
                return
            fill = Fill(o.limit, D(0), "limit", MAKER)
        else:
            anchor = bar["open"]
            if not o.triggered:
                if (high < o.trigger if s > 0 else low > o.trigger):
                    return
                anchor = (max if s > 0 else min)(o.trigger, anchor)
                o.triggered = True
            fill = sweep(bar, s, o.qty, anchor)
            if (fill.price - o.limit) * s > 0:
                return
        self.pending = None
        self.enter(t, o, fill)
        self.protection(t, bar)

    def step(self, t, bar):
        start = len(self.events)
        p = self.pos
        if p and t % 28800 == 0:
            rate, mark = bar.get("funding_rate"), bar.get("mark")
            if rate is None or not mark:
                self.record(t, "funding_missing")
            else:
                paid = p.side * p.qty * mark * rate
                p.funding += paid
                self.funding += paid
                self.cash -= paid
                self.record(t, "funding", paid=paid, rate=rate, mark=mark)
        if p and ((bar["open"]-p.stop)*p.side <= 0 or
                  (p.take and (bar["open"]-p.take)*p.side >= 0)):
            self.protection(t, bar)
        if self.delayed and t >= self.delayed[0]:
            _, kind, value = self.delayed
            self.delayed = None
            if kind == "market_entry":
                self.enter(t, value, sweep(bar, value.side, value.qty))
            else:
                if kind == "close":
                    value = p.qty
                self.exit(t, value, sweep(bar, -p.side, value), kind)
        self.protection(t, bar)
        self.conditional(t, bar)
        if self.pending and t + 60 >= self.pending.expires:
            self.record(t + 60, "expired", original=self.pending.submitted)
            self.pending = None
        equity = self.equity(bar.get("mark") or bar["close"])
        self.peak = max(self.peak, equity)
        self.drawdown = max(self.drawdown, 1 - equity / self.peak)
        return [row["event"] for row in self.events[start:] if row["event"] not in
                ("funding", "funding_missing", "ambiguous_bars", "market_entry", "reduce", "close")]

    def snapshot(self, mark):
        reserved = self.pending.qty * self.pending.limit / self.pending.leverage if self.pending else D(0)
        return dict(equity=self.equity(mark), cash=self.cash, reserved=reserved,
                    position=asdict(self.pos) if self.pos else None, pending=asdict(self.pending) if self.pending else None,
                    delayed=bool(self.delayed))
