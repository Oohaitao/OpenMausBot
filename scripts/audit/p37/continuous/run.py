"""Finite event loop. Run from the repository with the Quant interpreter."""
from collections import Counter
import re
import fcntl
from decimal import Decimal as D
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path[:0] = [str(ROOT / "quant"), str(HERE.parents[1] / "p36")]
from guard import configure, digest, mandate_file, reading, require, iso
configure()
from investment.replay_risk import local_policy
from engine import Account, INITIAL, check_wake
from market import Feed, START, TRIAL, END
from report import report

TOOLS = ("market_bars", "orderbook_and_derivatives", "news_and_signals", "run_python", "GBrain")
PRIVATE = ROOT / ".git/p37/continuous"


def encode(value):
    def normalize(v):
        if isinstance(v, D):
            return float(v)
        raise TypeError(type(v).__name__)
    return json.dumps(value, default=normalize, allow_nan=False, separators=(",", ":"))


def binding(policy):
    with reading(mandate_file()) as db:
        rev = json.loads(db.execute("SELECT json_extract(value,'$[#-1]') FROM state WHERE name='revisions'").fetchone()[0])
    p = rev["profile"]
    require(rev["version"] == 14 and p["memory"] and p["market"]["pool"] == policy.pool, "MANDATE_DRIFT")
    limits = policy.limits.model_dump()
    # Match the approved baseline, never use it as a fallback or for sizing.
    require(limits == dict(min_leverage=5, max_leverage=10, margin_per_entry=.1, margin_total=.3,
                           stop_min=.2, stop_risk=.4, take_profit_min=.1), "UNEXPECTED_RISK")
    return dict(profile={k: p[k] for k in ("agent", "goal", "style", "timezone", "constraints") if k in p},
                version=policy.version, risk=limits)


class Bridge:
    def __init__(self, policy, stage):
        self.policy = policy
        self.proc = subprocess.Popen(["node", "--env-file=/etc/openmausbot/gbrain-internal.env",
                                      str(HERE.parent / "continuous.ts"), stage],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def call(self, op, **data):
        try:
            self.policy.check_current()
            print(encode(dict(op=op, **binding(self.policy), **data)), file=self.proc.stdin, flush=True)
            result = json.loads(self.proc.stdout.readline())
            require("result" in result, result.get("error", "BRIDGE_FAILED"))
        except ValueError as e:
            raise RuntimeError("BRIDGE_OR_CONFIGURATION_FAILURE") from e
        return result["result"]

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=10)
        self.proc.stdout.close()


def decode(raw):
    def unique(pairs):
        require(len(dict(pairs)) == len(pairs), "DUPLICATE_KEY")
        return dict(pairs)
    obj = json.loads(raw, object_pairs_hook=unique, parse_float=D,
                     parse_constant=lambda _: require(False, "INVALID_NUMBER"))
    require(isinstance(obj, dict), "OBJECT_REQUIRED")
    return obj


class Replay:
    def __init__(self, bridge, folder, stage, trial=None):
        self.trial = trial
        self.started = time.monotonic()
        self.bridge, self.folder, self.stage = bridge, folder, stage
        self.cap, self.end = (240, TRIAL) if stage == "A" else (750, END)
        self.cost = Counter(calls=0, input=0, output=0, cachedInput=0, missing_usage=0, cache_unreported=0, tool_denials=0)
        self.tools = Counter(dict.fromkeys(TOOLS, 0))
        self.book = Account(bridge.policy)
        self.engine = version()
        self.last_answer = None
        self.interrupted = self.error = self.base = None
        self.memory, self.decisions = [], []
        self.feed = Feed()
        self.current = self.feed.bars("1h", 1)[0]["close"]
        self.mark = self.current

    def log(self, name, row):
        path = self.folder / (name + ".jsonl")
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a") as f:
            print(encode(row), file=f, flush=True)
            if name in ("decisions", "method-claims", "method-receipts"):
                os.fsync(f.fileno())

    def infer(self, reasons):
        now, b = self.feed.now, self.book
        packet = dict(remaining_requests=self.cap-self.cost["calls"], minutes_left=(self.end-now)//60,
                      prior_decisions=[{"t":r["t"],"action":r["answer"]["action"],"reason":r["answer"]["reason"]}
                                       for r in self.decisions[-4:]] if self.stage=="B" else [],
                      current=self.current, account=b.snapshot(self.mark), triggers=reasons,
                      context={i: self.feed.bars(i, n) for i, n in (("1h", 8), ("4h", 4), ("1d", 3), ("15m", 4))},
                      recent_events=b.events[-8:], learning=self.stage == "B")
        turns, used, recalled = [], 0, set()
        while self.cost["calls"] < self.cap:
            result = self.bridge.call("infer", now=now, packet=packet, turns=turns, remaining=4-used)
            self.cost["calls"] += 1
            reply = result["reply"]
            self.log("requests", dict(t=now, **result))
            if not reply.get("usage"):
                self.cost["missing_usage"] += 1
            else:
                self.cost.update(reply["usage"])
                self.cost["cache_unreported"] += int("cachedInput" not in reply["usage"])
            if reply.get("error"):
                raise RuntimeError(reply["error"])
            require(reply.get("actualModel") == "gpt-6.3-astra" and reply.get("usage"), "UNVERIFIED_REPLY")
            calls = reply.get("toolCalls")
            if not calls:
                self.last_answer = digest(reply["text"].encode())
                return decode(reply["text"]), recalled
            require(used + len(calls) <= 4 and len({c["id"] for c in calls}) == len(calls), "TOOL_LIMIT")
            turns.append(dict(role="assistant", content=reply["text"], tool_calls=[
                dict(type="function", id=c["id"], function=dict(name=c["name"], arguments=c["arguments"])) for c in calls]))
            for c in calls:
                name = c["name"]
                require(name in TOOLS, "TOOL_DENIED")
                self.tools[name] += 1
                used += 1
                args = decode(c["arguments"])
                if name == "GBrain":
                    out = self.bridge.call("recall", now=now, query=args["query"])
                    recalled.update(r["ref"] for r in out)
                    self.memory.append(dict(t=now, event="recall", refs=[r["ref"] for r in out]))
                else:
                    try:
                        out = self.feed.tool(name, args, b.equity(self.mark))
                        encode(out)
                    except (ValueError, TypeError, ArithmeticError, SyntaxError, KeyError, IndexError, RecursionError):
                        self.cost["tool_denials"] += 1
                        out = {"error": "Invalid expression, argument, missing sample, or more than 240 output values"}
                self.log("tools", dict(t=now, name=name, args=args, output=out))
                turns.append(dict(role="tool", tool_call_id=c["id"], content=encode(out)))
        self.interrupted = now
        return None, recalled

    def decide(self, reasons):
        t, b = self.feed.now, self.book
        self.last, self.reference = t, self.current
        self.due, self.above, self.below = t + 3600, None, None
        try:
            a, refs = self.infer(reasons)
            if a is None:
                return
            minutes, above, below = check_wake(a, self.current)
            require(a["action"] in ("market_entry", "conditional_entry", "reduce", "close", "protect", "cancel", "wait")
                    and isinstance(a["reason"], str) and a["reason"].strip(), "ACTION_SCHEMA")
            for use in a.get("uses", []):
                require(isinstance(use, dict) and set(use) == {"ref", "use", "reason"} and use["ref"] in refs and use["use"] in ("adopt", "adjust", "reject", "revise")
                        and isinstance(use["reason"], str) and use["reason"], "UNSEEN_REFERENCE")
            self.due, self.above, self.below = t + minutes * 60, above, below
        except (KeyError, TypeError, ValueError) as e:
            if str(e)=="UNVERIFIED_REPLY":
                raise
            b.record(t, "format_errors", reason=type(e).__name__)
            return
        self.bridge.call("check")
        row = dict(t=t, triggers=reasons, answer=a, current=self.current, receipt=self.last_answer)
        self.log("decisions", row)
        self.decisions.append(row)
        try:
            b.submit(a, t, self.current)
        except ValueError as e:
            b.record(t, "risk_rejected", reason=str(e))
        for use in a.get("uses", []):
            self.memory.append(dict(t=t, event=use["use"], decision=len(self.decisions), **use))
        if self.stage == "B" and a.get("lesson"):
            self.publish(row, refs)
        print(iso(t), len(self.decisions), self.cost["calls"], a["action"], flush=True)

    def publish(self, row, refs):
        a, t = row["answer"], row["t"]
        evidence = next((r for r in self.decisions[-5:-1] if r["t"] == a.get("evidence_at")), None)
        revised = [u["ref"] for u in a.get("uses", []) if u["use"] == "revise" and u["ref"] in refs]
        if not evidence or len(revised) > 1:
            self.memory.append(dict(t=t, event="insufficient_evidence"))
            return
        method = dict(run=digest(self.folder.name), decision=row["receipt"], evidence=evidence["receipt"],
                      evidenceAt=evidence["t"], now=t, lesson=a["lesson"])
        if revised:
            method["supersedes"] = revised[0]
        require(version() == self.engine, "ENGINE_CHANGED")
        self.log("method-claims", method)
        receipt = self.bridge.call("publish", trial=self.trial, method=method)
        self.memory.append(dict(t=t, event="write", decision=len(self.decisions), **receipt))
        self.log("method-receipts", self.memory[-1])

    def run(self):
        self.decide(["start"])
        while self.feed.now < self.end:
            row = self.feed.advance()
            now = self.feed.now
            self.base = self.base or row["open"]
            self.current = row["close"]
            self.mark = row.get("mark") or self.current
            reasons = self.book.step(now - 60, row)
            if self.above and row["high"] >= self.above:
                reasons.append("wake_price_above")
            if self.below and row["low"] <= self.below:
                reasons.append("wake_price_below")
            if now-self.last >= 1800 and abs(self.current/self.reference-1) >= D(".013"):
                reasons.append("move")
            if now >= self.due:
                reasons.append("scheduled")
            if self.cost["calls"] >= self.cap and self.interrupted is None and now < self.end:
                self.interrupted = self.last
            if reasons and now < self.end and self.interrupted is None:
                self.decide(reasons)
        self.bridge.call("check")

    def report(self):
        b, n, now = self.book, len(self.book.trades), self.feed.now
        equity = b.equity(self.mark)
        return dict(stage=self.stage, start=START, now=now, minutes=(now-START)//60, missing=self.feed.missing,
                    error=self.error, interrupted_at=self.interrupted, decisions=len(self.decisions),
                    account=dict(initial=INITIAL, **b.snapshot(self.mark), return_pct=(equity/INITIAL-1)*100,
                                 max_drawdown_pct=b.drawdown*100, fees=b.fees, funding_paid=b.funding,
                                 btc_pct=(self.current/self.base-1)*100 if self.base else None),
                    quality=dict(trades=b.trades, ambiguous_bars=b.counts["ambiguous_bars"],
                                 win_pct=100*sum(x["net"] > 0 for x in b.trades)/n if n else None,
                                 average_minutes=sum(x["minutes"] for x in b.trades)/n if n else None),
                    orders=dict(counts=b.counts, events=b.events),
                    memory=dict(writes=sum(x["event"] == "write" for x in self.memory), trace=self.memory),
                    cost=dict(**self.cost, tools=self.tools, seconds=time.monotonic()-self.started))


def version():
    files = [HERE / n for n in ("run.py", "market.py", "engine.py", "audit.py")]
    files += [HERE.parent / n for n in ("continuous.ts", "continuous-memory.ts")]
    files += [ROOT / "server/agency/training-experience.ts", ROOT / "server/agent-experience.ts"]
    return digest([digest(f.read_bytes()) for f in files])


def verify_trial(folder, fingerprint):
    """Never admit a partial run, unverifiable receipts or a changed policy/engine."""
    bill = json.loads((folder / "bill.json").read_bytes())
    costs, counts = bill["cost"], bill["orders"]["counts"]
    require(bill["stage"] == "A" and bill["fingerprint"] == fingerprint and bill.get("engine") == version()
            and bill["minutes"] == 4320 and bill["now"] == TRIAL and not bill["error"]
            and bill["interrupted_at"] is None and bill["memory"]["writes"] == 0
            and not counts["format_errors"] and not costs["missing_usage"] and 0 < costs["calls"] <= 240
            and bill["quality"]["trades"] and not bill["missing"].get("klines"), "TRIAL_INCOMPLETE")
    requests = [json.loads(line) for line in (folder / "requests.jsonl").read_bytes().splitlines()]
    decisions = [json.loads(line) for line in (folder / "decisions.jsonl").read_bytes().splitlines()]
    require(len(requests) == costs["calls"] and len(decisions) == bill["decisions"] and decisions[0]["t"] == START,
            "INCOMPLETE_RECEIPTS")
    used, tool_counts, tokens = Counter(), Counter(), Counter()
    replies = {}
    for r in requests:
        reply, t = r["reply"], r["t"]
        require(not reply.get("error") and reply.get("usage") and reply.get("actualModel") == "gpt-6.3-astra"
                and START <= t < TRIAL, "UNVERIFIED_REQUEST")
        calls = reply.get("toolCalls") or []
        used[t] += len(calls)
        tool_counts.update(call["name"] for call in calls)
        tokens.update(reply["usage"])
        if not reply.get("toolCalls"):
            require(t not in replies, "DUPLICATE_DECISION")
            replies[t] = r
    require(set(used) == set(replies) and len(replies) == len(decisions) and max(used.values()) <= 4, "TOOL_BUDGET")
    require(tool_counts == Counter(costs["tools"]) and
            all(tokens[k] == costs[k] for k in ("input", "output", "cachedInput")), "COST_MISMATCH")
    for d in decisions:
        reply = replies[d["t"]]
        require(json.loads(reply["reply"]["text"]) == d["answer"]
                and d["receipt"] == digest(reply["reply"]["text"].encode()), "ANSWER_DRIFT")
    for event in bill["orders"]["events"]:
        if event["event"] in ("invalidate_above", "invalidate_below"):
            require(event["high"] >= event["threshold"] if event["event"]=="invalidate_above"
                    else event["low"] <= event["threshold"], "INCORRECT_CANCELLATION")
    from audit import verify_path
    verify_path(folder, bill)
    gate = dict(stage="A", verified=True, bill=digest((folder / "bill.json").read_bytes()))
    path = folder / "verified.json"
    if path.exists():
        require(json.loads(path.read_bytes()) == gate, "TRIAL_CHANGED")
    else:
        with path.open("x") as f:
            f.write(encode(gate))


def main():
    os.umask(0o077)
    stage, *args = sys.argv[1:]
    require((stage == "A" and not args) or
            (stage == "B" and len(args) == 1 and re.fullmatch(r"A-[0-9]+",args[0])), "INVALID_STAGE")
    PRIVATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not PRIVATE.is_symlink() and PRIVATE.stat().st_uid == os.getuid(), "PRIVATE_DIRECTORY")
    PRIVATE.chmod(0o700)
    lockfile = (PRIVATE / "run.lock").open("a")
    fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
    folder = PRIVATE / (stage + "-" + str(time.time_ns()))
    bridge = Bridge(local_policy(), stage)
    try:
        lock = bridge.call("check")
        engine = version()
        if stage == "B":
            verify_trial(PRIVATE / args[0], lock["fingerprint"])
        folder.mkdir(mode=0o700)
        print(folder, flush=True)
        replay = Replay(bridge, folder, stage, args[0] if args else None)
        try:
            replay.run()
            require(engine == version(), "ENGINE_CHANGED")
        except Exception as e:
            replay.error = str(e) if isinstance(e, (ValueError, RuntimeError)) and len(str(e)) < 80 else type(e).__name__
            raise
        finally:
            with os.fdopen(os.open(folder / "bill.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as bill:
                bill.write(encode(dict(**replay.report(), engine=engine, **lock)))
            report(folder)
        if stage == "A" and replay.interrupted is None:
            verify_trial(folder, lock["fingerprint"])
    finally:
        bridge.close()
        lockfile.close()


if __name__ == "__main__":
    main()
