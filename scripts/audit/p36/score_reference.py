"""Independent score reference: prefix extrema, boundary differences and disjoint slices."""
from fractions import Fraction
from itertools import accumulate
from math import ceil


def totals(starts,results):
    if not 0<len(results)==len(starts)<=12:
        raise ValueError("REFERENCE_LENGTH")
    values=[Fraction(10000)]
    fees=[]
    windows=[]
    amounts=[]
    for t,r in zip(starts,results,strict=True):
        if [m.at for m in r.marks]!=list(range(t+60,t+14401,60)):
            raise ValueError("REFERENCE_CLOCK")
        if any(m.equity!=values[-1] or m.qty or m.fees for m in r.marks[:60]) or r.marks[-1].qty:
            raise ValueError("REFERENCE_BALANCE")
        curve=[values[-1],*(Fraction(m.equity) for m in r.marks)]
        values.extend(curve[1:])
        paid=sum(Fraction(e.fee) for e in r.events)
        fees.append(paid)
        amounts.append(curve[-1]-curve[0])
        windows.append(dict(start=t,netPct=amounts[-1]/100,feePct=paid/100,
                            cumulativePct=sum(amounts)/100,drawdownPct=draw(curve),runningDrawdownPct=draw(values)))
    return dict(changes=tuple(amounts),netPct=sum(amounts)/100,feePct=sum(fees)/100,drawdownPct=draw(values),windows=windows)


def draw(values):
    return 100*(1-min(x/y for x,y in zip(values,accumulate(values,max),strict=True)))


def thresholds(base,revised,stress,changed):
    a,b,c=(list(map(Fraction,row)) for row in (base,revised,stress))
    n=len(a)
    cut1=ceil(n/3)
    cut2=ceil(2*n/3)
    improvements=[y-x for x,y in zip(a,b,strict=True)]
    thirds=[sum(x,Fraction()) for x in (improvements[:cut1],improvements[cut1:cut2],improvements[cut2:])]
    changed_count=sum(i in changed for i in range(n))
    old,new,cost=sum(a),sum(b),sum(c)
    fail=(n<6 or n>12 or len(c)!=n or new<=max(0,old) or cost<0 or
          sorted(thirds)[1]<=0 or changed_count<ceil(n/5))
    return {"N":n,"baselinePct":old/100,"revisionPct":new/100,"conservativePct":cost/100,
            "revisionMinusBaselinePp":sum(improvements)/100,"revisionMinusCashPp":new/100,"costDecayPp":(new-cost)/100,
            "differencePp":tuple(x/100 for x in improvements),"segmentsPp":tuple(x/100 for x in thirds),
            "changed":changed_count,"pass":not fail}
