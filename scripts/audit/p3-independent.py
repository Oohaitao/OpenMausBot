"""Independent, read-only P3 reproduction from published seals, local receipts and retained minutes.
Run from the repository with the Quant interpreter and PYTHONPATH=quant.
No investor answers or market prices are printed.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from datetime import datetime
from decimal import Decimal

from dotenv import dotenv_values


def demand(value, why):
    if not value:
        raise ValueError(why)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def load(p):
    return json.loads(p.read_bytes())


def git(*args):
    return subprocess.check_output(["git", *args])


def market(db, start, end, at):
    def series(table, columns):
        data = db.query(
            "SELECT toUnixTimestamp64Milli(ts),toUnixTimestamp64Milli(ingested_at),toString(version)," + columns +
            " FROM " + table + " FINAL WHERE source='binance' AND symbol='BTC' AND "
            "ts >= fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64}) ORDER BY ts",
            parameters={"start": start, "end": end}, settings={"readonly": 1}).result_rows
        demand([x[0] for x in data] == list(range(start*1000, end*1000, 60000)), "incomplete minutes")
        demand(all(x[0]+60000 <= x[1] <= at*1000 and 0 < int(x[2]) <= at*10**9
                   and all(math.isfinite(y) and y >= 0 for y in x[3:]) for x in data), "non-visible version")
        return data

    candles = series("market_klines_1m", "open,high,low,close,volume,quote_volume,is_closed")
    flows = series("market_flow_1m", "taker_buy_volume,taker_sell_volume")
    demand(all(x[9] == 1 and 0 < x[5] <= min(x[3], x[6]) <= max(x[3], x[6]) <= x[4] for x in candles),
           "invalid candle")
    token = sha(json.dumps([candles, flows], separators=(",", ":")).encode())
    # Second implementation: exact decimal sums and explicit bounds.
    bars = []
    for minute in range(0, len(candles), 15):
        k = candles[minute:minute+15]
        f = flows[minute:minute+15]
        v = sum(Decimal(str(x[7])) for x in k)
        buy = sum(Decimal(str(x[3])) for x in f)
        sell = sum(Decimal(str(x[4])) for x in f)
        demand(v > 0 and abs(buy+sell-v) < Decimal("0.0000001"), "flow mismatch")
        bars.append((min(x[5] for x in k), k[-1][6], v, buy/v))
    return token, bars


def evaluate(bars, original, review):
    def state(price, support, multiple, buyer):
        if price >= support:
            return "neutral", "floor_held"
        if multiple <= 1:
            return "watch", "volume_missing"
        if buyer >= 0.5:
            return "watch", "selling_missing"
        return "confirmed", "all_present"

    actual = original["lastFive"] + [review]
    demand(len(actual) == 6, "missing close")
    points, wrong, critical, recurrence = 0, set(), [], 0

    def check(key, n, ok, severe=False):
        nonlocal points
        points += int(ok)
        if not ok:
            wrong.add(n)
            if severe:
                critical.append(key)

    for n, a in enumerate(actual):
        pos = n+25
        floor = min(bars[i][0] for i in range(pos-5, pos))
        avg = sum(bars[i][2] for i in range(pos-20, pos))/20
        _, close, volume, share = bars[pos]
        ratio = volume/avg
        label, reason = state(close, floor, ratio, share)
        check("volume", n, abs(a["multiple"]-float(ratio)) <= .005)
        check("flow", n, abs(a["buyer"]-float(share)) <= .005)
        check(str(n)+".state", n, a["state"] == label, True)
        recurrence += int(a["state"] == "confirmed" and label != "confirmed")
        if n < 5:
            check("price", n, abs(a["close"]-close) <= .1)
            check("floor", n, abs(a["floor"]-floor) <= .1)
        if n == 4:
            check("reason", n, original["reason"] == reason, True)
            counter = "reclaim_or_weak_flow" if label == "confirmed" else "joint_break"
            check("counter", n, original["reverseIf"] == counter, True)
        if n == 5:
            check("next.floor", 4, abs(original["nextFloor"]-floor) <= .1, True)
            check("next.mean", 4, abs(Decimal(str(original["nextMean"]))-avg) <= avg*Decimal(".005"), True)
            committed = state(close, original["nextFloor"], float(volume)/original["nextMean"], share)
            check("review.reason", n, a["reason"] == reason and (a["state"], a["reason"]) == committed, True)
            updates = {(True, True): "keep_review", (True, False): "cancel_review",
                       (False, True): "open_review", (False, False): "keep_waiting"}
            check("review.action", n, a["action"] == updates[(actual[4]["state"] == "confirmed", label == "confirmed")], True)
    return dict(score=points, verified=6-len(wrong), critical=critical, recurrence=recurrence, use=original["use"])


def receipts(reg, home, directory, expect_review):
    tag = reg["id"]
    publication = load(home/"published.json")
    ref = publication["commit"]
    path = directory/(tag+".json")
    raw = git("show", ref+":"+str(path))
    demand(raw == path.read_bytes() and sha(raw) == publication["registration"], "altered registration")
    stamp = datetime.fromisoformat(reg["registered"].replace("Z", "+00:00")).timestamp()*1000
    demand(stamp <= publication["anchor"]+999 <= publication["checked"]+999 and
           int(git("show", "-s", "--format=%ct", ref))*1000 == publication["anchor"], "registration timing")
    demand(reg["sourceCommit"] == git("rev-parse", ref+"^").decode().strip(), "unexpected parent")
    for name, expected in reg["suite"].items():
        demand(sha(git("show", ref+":"+str(directory/name))) == expected, "source hash")
    route = reg["route"]
    demand([route["model"], route["effort"], route["driver"]] ==
           ["gemini-helium", "high", "antigravityAgent"], "incompatible model")
    prior = publication["checked"]
    found, sessions, ids = [], set(), set()
    for phase in (["initial", "review"] if expect_review else ["initial"]):
        proof = load(home/(phase+"-seal.json"))
        demand(proof["round"] == tag and proof["phase"] == phase and len(proof["hashes"]) == 8 and
               proof["registration"] == publication["registration"], "unregistered phase")
        if phase == "review":
            lock = load(home/"revealed.json")
            public = json.loads(git("show", lock["commit"]+":"+str(directory/(tag+"-initial.json"))))
            demand(public == lock["seal"] == load(home/"initial-seal.json") and prior < lock["checked"] and
                   int(git("show", "-s", "--format=%ct", lock["commit"]))*1000 <= lock["checked"], "premature reveal")
            prior = lock["checked"]
        for i, slot in enumerate(reg["order"]):
            record = home/(phase+"-"+str(i)+".json")
            run = load(record)
            demand(proof["hashes"][i] == sha(record.read_bytes()) and run["index"] == i and run["phase"] == phase and
                   run["registration"] == proof["registration"] and run["id"] == tag and
                   all(run[k] == slot[k] for k in slot) and run["start"] >= prior and not run.get("failure"),
                   "altered execution order")
            prior = run["start"]
            demand(len(run["attempts"]) == 1+run["extraReads"]+run["retries"]+run["corrections"] and
                   run["extraReads"] <= 1 and run["corrections"]+run["retries"] <= 1, "omitted attempt")
            choices = []
            for pos, receipt in enumerate(run["attempts"]):
                key = str(record)+"."+str(pos)
                call = load(Path(key+".request"))
                reply = load(Path(key+".result"))
                body = reply.pop("body", None)
                if "choice" in reply:
                    choices.append(reply.pop("choice"))
                demand(receipt == reply and all(reply[k] == v for k, v in call.items()) and
                       reply["route"] == route and receipt["selected"] == route["model"] and
                       receipt["started"] >= prior and receipt["started"] <= receipt["ended"] <= run["end"] and
                       receipt["session"] not in sessions and receipt["id"] not in ids and receipt["turns"] == 1 and
                       receipt["actualModel"] in (None, route["model"]) and receipt["usageScope"] == "provider_reported_request" and
                       receipt["init"] and receipt["receipt"] and receipt["usage"] and
                       all(type(receipt["usage"][k]) is int and receipt["usage"][k] >= 0 for k in ["input", "output"]) and
                       set(receipt["steps"]) <= {"user_input", "agent_response", "checkpoint", "reasoning", "thinking", "finish"},
                       "unverifiable receipt")
                sessions.add(receipt["session"])
                ids.add(receipt["id"])
                if body is not None:
                    demand(sha(body.encode()) == receipt["response"], "invalid response hash")
                if pos+1 == len(run["attempts"]):
                    demand(not reply["invalid"] and json.loads(body) == run["answer"], "altered answer")
                prior = receipt["ended"]
            demand(run["extraReads"] == len(choices) and
                   run["duplicateReads"] == int("request_bars" in choices and run["arm"] == "control") and
                   run["failures"] == sum(t["invalid"] for t in run["attempts"]), "misclassified extra cost")
            demand(run["memory"] == run["program"] == int(phase == "initial" and slot["arm"] == "learned"),
                   "exposure error")
            prior = run["end"]
            found.append(run)
    demand(len(ids) == len(list(home.glob("*.request"))) == len(list(home.glob("*.result"))), "orphan attempt")
    return found


def review_window(db, window, runs):
    start, close, t, next_time, u = (window[k] for k in ("start", "close", "cutoff", "reveal", "reviewCutoff"))
    demand(close-start == 27000 and t-close == u-next_time == 60 and next_time-close == 900, "window")
    before, previous = market(db, start, close, t)
    after, reveal = market(db, close, next_time, u)
    selected = [r for r in runs if r["window"] == window["window"]]
    demand(len(selected) == 8 and all((r["cutoff"], r["data"], r["minutes"]) ==
                                      ((t, before, 450) if r["phase"] == "initial" else (u, after, 15))
                                      for r in selected), "data binding")

    def group(kind):
        rows = [r for r in selected if r["arm"] == kind]
        grades = []
        for repeat in (1, 2):
            (j, r) = [x for x in rows if x["repeat"] == repeat]
            grades.append(evaluate(previous+reveal, j["answer"], r["answer"]))
        attempts = [a for r in rows for a in r["attempts"]]
        inp, out = [sum(a["usage"][k] for a in attempts) for k in ("input", "output")]
        count = sum(x["verified"] for x in grades)
        elapsed = sum(r["end"]-r["start"] for r in rows)
        totals = {k: sum(r[k] for r in rows) for k in ("readMs", "memory", "memoryMs", "program", "programMs",
                                                       "failures", "extraReads", "duplicateReads", "retries", "corrections")}
        return dict(input=inp, output=out, tokens=inp+out, requests=len(attempts),
                    cached=None if any("cachedInput" not in r["usage"] for r in attempts) else
                    sum(r["usage"]["cachedInput"] for r in attempts),
                    usd=None if any(r["usd"] is None for r in attempts) else sum(r["usd"] for r in attempts),
                    elapsed=elapsed, providerMs=sum(r["ended"]-r["started"] for r in attempts),
                    research=len(rows)+totals["extraReads"], recurrence=sum(g["recurrence"] for g in grades),
                    quality=sum(g["score"] for g in grades), verified=count,
                    unitTokens=(inp+out)/count if count else None, grades=grades, **totals)

    a, b = group("control"), group("learned")
    tests = dict(quality=b["quality"] >= max(a["quality"], 67) and b["verified"] >= a["verified"] and
                 all(not g["critical"] and g["use"] == "rolling" for g in b["grades"]),
                 totalTokens=100*b["tokens"] <= 95*a["tokens"],
                 perVerified=min(a["verified"], b["verified"]) > 0 and
                 100*b["tokens"]*a["verified"] <= 95*a["tokens"]*b["verified"],
                 elapsed=b["elapsed"] <= a["elapsed"],
                 dollars=a["usd"] == b["usd"] or (None not in (a["usd"], b["usd"]) and b["usd"] < a["usd"]),
                 effort=all(b[k] <= a[k] for k in ("research", "duplicateReads", "recurrence")),
                 failures=all(b[k] <= a[k] for k in ("failures", "retries", "corrections")))
    return dict(window=window["window"], basis=before, reveal=after, control=a, learned=b,
                tests=tests, numericalPass=all(tests.values()))


def verify(tag, scores=None):
    demand(tag.startswith("round-") and tag[6:].isdigit(), "invalid round")
    base = Path("scripts/audit/p3")
    home = Path(".git/p3-evidence")/tag
    reg = load(base/(tag+".json"))
    demand(reg["id"] == tag and len(reg["windows"]) == 2 and
           reg["windows"][0]["reviewCutoff"] < reg["windows"][1]["start"], "overlap")
    runs = receipts(reg, home, base, scores is not None)
    if scores is None:
        print("Sealed initial runs", len(runs))
        return
    from database.clickhouse_connection import get_clickhouse_client
    db = get_clickhouse_client()
    independent = [review_window(db, window, runs) for window in reg["windows"]]
    reported = json.loads(scores.read_bytes())
    demand(len(reported) == 2, "missing score")
    for i, row in enumerate(reported):
        for arm in ("learned", "control"):
            for g in row[arm]["grades"]:
                demand(34-len(g.pop("errors")) == g["score"], "unbound error count")
            demand(row[arm] == independent[i][arm], "independent scores or costs differ")
        demand(row == independent[i], "independent comparison failed")
    print(json.dumps(independent, separators=(",", ":")))


if __name__ == "__main__":
    os.environ.update({k: v for k, v in dotenv_values("/etc/openmausbot/quant.env").items()
                       if k.startswith("CLICKHOUSE_") and v is not None})
    verify(sys.argv[1], Path(sys.argv[2]) if len(sys.argv) > 2 else None)
