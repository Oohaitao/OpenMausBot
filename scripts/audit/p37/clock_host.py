"""One serial clock. The owner of the evidence files can restart it by folding sealed replies."""
import json
import sys

from access import START, CADENCE, market, market_tool, static_profile
from account_risk import verify_paused
from coverage_grid import DAY, GRID, check_site, registered, segments
from daily import INSTRUMENT, Patrol, day_rows
from decision import unique
from guard import digest, guarded, load, require
from replay import ACTIVE


class Engine:
    patrol=Patrol

    def __init__(self,policy):
        self.policy=policy
        self.binding=static_profile(policy)
        self.b=None
        self.main=None
        self.inputs={}
        self.day=None
        self.rows=None

    def guard(self):
        self.policy.check_current()
        verify_paused(self.policy)
        require(self.binding==static_profile(self.policy),"BUSINESS_STATE_CHANGED")

    def open(self,start,end,*,resume=False):
        require(type(start) is int and type(end) is int and START<=start<end and
                start%60==end%60==0 and (start//DAY)==((end-60)//DAY),"INVALID_RANGE")
        require(not self.b,"UNSEALED_INTERVAL")
        day=start//DAY*DAY
        whole=next(((a,b) for a,b in segments(day) if a<=start<end<=b),None)
        require(whole,"FORBIDDEN_INTERVAL")
        if day!=self.day:
            self.inputs.clear()
            self.day,self.rows=day,day_rows(day)
        a,_=whole
        rows=tuple(r for r in self.rows if a<=r.t<end)
        if resume:
            require((start,end) in self.inputs,"NO_SAME_START")
            args=self.inputs[start,end]
        else:
            require(not self.main or start>=self.main.until,"TIME_REVERSAL")
            # Never skip an admitted minute in a continuous series.
            previous=self.main if self.main and self.main.until==start else None
            if self.main and not previous:
                from coverage_grid import spans
                require(all(key is not None for _,_,key in spans(self.main.until,start)),"SKIPPED_DATA")
            if previous:
                rows=previous.tape.rows+tuple(r for r in rows if r.t>=start)
            args=self.inputs[start,end]=(start,end,rows,previous)
        self.b=self.patrol(self.policy,*args)
        self.branch=resume
        return self.frame()

    def frame(self):
        b=self.b
        result=dict(now=b.now,proof=b.boundary(),initial=b.initial,event=b.event)
        if b.event:
            result.update(frame=dict(self.binding,market=market(b.visible(),b.now),end=self.day+DAY),
                          replay=b.packet(),instrument=INSTRUMENT)
        return result

    def finish(self):
        b=self.b
        result=b.close_interval()
        require(self.rows==day_rows(self.day),"MARKET_DRIFT")
        if not self.branch:
            self.main=b
        self.b=None
        return result

    def handle(self,op,**args):
        self.guard()
        if op=="binding":
            return self.binding
        if op=="open":
            return self.open(**args)
        require(self.b and args.pop("asOf")==self.b.now,"CLOCK_MISMATCH")
        if op=="guard":
            return self.b.boundary()
        if op=="finish":
            return self.finish()
        require(self.b.event and self.b.event["id"]==args.pop("event"),"STALE_EVENT")
        if op=="tool":
            job=args["job"]
            try:
                value=market_tool(self.b.visible(),self.b.now,job)
            except (ValueError,KeyError,TypeError,ArithmeticError):
                return dict(as_of=self.b.now,status="UNAVAILABLE",reason="Invalid or unavailable visible series or field")
            if len(json.dumps(value,allow_nan=False))>450000:
                return dict(as_of=self.b.now,status="TOO_LARGE",reason="Reduce the scope or request an aggregate")
            return value
        require(op=="answer","UNKNOWN_STAGE")
        result=self.b.submit(self.b.event["id"],**args)
        return dict(result=result,point=self.frame())


def serve(engine=Engine):
    grid=load(GRID)
    with registered(),guarded(grid["policy"]) as policy:
        check_site()
        token=ACTIVE.set(True)
        try:
            clock=engine(policy)
            for line in sys.stdin:
                msg=json.loads(line,object_pairs_hook=unique)
                value=clock.handle(**msg)
                print(json.dumps(value,ensure_ascii=False,allow_nan=False,separators=(",",":")),flush=True)
        finally:
            ACTIVE.reset(token)


if __name__=="__main__":
    serve()
