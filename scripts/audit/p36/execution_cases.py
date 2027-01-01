"""Adversarial engineering branches on actual minutes only. Never sent to the lead."""
from decimal import Decimal as D
from guard import iso,digest,require


def examples(tape):
    t=tape.start+3600
    x=tape.rows[59].close
    def cmd(at,kind="submit",v=1,**extra):
        return dict(at=at,action=kind,version=v,signed=True,receipt=digest(["program",kind,at,v,extra]),**extra)

    def order(now=t,p=x,**updates):
        return dict(dict(side="long",quantity="0.001",worst=str(p+200),stop=str(p-1800),
                  take=str(p+1000),trigger="next_open",expires=iso(now+600),
                  exit=iso(tape.start+14340)),**updates)

    trigger=dict(field="high",op="gte",value=str(x))
    hit=cmd(t,plan=order(trigger=trigger))
    withdraw=cmd(t+60,"cancel")
    new=cmd(t+60,"replace",2,replaces=1,plan=order(t+60))
    # Deliberately select a genuine dual touch only for the engineering control.
    dual=next(r for r in tape.rows[60:] if r.low<r.open<r.open*D("1.0004")+1<r.high)
    both=order(dual.t,dual.open,stop=str(dual.low),take=str(dual.high),worst=str(dual.high-1))
    # A wide original short bracket and a later protective ratchet. These fixtures
    # use the sealed tape solely to exercise both orders of an ambiguous minute.
    touch=tape.rows[131]
    wide=order(side="short",worst=str(x-30),stop=str(x+1600),take=str(touch.low))
    i=next(j for j in range(61,239) if tape.rows[j].open<tape.rows[j-1].close-D(".1"))
    prev=tape.rows[i-1]
    gap=cmd(prev.t+60,"protect",stop=str(prev.close-D(".1")))
    limit=order(tape.start+60*237,tape.rows[236].close,expires=iso(tape.start+14340))
    require(tape.rows[60].high>=x and tape.rows[61].open>x-500,"CONTROL_VERSION_DRIFT")
    return {
        "over":[cmd(t,plan=order(trigger=trigger,worst=str(x-500)))],
        "expired":[cmd(t,plan=order(trigger=trigger,expires=iso(t+60)))],
        "withdraw":[hit,withdraw,withdraw],
        "replace":[hit,new,new,withdraw],
        "invalid_replacement":[hit,cmd(t+60,"replace",2,replaces=1,plan=order(t+60,stop="1"))],
        "gap":[cmd(prev.t,plan=order(prev.t,prev.open)),gap],
        "tight":[cmd(dual.t,plan=both)],
        "both":[cmd(t,plan=wide),cmd(touch.t,"protect",stop=str(touch.high))],
        "last":[cmd(t,plan=order(stop=str(x-1800),take=str(x+1800)))],
        "late":[cmd(tape.start+60*237,plan=limit)],
        "floating":[cmd(t,plan=order()),cmd(t+1800,"exit")],
        "no_fill":[cmd(t,plan=order(trigger=dict(field="close",op="lte",value="1")))],
        "unsigned":[dict(cmd(t,plan=order()),signed=False)],
        "cash":[],
    }
