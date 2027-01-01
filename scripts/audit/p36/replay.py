"""Closed-minute virtual clock. The model-facing interface is tool(view, request) only."""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from decimal import Decimal as D, InvalidOperation

from admission import KEY_ONLY, PRIOR, check_exclusion, usable_key
from guard import ROOT, digest, guarded, iso, load, require, stamp
from quality import (A, B, BAR, FLOW, PLAN, COLUMNS, check_grid, check_site, fingerprint,
                     query, selection, matches)

DEV = tuple(map(stamp, PLAN["development"]))
ACCEPTED = "d4abd299f04d3122cf0740a523d1a2ea0deac3a8aad10f3a6ac12bf1c8fc38a5"
LENGTH = 14400
PERIODS = (1, 3, 5, 15, 30, 60, 120, 240)
ACTIVE = ContextVar("p36_audit", default=False)


@contextmanager
def replay_guard(*, learning=False):
    version = PLAN["policyVersion"]
    if learning:
        scope = load(ROOT/"learning-scope.json")
        require(scope["prior"] == version and scope["holdoutAuthorized"] is False
                and scope["calendar"] == digest((ROOT/"calendar.json").read_bytes())
                and scope["development"] == PLAN["development"] and scope["quality"] == ACCEPTED,
                "DEVELOPMENT_SCOPE_DRIFT")
        version = scope["policyVersion"]
        require(isinstance(version,str) and len(version)==64, "UNBOUND_POLICY")
    with guarded(version) as policy:
        require(digest((ROOT/"quality.json").read_bytes()) == ACCEPTED, "MISSING_ADMISSION")
        certificate = load(ROOT/"quality.json")
        require(certificate["accepted"] is True and certificate["originalReport"] == PRIOR
                and digest((ROOT/"admission-rule.json").read_bytes()) == certificate["rule"], "ADMISSION_DRIFT")
        check_exclusion(load(ROOT/"quality-rejected.json"), PLAN)
        check_site()
        token = ACTIVE.set(True)
        try:
            yield policy
        finally:
            ACTIVE.reset(token)


def key_scan():
    """The whole 30-day run uses only UTC keys, without requesting any market field."""
    require(ACTIVE.get(), "AUDIT_GUARD_REQUIRED")
    proofs = []
    for table in (BAR, FLOW):
        rows = query(f"SELECT toUnixTimestamp64Milli(ts) {selection(table,A,B)} ORDER BY ts")
        check_grid((r[0] for r in rows), A, B)
        proofs.append(digest(rows))
    require(len(set(proofs)) == 1, "KEY_MISMATCH")
    omitted = [t for t in range(A, B, 60) if not usable_key(t)]
    require(omitted == [KEY_ONLY], "UNEXPECTED_EXCLUSION")
    return dict(minutes=(B-A)//60, inventoryOnly=len(omitted), keyDigest=proofs[0])


@dataclass(frozen=True, slots=True, repr=False)
class Values:
    t: int
    open: D
    high: D
    low: D
    close: D
    volume: D
    quote: D
    trades: int
    buy: D
    sell: D
    buy_quote: D
    sell_quote: D
    delta: D


@dataclass(frozen=True, slots=True, repr=False)
class Minute(Values):
    closed: int
    bar_version: int
    flow_version: int
    bar_at: int
    flow_at: int
    proof: str

    @property
    def late(self):
        return max(self.bar_at, self.flow_at) > self.t*1000+120000

    def visible(self):
        return Values(*(getattr(self, k) for k in Values.__slots__))


def validate_pair(row, expected):
    require(usable_key(row.t) and row.t == expected, "GAP_OR_OUT_OF_ORDER")
    require(row.closed == 1 and min(row.bar_version, row.flow_version) > 0
            and min(row.bar_at, row.flow_at) >= (row.t+60)*1000, "NOT_CLOSED")
    require(all(x.is_finite() for x in (row.open, row.close, row.high, row.low, row.volume, row.quote,
            row.buy, row.sell, row.buy_quote, row.sell_quote, row.delta)) and row.low > 0
            and row.low <= min(row.open, row.close) <= max(row.open,row.close) <= row.high
            and min(row.volume, row.quote, row.buy, row.sell, row.buy_quote, row.sell_quote, row.trades) >= 0,
            "INVALID_MINUTE")
    require(all(matches(float(x), float(y), float(z), sign) for x,y,z,sign in (
        (row.buy, row.sell, row.volume, 1), (row.buy_quote, row.sell_quote, row.quote, 1),
        (row.buy, row.sell, row.delta, -1))), "INCONSISTENT_FLOW")


@dataclass(frozen=True, slots=True, repr=False)
class Tape:
    start: int
    rows: tuple[Minute, ...]

    def __post_init__(self):
        require(self.start in DEV and type(self.start) is int, "UNREGISTERED_WINDOW")
        require(type(self.rows) is tuple and len(self.rows) <= 240, "WINDOW_LENGTH")
        for i, row in enumerate(self.rows):
            require(type(row) is Minute, "GAP")
            validate_pair(row, self.start+i*60)


def load_window(start):
    require(type(start) is int and start in DEV, "UNREGISTERED_WINDOW")
    require(ACTIVE.get(), "AUDIT_GUARD_REQUIRED")
    originals = load(ROOT/"quality-rejected.json")["windowDigests"][iso(start)]
    values, metadata = [], []
    for name in (BAR, FLOW):
        closed = "is_closed" if name == BAR else "1"
        rows = query(f"""SELECT toUnixTimestamp64Milli(ts),version,toUnixTimestamp64Milli(ingested_at),
            {closed},{fingerprint(name)},{','.join(COLUMNS[name])}
            {selection(name,start,start+LENGTH,final=False)} ORDER BY ts""")
        require([r[0] for r in rows] == list(range(start*1000,(start+LENGTH)*1000,60000)),
                "GAP_DUPLICATE_OR_OUT_OF_ORDER")
        metadata.append([r[:5] for r in rows])
        values.append([r[5:] for r in rows])
    require(digest(metadata) == originals, "WINDOW_VERSION_CHANGED")
    minutes = []
    for b, f, bm, fm in zip(*values, *metadata, strict=True):
        minutes.append(Minute(bm[0]//1000, *(D(str(x)) for x in b[:6]), b[6],
                              *(D(str(x)) for x in f[:5]), b[7], bm[1], fm[1], bm[2], fm[2],
                              digest([bm,fm])))
    return Tape(start, tuple(minutes))


def aggregate(rows, source):
    first, last = rows[0], rows[-1]
    bounds = dict(start=first.t, end=last.t+60)
    if source == BAR:
        return dict(**bounds, open=str(first.open), high=str(max(r.high for r in rows)),
                    low=str(min(r.low for r in rows)), close=str(last.close),
                    volume=str(sum(r.volume for r in rows)), quote=str(sum(r.quote for r in rows)),
                    trades=sum(r.trades for r in rows))
    if source == FLOW:
        return dict(**bounds, **{k: str(sum(getattr(r,k) for r in rows))
                                for k in ("buy", "sell", "buy_quote", "sell_quote", "delta")})
    require(source == "derived", "FORBIDDEN_SOURCE")
    volume = sum(r.volume for r in rows)
    return dict(**bounds, cumulativeDelta=str(sum(r.delta for r in rows)),
                buyShare=str(sum(r.buy for r in rows)/volume) if volume else None,
                quotePerUnit=str(sum(r.quote for r in rows)/volume) if volume else None,
                change=str(last.close/first.open-1))


@dataclass(frozen=True, slots=True, repr=False)
class Window:
    start: int
    minutes: tuple[Values, ...]

    def __post_init__(self):
        require(type(self.start) is int and self.start in DEV and type(self.minutes) is tuple
                and len(self.minutes) <= 240, "UNREGISTERED_WINDOW")
        require(all(type(m) is Values and m.t == self.start+i*60 for i,m in enumerate(self.minutes)),
                "GAP_OR_PRIVATE_METADATA")

    @property
    def now(self):
        return self.start+len(self.minutes)*60

    def read(self, source, start, end, minutes=1):
        require(type(source) is str and source in (BAR, FLOW, "derived"), "FORBIDDEN_SOURCE")
        require(type(start) is type(end) is int and start%60 == end%60 == 0
                and self.start <= start < end <= self.now, "NOT_VISIBLE")
        require(type(minutes) is int and minutes in PERIODS, "INVALID_PERIOD")
        width = minutes*60
        first = ((start+width-1)//width*width-self.start)//60
        stop = (end-self.start)//60
        return [aggregate(self.minutes[i:i+minutes],source) for i in range(first,stop-minutes+1,minutes)]


def tool(view, request):
    require(type(view) is Window and type(request) is dict
            and set(request) == {"source","minutes","start","end"}, "FORBIDDEN_QUERY")
    return dict(asOf=view.now, data=view.read(**request))


def market(view):
    """Compact, completed facts only. Omit receipt clocks, revisions and future hashes."""
    require(type(view) is Window and view.minutes, "GAP")
    out = dict(asOf=view.now, source="Binance BTCUSDT perpetual", reconstruction="closed minutes",
               start=view.start, last=aggregate(view.minutes[-1:],BAR),
               flow=aggregate(view.minutes[-1:],FLOW), window=aggregate(view.minutes,"derived"))
    for width in (5, 15, 60):
        out[f"bars{width}m"] = view.read(BAR,view.start,view.now,width)[-4:]
        out[f"flow{width}m"] = view.read(FLOW,view.start,view.now,width)[-4:]
    return out


@dataclass(frozen=True, slots=True)
class Alarm:
    due: int
    field: str | None = None
    op: str | None = None
    threshold: str | None = None

    def validate(self, now, end):
        require(type(self.due) is int and self.due % 60 == 0 and now < self.due <= end, "INVALID_DEADLINE")
        if self.field is None:
            require(self.op is self.threshold is None, "INCOMPLETE_TRIGGER")
            return
        require(self.field in ("close", "high", "low", "delta", "volume", "buy", "sell")
                and self.op in ("gte","lte") and type(self.threshold) is str and len(self.threshold)<=48,
                "INVALID_TRIGGER")
        try:
            require(D(self.threshold).is_finite(), "INVALID_THRESHOLD")
        except InvalidOperation:
            raise ValueError("INVALID_THRESHOLD") from None

    def fires(self, last):
        if self.field is None:
            return False
        x = getattr(last,self.field)
        return x >= D(self.threshold) if self.op == "gte" else x <= D(self.threshold)


class Clock:
    """Advance evaluator time only. A pending decision blocks the clock until sealed."""
    def __init__(self, tape):
        require(type(tape) is Tape, "INVALID_TAPE")
        self._tape = tape
        self._now = tape.start
        self._minutes = ()
        self._alarm = None
        self._pending = None
        self._answers = {}
        self._done = False

    @property
    def now(self):
        return self._now

    @property
    def end(self):
        return self._tape.start + LENGTH

    @property
    def pending(self):
        return dict(self._pending) if self._pending else None

    def view(self):
        return Window(self._tape.start, self._minutes)

    def advance(self, at):
        require(type(at) is int and at%60 == 0 and self.now <= at <= self.end, "INVALID_CUTOFF")
        require(not self._done and self._pending is None, "DECISION_PENDING_OR_ENDED")
        require(not self._due(), "UNCONSUMED_EVENT")
        n = (at-self._tape.start)//60
        require(n <= len(self._tape.rows), "GAP")
        for item in self._tape.rows[len(self._minutes):n]:
            self._minutes += (item.visible(),)
            self._now += 60
            if self._alarm and (self._alarm.fires(item) or self.now == self._alarm.due):
                break

    def _due(self):
        return (self._alarm is not None and self.now > self._last_answer_at()
                and (self.now == self._alarm.due or self._alarm.fires(self._minutes[-1])))

    def next_event(self):
        if self._done or self._pending:
            return self.pending
        if self._alarm is None:
            require(self.now <= self._tape.start+3600, "MISSED_INITIAL_EVENT")
            self.advance(self._tape.start+3600)
            kind = "initial"
        else:
            if not self._due():
                self.advance(min(self._alarm.due,self._tape.start+len(self._tape.rows)*60))
            if self.now == self.end:
                kind = "end"
            elif self.now > self._last_answer_at() and self._alarm.fires(self._minutes[-1]):
                kind = "trigger"
            else:
                require(self.now == self._alarm.due, "GAP")
                kind = "expiry"
        facts = digest(market(self.view()))
        self._pending = dict(id=digest([self._tape.start,self.now,kind,facts,list(self._answers)]),
                             at=self.now, kind=kind, input=facts)
        return self.pending

    def _last_answer_at(self):
        return self._answers[next(reversed(self._answers))]["at"]

    def answer(self, event_id, receipt, alarm):
        require(type(receipt) is str and bool(receipt.strip()), "MISSING_RECEIPT")
        require(alarm is None or type(alarm) is Alarm, "INVALID_ALARM")
        response = dict(receipt=digest(receipt), alarm=asdict(alarm) if alarm else None)
        if event_id in self._answers:
            require(self._answers[event_id]["response"] == response, "ANSWER_CONFLICT")
            return False
        require(self._pending and self._pending["id"] == event_id, "UNKNOWN_EVENT")
        if alarm is not None:
            alarm.validate(self.now, self.end)
        self._seal(response, alarm)
        return True

    def _seal(self, response, alarm):
        from copy import deepcopy
        self._answers[self._pending["id"]] = dict(**self._pending, response=deepcopy(response))
        self._pending = None
        self._alarm = alarm
        self._done = alarm is None

    def checkpoint(self):
        from copy import deepcopy
        payload = dict(start=self._tape.start, at=self.now, prefix=digest([m.proof for m in self._tape.rows[:len(self._minutes)]]),
                       answers=deepcopy(list(self._answers.values())), pending=self.pending)
        return dict(**payload, digest=digest(payload))

    @classmethod
    def restore(cls, tape, data):
        require(data.get("start") == tape.start and data.get("digest") ==
                digest({k:v for k,v in data.items() if k!="digest"}), "CORRUPT_CHECKPOINT")
        c = cls(tape)
        for record in data["answers"]:
            event = c.next_event()
            require(event and record == {**event, "response":record["response"]}, "EVENT_DRIFT")
            response = record["response"]
            alarm = Alarm(**response["alarm"]) if response["alarm"] is not None else None
            if alarm:
                alarm.validate(c.now, c.end)
            c._seal(response.copy(), alarm)
        if data["pending"]:
            require(c.next_event() == data["pending"], "PENDING_DRIFT")
        elif c.now != data["at"]:
            c.advance(data["at"])
        require(c.checkpoint() == data, "REPLAY_DRIFT")
        return c
