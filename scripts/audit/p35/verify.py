"""Independent decimal and receipt check, available only after the entire batch is sealed.

Reads the registered 12 x 495 minutes directly from ClickHouse. No arbitrary dates,
model, historical answers, held-out data, order evaluation or ledger writes.
"""
from collections import Counter
from datetime import datetime
from decimal import Decimal as D
from hashlib import sha256
import json
from pathlib import Path
import sys

from inventory import get_clickhouse_client, query

root = Path(__file__).resolve().parent
private = root.parents[2] / ".git/p35"


def verify(test, label):
    if not test:
        raise ValueError(label)


def load(p):
    return json.loads(p.read_bytes())


def digest(p):
    return sha256(p.read_bytes()).hexdigest()


def stamp(utc):
    return int(datetime.fromisoformat(utc.replace("Z", "+00:00")).timestamp())


def near(x, y):
    return abs(D(str(x)) - D(str(y))) <= D("0.00000051")


def movement(c, base):
    return (D(str(c)) - D(str(base))) * 10000 / D(str(base))


def gates(g, close, volume, buyer):
    test = g["test"]
    if test in ("next_bar", "none"):
        return None, True if test == "next_bar" else None
    price, minimum, lo, hi = [D(str(g[x])) for x in ("price", "minVolumeMultiple", "minBuyer", "maxBuyer")]
    passed = close > price if test == "above" else close < price
    valid = price > 0 and minimum >= 0 and 0 <= lo < 1 and 0 <= hi <= 1 and (hi == 0 or lo < hi)
    return passed, valid and passed and volume > minimum and (lo == 0 or buyer > lo) and (hi == 0 or buyer < hi)


def ticket_check(parts, result):
    prev = result["batch"]["start"]["checked"]
    bill = Counter()
    sessions, ids, answers = set(), set(), {}
    for i, (slot, receipt) in enumerate(zip(parts["order"], result["records"], strict=True), 1):
        verify((slot["id"], slot["arm"], stamp(slot["at"]), i) ==
               (receipt["id"], receipt["arm"], receipt["at"], receipt["slot"]), "wrong slot")
        label = "diagnostic-1-%03d" % i
        verify(digest(private / (label+".seal")) == receipt["seal"], "seal content")
        verify(0 < len(receipt["attempts"]) <= 3, "retry limit")
        for n, a in enumerate(receipt["attempts"]):
            file = private / (label+"."+str(n)+".result")
            sent = file.with_suffix(".request")
            verify((digest(file), digest(sent)) == (a["resultFile"], a["requestFile"]), "unsigned bill")
            source, request = load(file), load(sent)
            r = source["reply"]
            verify(request["route"] == parts["route"] == r["route"] and
                   request["id"] == r["id"] and r["id"] not in ids and
                   request["request"] == r["request"] == receipt["input"], "duplicated or changed")
            ids.add(r["id"])
            if r.get("session"):
                verify(r["session"] not in sessions, "session reuse")
                sessions.add(r["session"])
            verify(request["started"] == a["start"] == r["started"] and
                   prev <= r["started"] <= r["ended"] <= receipt["sealedAt"] and
                   a["end"] == r["ended"] and a["usage"] == r["usage"], "time or usage")
            prev = r["ended"]
            bill.update(calls=1, retries=int(n > 0), modelMs=r["ended"]-r["started"], idleMs=source["wait"])
            u = r["usage"]
            if u is None:
                bill["unknownUsage"] += 1
            else:
                bill.update(input=u["input"], output=u["output"], reportedCache=u.get("cachedInput", 0))
            verify(sha256(r["text"].encode()).hexdigest() == a["response"], "answer bytes")
            if a["error"]:
                bill.update(failures=1, rejectedMs=r["ended"]-r["started"],
                            knownRejectedTokens=u["input"]+u["output"] if u else 0)
                continue
            verify(n == len(receipt["attempts"])-1 and not r["error"] and r["turns"] == 1 and
                   u and u.get("cachedInput", 0) == 0 and r["receipt"] and r["session"], "unusable response")
            answers[slot["id"], receipt["at"], slot["arm"]] = json.loads(r["text"])
        prev = receipt["sealedAt"]
    bill["knownTokens"] = bill["input"] + bill["output"]
    verify(all(result["report"]["bill"][k] == bill[k] for k in
               ("calls", "modelMs", "idleMs", "retries", "input", "output", "knownTokens", "reportedCache",
                "failures", "unknownUsage", "knownRejectedTokens", "rejectedMs")), "bill totals")
    verify(len(sessions) == result["batch"]["sessions"] and len(ids) == result["batch"]["requests"],
           "sessions or requests")
    return answers


def rows(db, table, start, end, fields):
    return query(db, f"""SELECT toUnixTimestamp64Milli(ts), toUnixTimestamp64Milli(ingested_at),
           version, {fields} FROM {table} FINAL WHERE symbol='BTC' AND source='binance'
           AND ts>=fromUnixTimestamp({start}) AND ts<fromUnixTimestamp({end}) ORDER BY ts""")


def check_episode(db, w, e, answers):
    start, close, end = stamp(w["start"]), stamp(w["close"]), stamp(w["end"]) - 60
    verify(w["id"] == e["id"] and start == close-27000 and end == close+2700, "range")
    candles = rows(db, "market_klines_1m", start, end, "high,low,close,volume,is_closed")
    flow = rows(db, "market_flow_1m", start, end, "taker_buy_volume,taker_sell_volume")
    verify(len(candles) == len(flow) == 495, "coverage")
    for i, (k, f) in enumerate(zip(candles, flow, strict=True)):
        cutoff = close + 60 + max(0, (i-435)//15)*900
        verify(k[0] == f[0] == 1000*(start+60*i) and k[7] == 1 and
               all(0 < r[2] <= cutoff*10**9 and r[0]+60000 <= r[1] <= cutoff*1000 for r in (k, f)), "visibility")
    bars = []
    for i in range(0, 495, 15):
        k, f = candles[i:i+15], flow[i:i+15]
        v = sum(D(str(x[6])) for x in k)
        buy, sell = (sum(D(str(x[z])) for x in f) for z in (3, 4))
        verify(near(v, buy+sell), "volume or flow")
        bars.append((max(x[3] for x in k), min(x[4] for x in k), D(str(k[-1][5])), v, buy/v))
    metrics = rows(db, "market_asset_metrics", close-4560, end, "open_interest,funding_rate,mark_price")
    book = rows(db, "market_orderbook_1m", close-60, end,
                "toUnixTimestamp64Milli(last_observed_at),sample_count,best_bid_avg,best_ask_avg,bid_depth_avg,ask_depth_avg")
    impulses, observations = [], []
    for j, value in enumerate(e["market"]):
        t, n = close+j*900, 29+j
        deadline = (t+60)*1000
        pts = {a//60000*60 for a, b, v, oi, rate, price in metrics
               if abs(a-b) <= 60000 and max(a, b) <= deadline and 0 < v <= deadline*10**6
               and oi and oi > 0 and rate is not None and price and price > 0}
        valid = len(pts & {t-60-p*900 for p in range(6)})
        quotes = [count for a, b, v, seen, count, bid, ask, bd, ad in book
                  if a == (t-60)*1000 and a <= seen < a+60000 and seen <= b <= deadline
                  and 0 < v <= deadline*10**6 and 0 < bid <= ask and min(bd, ad, count) > 0]
        verify(value["visibleBy"] == t+60 and value["derivativeSamples"] == valid and
               value["bookSamples"] == sum(quotes), "additional coverage")
        _, _, c, v, buy = bars[n]
        ratio = 20*v/sum(b[3] for b in bars[n-20:n])
        before = bars[n-5:n]
        high, low = D(str(max(b[0] for b in before))), D(str(min(b[1] for b in before)))
        move = movement(c, bars[n-6][2])
        event = ("up" if c > high and buy > D(".55") else
                 "down" if c < low and buy < D(".45") else None) if ratio > 1 else None
        regime = "up" if move > 36 else "down" if move < -36 else "range"
        verify(value["impulse"] == event and value["regime"] == regime and
               all(near(value[k], v) for k, v in zip(
                   ["close", "volumeMultiple", "buyer", "priorHigh", "priorLow", "momentumBps"],
                   (c, ratio, buy, high, low, move), strict=True)), "market statistics")
        if j < 3 and event:
            impulses.append(event)
        observations.append((c, ratio, buy))
    verify(len(observations) == 4 and (impulses or [None])[0] == e["impulse"], "event count")
    for arm, decisions in e["decisions"].items():
        for j, decision in enumerate(decisions):
            answer = answers.get((e["id"], close+60+900*j, arm))
            if answer is None:
                verify(decision is None, "missing answer")
                continue
            verify(all(decision[k] == answer[k] for k in ("action", "primary", "idea", "bias")) and
                   decision["gate"] == answer["next"], "choice")
            actual = gates(answer["next"], *observations[j+1])
            verify(actual == (decision["observed"]["priceHit"], decision["observed"]["hit"]), "gate")
            if j == 0 and answer["idea"] != "none":
                signed = [movement(r[0], observations[0][0])*(1 if answer["idea"] == "long" else -1)
                          for r in observations[1:]]
                reported = e["firstIdea"][arm]
                verify(all(near(x, y) for x, y in zip(signed, reported["signedBps"], strict=True))
                       and near(max([0]+signed), reported["favorable"])
                       and near(min([0]+signed), reported["adverse"]), "signed move")
    return sum(len(x) for x in e["decisions"].values())


def main():
    verify(sys.argv[1:] == ["--verify-completed"], "registered results only")
    completed = load(private/"diagnostic-1-completed.json")
    verify(digest(root/"partition.json") == "5f12267b9d54800cea878237d06fc1232b55449699d71eb859603831fc8b5018",
           "changed split")
    parts, result = load(root/"partition.json"), load(root/"results.json")
    seals = [x["seal"] for x in result["records"]]
    verify(len(seals) == 108 and sha256(json.dumps(seals, separators=(",", ":")).encode()).hexdigest()
           == completed["root"] == result["batch"]["finish"]["root"], "incomplete batch")
    answers = ticket_check(parts, result)
    db = get_clickhouse_client()
    n = sum(check_episode(db, w, e, answers) for w, e in
            zip(parts["development"], result["episodes"], strict=True))
    verify(n == 108, "wrong number of slots")
    print(json.dumps(dict(results=digest(root/"results.json"), windows=12, distinctMinutes=5940,
                          frames=48, slots=n, usable=len(answers), attempts=result["batch"]["requests"])))


if __name__ == "__main__":
    main()
