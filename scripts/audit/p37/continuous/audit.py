"""Reconcile a closed batch with original minutes. No model, memory or order API."""
from collections import Counter
from decimal import Decimal as D
import json
from pathlib import Path
import sys

from run import Account, INITIAL, PRIVATE, START, TRIAL, check_wake, encode, local_policy, require
from market import read_minutes


def verify_path(folder, bill):
    """The audit cutoff is the sealed end, never the end of an ongoing run."""
    now = bill["now"]
    require(bill["start"] == START and now == TRIAL and bill["minutes"] == 4320, "NOT_CLOSED")
    decisions = [json.loads(line, parse_float=D) for line in (folder / "decisions.jsonl").read_bytes().splitlines()]
    policy = local_policy()
    b = Account(policy)
    rows = read_minutes(START-60, now)
    pending_wakes = ["start"]
    baseline = rows[START]["open"]
    current = rows[START-60]["close"]
    stop = bill["interrupted_at"] or now
    i = 0
    above = below = None
    last, anchor, due = START, current, now
    missing = Counter()
    for t in range(START, now, 60):
        if pending_wakes and (t < stop or (t == stop and i < len(decisions))):
            require(i < len(decisions), "MISSING_DECISION")
            decision = decisions[i]
            require(t == decision["t"] and current == decision["current"] and pending_wakes == decision["triggers"],
                    "WAKE_MISMATCH")
            answer = decision["answer"]
            minutes, above, below = check_wake(answer, current)
            last, anchor, due = t, current, t + minutes * 60
            try:
                b.submit(answer, t, current)
            except ValueError as e:
                b.record(t, "risk_rejected", reason=str(e))
            i += 1
        bar = rows[t]
        missing.update(bar["missing"])
        pending_wakes = b.step(t, bar)
        current = bar["close"]
        if above is not None and bar["high"] >= above:
            pending_wakes.append("wake_price_above")
        if below is not None and bar["low"] <= below:
            pending_wakes.append("wake_price_below")
        if t+60-last >= 1800 and abs(current-anchor)*1000 >= anchor*13:
            pending_wakes.append("move")
        if t+60 >= due:
            pending_wakes.append("scheduled")
    require(i == bill["decisions"] == len(decisions) and dict(missing) == bill["missing"], "COVERAGE_MISMATCH")
    require(b.counts == bill["orders"]["counts"], "EVENT_COUNT_MISMATCH")
    # Verify amounts from each entry leg, independently of the account's running cash.
    require(json.loads(encode(b.trades)) == bill["quality"]["trades"], "TRADE_MISMATCH")
    for trade in b.trades:
        gross = sum((trade["exit"]["price"]-lot["price"])*lot["qty"]*trade["side"] for lot in trade["entries"])
        paid = sum(lot["fee"] for lot in trade["entries"]) + trade["exit_fee"] + trade["funding_paid"]
        require(abs(gross-paid-trade["net"]) < D("1e-12"), "NET_MISMATCH")
    funding = sum(event["paid"] for event in b.events if event["event"]=="funding")
    require(funding == b.funding, "FUNDING_MISMATCH")
    mark = bar.get("mark") or current
    value = INITIAL + sum(trade["net"] for trade in b.trades)
    if b.pos:
        value += sum((mark-lot["price"])*lot["qty"]*b.pos.side-lot["fee"] for lot in b.pos.lots)-b.pos.funding
    require(abs(value-b.equity(mark)) < D("1e-12"), "CASH_MISMATCH")
    account = bill["account"]
    require(float(value)==account["equity"] and float(b.drawdown*100)==account["max_drawdown_pct"]
            and float((current/baseline-1)*100)==account["btc_pct"] and float(b.fees)==account["fees"]
            and float(b.funding)==account["funding_paid"], "ACCOUNT_MISMATCH")
    events = bill["orders"]["events"]
    require(len(events)==len(b.events), "EVENT_MISMATCH")
    for original, actual in zip(events, b.events, strict=True):
        projected = json.loads(encode(actual))
        require(all(projected.get(k)==v for k,v in original.items()), "EVENT_MISMATCH")
    return {"minutes": bill["minutes"], "decisions": i, "trades": len(b.trades), "counts": dict(b.counts)}


if __name__ == "__main__":
    name, = sys.argv[1:]
    require(Path(name).name == name and name.startswith("A-") and name[2:].isdigit(), "INVALID_TRIAL")
    directory = PRIVATE / name
    print(verify_path(directory, json.loads((directory / "bill.json").read_bytes())))
