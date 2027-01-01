"""P3.6-02 site evidence. No inference, persistence of decisions or dispatch."""
from collections import Counter
from decimal import Decimal as D
import json

from guard import ROOT, digest, iso, load, require, seal, stamp
from replay import (ACCEPTED, Alarm, BAR, Clock, DEV, FLOW, PERIODS, PLAN, Tape, key_scan, load_window,
                    market, replay_guard, tool)


def projection(view):
    items = [market(view)]
    for width in PERIODS:
        start = max(view.start, view.now//(width*60)*(width*60)-2*width*60)
        for source in (BAR, FLOW, "derived"):
            items.append(tool(view, dict(source=source,start=start,end=view.now,minutes=width)))
    return digest(items)


def verify_minutes(tape):
    """Cut away every suffix physically, and cross-check final OHLC and flow without aggregate()."""
    ref = Clock(tape)
    chain = []
    checks = 0
    for n in range(1,241):
        at = tape.start + 60*n
        ref.advance(at)
        full = projection(ref.view())
        shortened = Clock(Tape(tape.start, tape.rows[:n]))
        shortened.advance(at)
        require(full == projection(shortened.view()), "SUFFIX_LEAK")
        resumed = Clock.restore(tape, json.loads(json.dumps(ref.checkpoint())))
        require(full == projection(resumed.view()), "CHECKPOINT_LEAK")
        for width in PERIODS:
            if n % width:
                continue
            block = tape.rows[n-width:n]
            b, = ref.view().read(BAR, at-width*60, at, width)
            f, = ref.view().read(FLOW, at-width*60, at, width)
            d, = ref.view().read("derived", at-width*60, at, width)
            require(all(v["start"] == block[0].t and v["end"] == at for v in (b,f,d)), "BAD_BUCKET")
            require(D(b["open"]) == block[0].open and D(b["close"]) == block[-1].close
                    and D(b["high"]) == max(m.high for m in block)
                    and D(b["low"]) == min(m.low for m in block), "OHLC_DRIFT")
            sums = tuple(sum(vals, D(0)) for vals in zip(*[(m.volume,m.quote,m.buy,m.sell,
                                                           m.buy_quote,m.sell_quote,m.delta) for m in block]))
            require(tuple(D(v) for v in [b["volume"],b["quote"],f["buy"],f["sell"],f["buy_quote"],
                                          f["sell_quote"],f["delta"]]) == sums, "FLOW_DRIFT")
            require(sum(m.trades for m in block)==b["trades"] and D(d["cumulativeDelta"])==sums[-1]
                    and d["change"] == str(block[-1].close/block[0].open - 1), "DERIVATION_DRIFT")
            if sums[0]:
                require(D(d["buyShare"]) == sums[2]/sums[0] and D(d["quotePerUnit"]) == sums[1]/sums[0],
                        "RATIO_DRIFT")
            else:
                require(d["buyShare"] is None and d["quotePerUnit"] is None, "UNDEFINED_RATIO")
            checks += 1
        chain.append(full)
    return digest(chain), checks


def branch(view, i):
    """Engineering stimulus only. Thresholds use the last closed row; no trading policy."""
    end = view.start+14400
    if view.now == end:
        return None
    due = min(end, view.now+60*(17,23,31)[i%3])
    last = view.minutes[-1]
    if i%3 == 0:
        return Alarm(due, "close", "gte", str(last.close))
    if i%3 == 1:
        return Alarm(due, "delta", "lte", str(last.delta))
    return Alarm(due)


def event_path(tape, mode):
    c = Clock(tape)
    events, receipts = [], set()
    deadline = tape.start+3600
    field, trigger = None, None
    while True:
        if mode == "minute":
            # Independent temporal oracle: evaluate one *newly closed* bar at a time.
            kind = "initial" if not events else "expiry"
            while c.now < deadline:
                c.advance(c.now+60)
                row = c.view().minutes[-1]
                if (field == "close" and row.close >= trigger) or (field == "delta" and row.delta <= trigger):
                    kind = "trigger"
                    break
            if c.now == c.end:
                kind = "end"
            expected = (c.now, kind)
        event = c.next_event()
        require(event is not None and event["id"] not in receipts, "REPEATED_EVENT")
        if mode == "minute":
            require((event["at"],event["kind"]) == expected, "TRIGGER_DRIFT")
        if mode == "resume":
            c = Clock.restore(tape, json.loads(json.dumps(c.checkpoint())))
            require(c.next_event() == event, "PENDING_REISSUED")
        decision = branch(c.view(),len(events))
        events.append([event, projection(c.view())])
        receipts.add(event["id"])
        answer = "engineering-" + event["id"]
        require(c.answer(event["id"], answer, decision), "UNSEALED_EVENT")
        if mode == "resume":
            truncated = Tape(tape.start, tape.rows[:(c.now-tape.start)//60])
            prefix = Clock.restore(truncated, c.checkpoint())
            require(projection(prefix.view()) == events[-1][1], "TRIGGER_USES_FUTURE")
            c = Clock.restore(tape, json.loads(json.dumps(prefix.checkpoint())))
            require(not c.answer(event["id"], answer, decision), "DUPLICATE_ANSWER")
        if decision is None:
            require(c.now == c.end and c.next_event() is None, "TRUNCATED_RUN")
            break
        deadline = decision.due
        field = decision.field
        trigger = D(decision.threshold) if field else None
    return events


def check():
    clock = key_scan()
    reports = []
    for start in DEV:
        tape = load_window(start)
        proof, count = verify_minutes(tape)
        trace = event_path(tape, "minute")
        require(trace == event_path(tape,"event") == event_path(tape,"resume"), "PATH_DRIFT")
        require(tape == load_window(start), "WINDOW_CHANGED")
        reports.append(dict(window=iso(start), closed=len(tape.rows), late=sum(m.late for m in tape.rows),
                            truncated=len(tape.rows), checkpoints=len(tape.rows), aggregates=count,
                            prefixDigest=proof, eventDigest=digest(trace), events=len(trace),
                            kinds=dict(Counter(event["kind"] for event,_ in trace))))
    require(len(reports)==6 and sum(r["closed"] for r in reports)==1440, "WINDOW_COVERAGE")
    return dict(row="P3.6-02", admission=ACCEPTED, policyVersion=PLAN["policyVersion"],
                scope="Development only. Minute, event and checkpoint comparisons. Engineering stimuli only.",
                keyScan=clock, periods=list(PERIODS), windows=reports, modelCalls=0, businessWrites=0)


if __name__ == "__main__":
    with replay_guard():
        output = check()
    seal(ROOT/"clock-evidence.json",output)
    print("P3.6-02", {k:sum(w[k] for w in output["windows"]) for k in
                      ("closed","late","truncated","checkpoints","aggregates","events")}, digest(output))
