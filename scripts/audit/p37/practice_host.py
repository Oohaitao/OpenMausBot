"""Same clock for both branches. Only explicit lead-authored watches can persist while flat."""
from access import CADENCE, market, market_tool
from clock_host import Engine, serve
from coverage_grid import DAY, segments
from daily import Patrol, day_rows
from guard import digest, require
from plans import condition, minute


class Alert:
    def __init__(self,next_wake,now,end):
        require(type(next_wake) is dict and set(next_wake)=={"at","any"} and
                type(next_wake["any"]) is list and next_wake["any"],"INVALID_WATCH")
        self.due=minute(next_wake["at"],now,end-60)
        self.any=[condition(c,now,self.due) for c in next_wake["any"]]
        self.wire=next_wake

    def fires(self,row):
        return any(a.fires(row) for a in self.any)


class Practice(Patrol):
    active=None

    def instruction(self,request):
        self.active=None
        nxt=request.get("next")
        if type(nxt) is dict and "any" in nxt:
            require(request["action"]=="wait" and not (self.pending or self.position),"FLAT_WATCH_ONLY")
            self.active=Alert(nxt,self.now,self.end)
            return request|dict(next=dict(at=nxt["at"]))
        return request

    def advance(self,alarm,manual=None,*,first=False):
        if not self.active:
            return super().advance(alarm,manual,first=first)
        watch=self.active
        self.active=None
        require(not manual and not first and watch.due==alarm.due and not (self.pending or self.position),
                "WATCH_WITH_RISK")
        while True:
            super().advance(watch)
            if not self.event or self.event["kind"]!="patrol":
                break
            require(self.event["patrol"] and self.now<watch.due and self.alarm is watch and not self.position
                    and not self.pending and self.now%CADENCE==0,"INVALID_QUIET_SCAN")
            self.monitored.append(dict(at=self.now,watch=digest(watch.wire),
                                       close=self.visible()[-1].proof))
            self.event=None

    def submit(self,*args,**kwargs):
        self.monitored=[]
        result=super().submit(*args,**kwargs)
        if "error" not in result:
            result["monitored"]=self.monitored
        return result


class PracticeEngine(Engine):
    patrol=Practice

    def __init__(self,policy):
        super().__init__(policy)
        self.closed={}

    def finish(self):
        key=self.day,self.branch
        interval=super().finish()
        self.closed.setdefault(key,[]).append((interval["start"],interval["end"]))
        require(self.closed[key]==segments(self.day)[:len(self.closed[key])],"UNORDERED_SEGMENTS")
        return interval

    def handle(self,op,**args):
        if op not in ("review","reviewTool"):
            return super().handle(op,**args)
        self.guard()
        day=args["day"]
        require(day==self.day and not self.b and self.closed.get((day,self.branch))==segments(day)
                and day_rows(day)==self.rows,"REVIEW_NOT_CLOSED")
        finish=day+DAY
        a,b=segments(day)[-1]
        # If the end is protected, do not pull an earlier bar forward to masquerade as the close.
        visible=tuple(r for r in self.rows if a<=r.t<b) if b==finish else ()
        if op=="review":
            return dict(self.binding,market=market(visible,finish),end=finish)
        try:
            value=market_tool(visible,finish,args["job"])
        except (ValueError,KeyError,TypeError,ArithmeticError):
            return dict(as_of=finish,status="UNAVAILABLE")
        import json
        if len(json.dumps(value,allow_nan=False))>450000:
            return dict(as_of=finish,status="TOO_LARGE")
        return value


if __name__=="__main__":
    serve(PracticeEngine)
