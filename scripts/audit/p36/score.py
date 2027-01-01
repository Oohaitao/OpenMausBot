"""P3.6 scoring arithmetic. All money comes from reconciled, closed-minute paths."""
from decimal import Decimal
from fractions import Fraction as Q

from guard import require
from plans import CASH


def exact(v):
    require(type(v) in (int,Decimal,Q) and (type(v) is not Decimal or v.is_finite()),"INEXACT_ACCOUNTING")
    return Q(v)


def summarize(starts,results):
    require(0<len(starts)==len(results)<=12,"MISSING_OR_EXTRA_WINDOW")
    initial=balance=peak=Q(CASH)
    drawdown=fees=Q()
    changes=[]
    windows=[]
    for i,(t,r) in enumerate(zip(starts,results,strict=True)):
        require(type(t) is int and t%14400==0 and (not i or t>=starts[i-1]+14400),"ORDER_OR_OVERLAP")
        require(len(r.marks)==240 and r.marks[-1].qty==0 and
                exact(r.marks[-1].cash)==exact(r.marks[-1].equity)==exact(r.equity) and
                exact(r.marks[-1].fees)==exact(r.fees),"UNRESOLVED_OR_MISSING_MARKS")
        opening=balance
        local_peak=opening
        local_drawdown=paid=Q()
        for j,mark in enumerate(r.marks):
            require(mark.at==t+60*(j+1) and exact(mark.fees)>=paid,"TIME_OR_COST_DRIFT")
            paid=exact(mark.fees)
            balance=exact(mark.equity)
            if j<60:
                require(balance==opening==exact(mark.cash) and mark.qty==0 and not paid,"EQUITY_RESET")
            peak=max(peak,balance)
            drawdown=max(drawdown,(peak-balance)/peak)
            local_peak=max(local_peak,balance)
            local_drawdown=max(local_drawdown,(local_peak-balance)/local_peak)
        require(local_drawdown==r.drawdown and paid==sum(exact(e.fee) for e in r.events),"FEE_OR_MARK_DRIFT")
        change=balance-opening
        changes.append(change)
        fees+=paid
        windows.append(dict(start=t,netPct=change*100/initial,feePct=paid*100/initial,
                            cumulativePct=(balance-initial)*100/initial,drawdownPct=local_drawdown*100,
                            runningDrawdownPct=drawdown*100))
    return dict(changes=tuple(changes),netPct=(balance-initial)*100/initial,feePct=fees*100/initial,
                drawdownPct=drawdown*100,windows=windows)


def compare(base,revised,stress,changed):
    """Amounts are window P&L, never rounded percentages. Change indexes require receipt evidence upstream."""
    n=len(base)
    require(1<=n<=12 and len(revised)==len(stress)==n,"DENOMINATOR")
    require(all(type(i) is int and 0<=i<n for i in changed),"BAD_CHANGE_INDEX")
    deltas=[]
    segments=[Q() for _ in range(3)]
    for i,(v0,v2) in enumerate(zip(base,revised,strict=True)):
        diff=100*(exact(v2)-exact(v0))/Q(CASH)
        deltas.append(diff)
        segments[3*i//n]+=diff
    v0,v2,conservative=(sum(map(exact,x))*100/Q(CASH) for x in (base,revised,stress))
    count=len(set(changed))
    passed=(n>=6 and v2>v0 and v2>0 and conservative>=0 and
            sum(x>0 for x in segments)>=2 and 5*count>=n)
    return {"N":n,"baselinePct":v0,"revisionPct":v2,"conservativePct":conservative,
            "revisionMinusBaselinePp":v2-v0,"revisionMinusCashPp":v2,"costDecayPp":v2-conservative,
            "differencePp":tuple(deltas),"segmentsPp":tuple(segments),"changed":count,"pass":passed}


def replace_pair(missing_left,missing_right,sensitive):
    require(all(type(x) is bool for x in (missing_left,missing_right,sensitive)),"UNVERIFIED_MISSING_STATUS")
    return sensitive and (missing_left or missing_right)


def gates(original,sensitivity,violations):
    require(type(original) is type(sensitivity) is bool and isinstance(violations,(list,tuple)),"UNKNOWN_GATE")
    return original and sensitivity and not violations
