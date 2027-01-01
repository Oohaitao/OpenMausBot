"""Trade facts must survive narrative pruning at every real decision cutoff."""
from decimal import Decimal as D
import json
import unittest

from decision import parse
from guard import PRIVATE, ROOT, digest, iso, load
from trade_memory import trading
from plans import CASH, Session, TERMS
from replay import DEV, load_window, replay_guard
from settlement import percent, reconcile
from verify_plans import wire_hash


class TradeMemoryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scope = replay_guard(learning=True)
        cls.policy = scope.__enter__()
        cls.addClassCleanup(scope.__exit__, None, None, None)
        cls.tape = load_window(DEV[5])
        cls.stream = load(ROOT/"paired-2-6-paths.json")["v2"]
        cls.originals = {}
        for stage in ("v2", "v2-ref"):
            for f in (PRIVATE/("paired-2-6-"+stage)).glob("*.response"):
                reply = load(f)["reply"]
                cls.originals[wire_hash(reply)] = (reply["text"], json.loads(
                    load(f.with_suffix(".request"))["body"]["messages"][1]["content"]))

    def walk(self):
        b = Session(self.tape, self.policy)
        history = []
        for row, link in zip(self.stream["trading"]["trace"], self.stream["links"], strict=True):
            self.assertEqual(b.now, self.tape.start + row["n"] * 60)
            text, _ = self.originals[row["receipt"]]
            yield b, history, row, link
            obj = parse(text)
            b.decide(b.event["id"], obj, row["receipt"])
            history.append(dict(at=iso(self.tape.start+row["n"]*60),
                                **{k:v for k,v in obj.items() if k!="claim"}))

    def test_actual_cutoffs_and_rolling_loss_of_context(self):
        report = load(ROOT/"paired-2-6-check.json")["v2"]["closed"]
        decisions = []
        for b, history, row, link in self.walk():
            n = row["n"]
            decisions.append(n)
            facts = trading(b, history)["replay"]["closedTrades"]
            self.assertEqual(len(facts), int(n>=108) + int(n>=130))
            for trade, x in zip(facts, report):
                self.assertEqual(trade, dict(side="short",
                    openedAt=iso(self.tape.start+x["entryMinute"]*60),
                    closedAt=iso(self.tape.start+(x["entryMinute"]+x["minutes"])*60),
                    reason=x["exit"], feePct=x["feePct"], netPct=x["netPct"],
                    outcome="profit" if D(x["netPct"])>0 else "loss"))
            if n in (124,129):
                self.assertIsNotNone(b.position)
                self.assertEqual(facts[-1]["outcome"], "profit")
            if n in (140,150):
                for key in (row["receipt"],link["reference"]):
                    answer, packet = self.originals[key]
                    old = packet["replay"]
                    self.assertFalse(any(d.get("plan") for d in old["previous"]))
                    self.assertFalse(any({"plan","side","qty","direction","netPct"} & e.keys()
                                         for e in old["events"]))
                    self.assertIn("多单", parse(answer)["claim"])
                self.assertEqual(facts[-1]["side"], "short")
                self.assertEqual(facts[-1]["outcome"], "loss")
        self.assertEqual(decisions[-7:], [124,129,130,140,150,160,165])

    def test_tampered_fees_direction_clock_version_and_cash_fail_closed(self):
        from trade_memory import closed_trades
        b = next(b for b, _, r, _ in self.walk() if r["n"]==140)
        for obj,k,value in [(b.events[-1],"at",b.now+60), (b.events[-1],"fee",D(0)),
                            (b.events[-1],"version",1), (b.events[0]["plan"],"direction",1),
                            (b.__dict__,"cash",b.cash+D(1))]:
            original = obj[k]
            try:
                obj[k] = value
                with self.assertRaises(ValueError):
                    closed_trades(b)
            finally:
                obj[k] = original
        self.assertEqual(len(closed_trades(b)), 2)

    def test_long_short_partial_reduction_and_costs(self):
        from trade_memory import closed_trades
        tape = load_window(DEV[0])
        for sign in (1,-1):
            b = Session(tape,self.policy)
            x = tape.rows[59].close
            worst = str(x + sign*300)
            stop = str(x-sign*round(x*D(str(self.policy.limits.stop_min))*D("1.3")/self.policy.limits.max_leverage))
            quantity = str(TERMS["step_size"]*3)
            side = "long" if sign>0 else "short"
            commands = []
            def act(kind, **args):
                step = dict(action=kind, signed=True, **args)
                receipt = digest([kind,sign])
                commands.append(dict(at=b.now,receipt=receipt,**({"version":1}|step)))
                b.decide(b.event["id"],dict(claim="测试",thesis="Test",counter="Control",**step),receipt)
            plan = dict(trigger="next_open",side=side,quantity=quantity,stop=stop,worst=worst,
                        expires=iso(b.now+300),exit=iso(b.now+900))
            act("submit",plan=plan)
            self.assertEqual(closed_trades(b), [])
            act("add",version=1,quantity=quantity,worst=worst,stop=stop)
            self.assertEqual(closed_trades(b), [])
            act("reduce",version=2,quantity=quantity)
            self.assertEqual(closed_trades(b), [])
            act("exit",version=3)
            path, = reconcile(tape,self.policy,commands)
            trade, = closed_trades(b)
            self.assertEqual((trade["side"],trade["netPct"],trade["feePct"]),
                (side, percent((path.equity-CASH)/CASH), percent(path.fees/CASH)))
            self.assertEqual(trade["outcome"], "loss" if path.equity<CASH else "profit")
            self.assertEqual(closed_trades(Session(tape,self.policy)), [])

    def test_unfilled_cancelled_expired_and_replaced(self):
        from trade_memory import closed_trades
        b = Session(self.tape,self.policy)
        submit = next(parse(self.originals[r["receipt"]][0]) for r in self.stream["trading"]["trace"]
                      if r["n"]==85)
        b.decide(b.event["id"],dict(action="wait",claim="测试",thesis="Test",counter="Control",
                 information="Next close",costOfActing="No decision",next=dict(at=iso(self.tape.start+85*60))),"wait")
        plan = submit["plan"] | dict(expires=iso(b.now+600),trigger=dict(field="close",op="lte",value="1"))
        b.decide(b.event["id"],submit|dict(plan=plan,next=dict(at=iso(b.now+60))),"start")
        self.assertEqual(closed_trades(b), [])
        b.decide(b.event["id"],submit|dict(action="replace",version=1,plan=plan,next=dict(at=iso(b.now+60))),"other")
        self.assertEqual(closed_trades(b), [])
        b.decide(b.event["id"],dict(action="cancel",claim="测试",thesis="Test",counter="Control",
                                    signed=True,version=2),"cancel")
        self.assertEqual(closed_trades(b), [])
        b.decide(b.event["id"],submit|dict(plan=plan|dict(expires=iso(b.now+60)),next=dict(at=iso(b.now+60))),"end")
        self.assertEqual(b.events[-1]["type"],"expired")
        self.assertEqual(closed_trades(b), [])
        self.assertEqual(b.cash,CASH)

    def test_all_signed_development_paths_and_known_stopped_prefixes(self):
        from memory_audit import audit
        data = audit()
        self.assertEqual(data, load(ROOT/"memory-facts.json"))
        self.assertEqual(data["totals"], dict(decisions=157,closed=13,withTrades=84))
        self.assertEqual(sum(r["stoppedPrefix"] for r in data["paths"]), 2)
        self.assertFalse(data["holdoutAuthorized"])
        self.assertEqual(data["newCalls"], 0)
