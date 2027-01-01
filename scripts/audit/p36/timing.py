"""Frozen request for two hypothetical timing alternatives. Never advance the market here."""
import json
import sys
from decision import parse
from guard import iso,require
from plans import CASH,FEE,TERMS,check_plan
from replay import DEV,replay_guard

START=DEV[2]+3600
DELAY=15*60


def pair(policy,text):
    a=parse(text)
    required={"action","thesis","counter","claim"}
    require(all(type(a.get(k)) is str and a[k].strip() for k in required),"NEED_THESIS_AND_COUNTER")
    if a["action"]=="pass":
        require(set(a)==required,"UNEXPECTED_PASS_FIELDS")
        return None
    require(a["action"]=="compare" and a.get("signed") is True,"SIGNED_COMPARISON_REQUIRED")
    require(set(a)==required|{"signed","starts","plan","information","costOfActing"},"UNEXPECTED_FIELDS")
    require(a["starts"]==[iso(START),iso(START+DELAY)],"WRONG_TIMING")
    p=check_plan(a["plan"],START+DELAY,DEV[2]+14400)
    require(p["trigger"] is None and abs(p["qty"])*p["worst"]>=TERMS["min_notional"],"NEXT_OPEN_AND_MINIMUM")
    policy.check_entry(equity=CASH,held=0,target=p["qty"],price=p["worst"],stop=p["stop"],take=p["take"],fee=FEE)
    return a


if __name__=="__main__":
    with replay_guard() as account:
        try:
            action=pair(account,sys.stdin.read())
            result=dict(choice="compare" if action else "pass")
        except ValueError as e:
            result=dict(error=str(e))
    print(json.dumps(result))
