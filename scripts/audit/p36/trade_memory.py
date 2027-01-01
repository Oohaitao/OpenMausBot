"""Per-session replay input v2. Read only executed events, never a later bar or a previous reply."""
from fractions import Fraction as F
import json
import sys

from decision import decide
from guard import iso, require
import learning
from plans import CASH, FEE
from replay import replay_guard
from settlement import percent


def closed_trades(book):
    """Reconstruct signed fill cash flows, including every resize, from this book only."""
    version = 0
    pending = held = F(0)
    last = book.tape.start + 3600
    summary = []
    net_total = F(0)
    gross = fees = F(0)
    opening = None
    signer = None
    for e in book.events:
        kind, at = e["type"], e["at"]
        require(last <= at <= book.now <= book.end and at % 60 == 0, "MEMORY_CUTOFF")
        last = at
        if kind in ("submitted", "added", "reduced"):
            version += 1
            signer = e["signedBy"]
        require(version > 0 and e["version"] == version and signer == e["signedBy"], "MEMORY_VERSION")
        if kind == "submitted":
            p = e["plan"]
            require(not held and not pending and p["receipt"] == signer and p["version"] == version
                    and p["direction"] in (-1, 1) and p["qty"]*p["direction"] > 0, "MEMORY_SUBMISSION")
            pending = F(p["qty"])
            continue
        if kind == "not_filled" and held:
            # A failed resize leaves the position and its original version in place.
            continue
        if kind in ("expired", "cancelled", "replaced", "not_filled", "triggered"):
            require(pending and not held, "MEMORY_PENDING")
            if kind != "triggered":
                pending = F(0)
            continue
        if kind == "protected":
            require(held, "MEMORY_PROTECTION")
            continue
        if kind == "entered":
            require(pending and not held and opening is None, "MEMORY_ENTRY")
            change, pending = pending, F(0)
            opening = dict(side="long" if change > 0 else "short", openedAt=iso(at))
        elif kind in ("added", "reduced"):
            q = F(e["quantity"])
            require(held and q > 0 and (kind == "added" or q < abs(held)), "MEMORY_RESIZE")
            change = q if (held > 0) == (kind == "added") else -q
        else:
            require(kind == "exited" and held and opening is not None and e["reason"] in
                    ("exit", "time", "stop", "take", "gap_stop", "gap_take"), "MEMORY_EXIT")
            change = -held
        price = F(e["entry"] if kind == "entered" else e["price"])
        fee = F(e["fee"])
        require(price > 0 and fee == abs(change)*price*F(FEE), "MEMORY_FEE")
        held += change
        gross -= change*price
        fees += fee
        if kind == "exited":
            net = gross - fees
            net_total += net
            summary.append(dict(**opening, closedAt=iso(at), reason=e["reason"],
                netPct=percent(net / F(CASH)), feePct=percent(fees / F(CASH)),
                outcome="profit" if net > 0 else "loss" if net < 0 else "flat"))
            opening = None
            gross = fees = F(0)
    p = book.position
    for item, qty in ((p, held), (book.pending, pending)):
        require((not qty and item is None) or (qty and item and item["qty"] == qty and
                item["direction"]*qty > 0 and item["version"] == version and item["receipt"] == signer),
                "MEMORY_HOLDINGS")
    # Open fill cash flows still contain the inventory cost. Remove it before matching book cash.
    basis = held*F(p["entry"]) if p else F(0)
    require(version == book.version and F(book.cash) == F(CASH) + net_total + gross - fees + basis,
            "MEMORY_CASH")
    return summary


def trading(book, history):
    packet = learning.trading(book, history)
    packet["replay"]["closedTrades"] = closed_trades(book)
    return packet


def report(book, history):
    return learning.report(book, history) | {"closedTrades": closed_trades(book)}


def point(policy, index, chain, stage="trade"):
    require(stage in ("trade", "review"), "BAD_STAGE")
    return decide(policy, index, "projection", chain, report=report if stage == "review" else trading)


if __name__ == "__main__":
    with replay_guard(learning=True) as policy:
        result = point(policy, **json.load(sys.stdin))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
