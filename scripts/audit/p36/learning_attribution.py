"""Post-seal P&L reconciliation. No trade selection, inferred alternatives or model feedback."""
from fractions import Fraction as F
import sys

from guard import PRIVATE, ROOT, load, require, seal
from learning_exits import commands
from learning_pair_verify import PAIR
from plans import CASH, SLIPS
from preflight import fingerprint
from replay import DEV, load_window, replay_guard
from settlement import percent, reconcile, report


def pp(value):
    return percent(F(value)/F(CASH))


def trades(run):
    legs=[]
    closed=[]
    for event in run.events:
        if event.type in ("entered","added","reduced","exited"):
            require((event.type=="entered")== (not legs),"UNLINKED_FILL")
            legs.append(event)
            if event.type=="exited":
                require(sum(F(e.qty) for e in legs)==0,"RESIDUAL_POSITION")
                gross=-sum(F(e.qty)*F(e.price) for e in legs)
                fees=sum(F(e.fee) for e in legs)
                closed.append((legs,gross,fees))
                legs=[]
    require(not legs and sum(f for _,_,f in closed)==run.fees and
            F(CASH)+sum(g-f for _,g,f in closed)==run.equity,"PNL_DRIFT")
    return closed


def split(a,b):
    # Decompose the first round trip only when both have the same direction and no resize.
    # Price effects include slippage. Apply each residual quantity to its own path.
    if not a or not b or len(a[0][0])!=2 or len(b[0][0])!=2:
        return None
    (x,y),ga,fa=a[0]
    (u,v),gb,fb=b[0]
    if x.qty*u.qty<=0:
        return None
    common=min((F(x.qty),F(u.qty)),key=abs)
    entry=common*(F(x.price)-F(u.price))
    exit_price=common*(F(v.price)-F(y.price))
    size=(F(u.qty)-common)*(F(v.price)-F(u.price))-(F(x.qty)-common)*(F(y.price)-F(x.price))
    require(entry+exit_price+size==gb-ga,"PRICE_OR_SIZE_DRIFT")
    return dict(entryPp=pp(entry),exitPp=pp(exit_price),sizePp=pp(size),feeEffectPp=pp(fa-fb),
                netPp=pp(gb-fb-ga+fa))


def summarize(closed,start):
    return [dict(entryMinute=(legs[0].at-start)//60,
                 minutes=(legs[-1].at-legs[0].at)//60,exit=legs[-1].reason,resizes=len(legs)-2,
                 grossPct=pp(g),feePct=pp(f),netPct=pp(g-f)) for legs,g,f in closed]


def audit(index):
    require(index in (3,4,5),"DEVELOPMENT_ONLY")
    name=f"{PAIR}-{index+1}"
    result=load(ROOT/(name+"-result.json"))
    checked=load(ROOT/(name+"-check.json"))
    require(checked["result"]==fingerprint(name+"-result.json") and checked["index"]==index and
            not checked["holdoutAuthorized"],"NOT_VERIFIED")
    out={}
    with replay_guard(learning=True) as policy:
        tape=load_window(DEV[index])
        for cost,slip in zip(("base","conservative"),SLIPS,strict=True):
            summaries={}
            closed={}
            for arm in ("v0","v2"):
                signed=list(commands(PRIVATE/(name+"-"+arm),result[arm],tape.start,checked[arm]))
                paths=reconcile(tape,policy,signed,slip=slip)
                require(report(paths)==checked[arm][cost],"NOT_VERIFIED")
                closed[arm]=trades(paths[0])
                summaries[arm]=summarize(closed[arm],tape.start)
            out[cost]=dict(**summaries,firstTradeDelta=split(closed["v0"],closed["v2"]))
    return dict(index=index,check=fingerprint(name+"-check.json"),
                scope="Development only. V2 minus V0 on the first same-direction unresized pair if present. "
                      "Adverse path, common size for price effects, no causal credit.",**out)


if __name__=="__main__":
    i=int(sys.argv[1])
    evidence=audit(i)
    seal(ROOT/f"{PAIR}-{i+1}-attribution.json",evidence)
    print(evidence["base"],evidence["conservative"])
