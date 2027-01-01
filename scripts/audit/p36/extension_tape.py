"""Frozen extension: read exactly one admitted development window under the current account."""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from decimal import Decimal as D

from extension_calendar import ADDED, partition
from guard import ROOT, require, load, digest, stamp, iso
from memory_audit import published
from preflight import fingerprint as file_hash
from quality import PLAN, BAR, FLOW, COLUMNS, selection, query, fingerprint
from replay import (ACTIVE, LENGTH, Minute, Values, Window, aggregate, validate_pair, replay_guard)

CALENDAR = "657e6a0ff5b2de4ee7a70d7f2c588cdc6e0633d532ff5a3f26b3d849a3c9b40b"
STARTS = tuple(map(stamp,ADDED))
_CURRENT = ContextVar("p36_additional_development", default=None)


def verify_scope(index, calendar):
    require(type(index) is int and index in (0,1),"UNREGISTERED_DEVELOPMENT_WINDOW")
    require(file_hash("extension-calendar.json")==CALENDAR and calendar==load(ROOT/"extension-calendar.json")
            and not calendar["holdoutAuthorized"] and
            all(calendar[k]==v for k,v in partition(PLAN).items()),"CHANGED_PARTITION")
    if index==1:
        # Only the committed, inconclusive, non-refuted first pair permits the second paired window.
        verdict=published("extension-1-verdict.json")
        require(not verdict["holdoutAuthorized"] and verdict["disposition"]=="insufficient" and
                not verdict["verdict"]["counterexample"] and not verdict["verdict"]["supported"] and
                verdict["registration"]==file_hash("extension-pair.json") and
                verdict["result"]==file_hash("extension-1-result.json") and
                verdict["check"]==file_hash("extension-1-check.json"),"SECOND_WINDOW_LOCKED")
    start=STARTS[index]
    require(iso(start) not in calendar["holdout"]+PLAN["holdout"] and
            calendar["versions"][iso(start)]==load(ROOT/"quality-rejected.json")["windowDigests"][iso(start)],
            "UNVERIFIED_DEVELOPMENT")
    return start


@contextmanager
def admitted(index):
    require(_CURRENT.get() is None,"CROSS_WINDOW")
    calendar=published("extension-calendar.json")
    start=verify_scope(index,calendar)
    with replay_guard(learning=True) as policy:
        require(policy.version==calendar["policyVersion"],"ACCOUNT_POLICY_DRIFT")
        token=_CURRENT.set((start,calendar["versions"][iso(start)],policy))
        try:
            yield policy
        finally:
            _CURRENT.reset(token)


def scope(start):
    gate=_CURRENT.get()
    require(ACTIVE.get() and gate and type(start) is int and start==gate[0],"UNREGISTERED_WINDOW")
    return gate


@dataclass(frozen=True,slots=True,repr=False)
class Tape:
    start:int
    rows:tuple[Minute,...]

    def __post_init__(self):
        scope(self.start)
        require(type(self.rows) is tuple and len(self.rows)==240,"FULL_WINDOW_REQUIRED")
        for i,row in enumerate(self.rows):
            require(type(row) is Minute,"UNKNOWN_ORIGINAL")
            validate_pair(row,self.start+60*i)


def load_window(start):
    _,originals,_=scope(start)
    data=[]
    metadata=[]
    for name in (BAR,FLOW):
        closed="is_closed" if name==BAR else "1"
        rows=query(f"""SELECT toUnixTimestamp64Milli(ts),version,toUnixTimestamp64Milli(ingested_at),
                {closed},{fingerprint(name)},{','.join(COLUMNS[name])}
                {selection(name,start,start+LENGTH,final=False)} ORDER BY ts""")
        require([r[0] for r in rows]==list(range(start*1000,(start+LENGTH)*1000,60000)),"MINUTE_GRID")
        metadata.append([r[:5] for r in rows])
        data.append([r[5:] for r in rows])
    require(digest(metadata)==originals,"WINDOW_VERSION_CHANGED")
    rows=tuple(Minute(bm[0]//1000,*(D(str(x)) for x in b[:6]),b[6],*(D(str(x)) for x in f[:5]),
                      b[7],bm[1],fm[1],bm[2],fm[2],digest([bm,fm]))
               for b,f,bm,fm in zip(*data,*metadata,strict=True))
    return Tape(start,rows)


@dataclass(frozen=True,slots=True,repr=False)
class Prefix(Window):
    def __post_init__(self):
        scope(self.start)
        require(type(self.minutes) is tuple and len(self.minutes)<=240 and
                all(type(row) is Values and row.t==self.start+i*60 for i,row in enumerate(self.minutes)),
                "INVALID_PUBLIC_PREFIX")


def prefix(tape,n):
    require(type(tape) is Tape and type(n) is int and 60<=n<=240,"OUT_OF_SCOPE")
    return Prefix(tape.start,tuple(x.visible() for x in tape.rows[:n]))


def tool(view,request):
    require(type(view) is Prefix and type(request) is dict and
            set(request)=={"source","minutes","start","end"},"FORBIDDEN_QUERY")
    scope(view.start)
    return dict(asOf=view.now,data=view.read(**request))


def market(view):
    require(type(view) is Prefix and view.minutes,"MISSING_MARKET")
    scope(view.start)
    result=dict(asOf=view.now,source="Binance BTCUSDT perpetual",reconstruction="closed minutes",
                start=view.start,last=aggregate(view.minutes[-1:],BAR),flow=aggregate(view.minutes[-1:],FLOW),
                window=aggregate(view.minutes,"derived"))
    for width in (5,15,60):
        result[f"bars{width}m"]=view.read(BAR,view.start,view.now,width)[-4:]
        result[f"flow{width}m"]=view.read(FLOW,view.start,view.now,width)[-4:]
    return result
