"""Owner-bound development only. The post-window report is separate from every trading packet."""
import json
import sys
from decimal import Decimal as D

from decision import decide, project, summary
from guard import ROOT, load, require
from plans import export
from replay import replay_guard


def report(book, history):
    require(not book.event and not book.position and not book.pending and history, "UNFINISHED_WINDOW")
    # Only facts from this session. Do not forward request ids, receipts or later windows.
    events = [{k:v for k,v in e.items() if k not in ("by","signedBy","plan")} for e in book.events]
    return export(dict(decisions=history, events=events, cashAfterFees=book.cash,
                       fees=sum((e.get("fee", D(0)) for e in book.events),D(0)), cashBenchmark="10000",
                       cutoff=book.end, proof=summary(book)["proof"]))


def trading(book, history):
    visible=project(book,history)
    p=book.position
    mark=book.tape.rows[(book.now-book.tape.start)//60-1].close
    equity=book.cash+(p["qty"]*(mark-p["entry"]) if p else D(0))
    live=p or book.pending
    margin=abs(live["qty"])*(mark if p else live["worst"])/book.policy.limits.max_leverage if live else D(0)
    visible.update(export(dict(totalMarginEquity=equity,usedOrReservedMargin=margin,freeMargin=equity-margin)))
    return dict(id=book.event and book.event["id"],n=(book.now-book.tape.start)//60,replay=visible,
                summary=summary(book),rules=load(ROOT/"contract.json")["filters"])


def point(policy,index,chain,stage):
    require(stage in ("trade","review"),"BAD_STAGE")
    return decide(policy,index,"projection",chain,report=report if stage=="review" else trading)


if __name__=="__main__":
    with replay_guard(learning=True) as policy:
        result=point(policy,**json.load(sys.stdin))
    print(json.dumps(result,ensure_ascii=False,allow_nan=False,separators=(",",":")))
