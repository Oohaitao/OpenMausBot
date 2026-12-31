"""Deterministic branch tests. Deployed replay and Nautilus comparisons use real market events."""
from decimal import Decimal as D
import unittest

from pydantic import ValidationError
from investment.conditional import Plan, Scope, Trigger
from investment.scenario import Sample, Replay, TradeStudy, Directive, Funding, replay, compare

SCOPE = Scope(environment="replay", account="normalized", venue="binance", product="BTC")


def terms(start=100, version=1, intent="open", target=".04", stop="49700", **kwargs):
    values=dict(idea="study", version=version, start=start, until=start+250, ttl=150, grant=1, approved=start,
                trigger=None, intent=intent, target=target, limit="50100" if intent!="reduce" else "49900",
                stop=stop, take="50500")
    return Directive(plan=Plan.model_validate({**values, **kwargs}), exit_at=start+300)


def sample(s, bid="50000", depth="2", **kw):
    return Sample(observed_ms=s*1000,visible_ms=s*1000+400,bid=bid,ask=D(bid)+D(".1"),
                  bid_depth=depth,ask_depth=depth,**kw)


def study(events, end=600, **changes):
    changes.setdefault("require_minutes", False)  # sparse branch tests only
    return TradeStudy(scope=SCOPE, start=95, end=end, events=events, equity="10100", **changes)


class TestReplay(unittest.TestCase):
    def test_batch_matches_step_trace_and_fees(self):
        data=study([terms(),sample(102),sample(105,"50150"),sample(401,"50100"),sample(420,"50150")])
        for name,row in compare(data)["scenarios"].items():
            book=Replay(data,name)
            for event in data.events:
                book.push(event)
            self.assertEqual(book.finish(),row)
            self.assertEqual([f["effect"] for f in row["fills"]],["open","time"])
            self.assertEqual(row["exposure"],"0")
            self.assertFalse(row["unresolved"])
            self.assertEqual(len(row["fills"]),2)
            for f in row["fills"]:
                self.assertEqual(D(f["fee"]),abs(D(f["amount"]))*D(f["price"])*D(".0005"))
            self.assertEqual(D(row["pnl"]),D(row["mid_pnl"])-D(row["spread"])-D(row["slippage"])-D(row["fees"]))
            self.assertGreater(D(row["drawdown_bps"]),0)

    def test_partial_ioc_add_and_trim_reprotect(self):
        events=[terms(),sample(102,depth=".1"),terms(110,2,"increase",".039",stop="49725"),
                sample(112),terms(120,3,"reduce",".01",stop="49800"),sample(123),
                sample(150,"49850"),sample(199,"49750"),sample(205,"49720")]
        base=replay(study(events),"base")
        self.assertEqual([f["amount"] for f in base["fills"]],["0.02","0.019","-0.029","-0.01"])
        self.assertEqual([f["effect"] for f in base["fills"]],["open","increase","reduce","stop"])
        self.assertTrue(base["fills"][0]["partial"])
        self.assertEqual([f["protected"] for f in base["fills"]],["0.02","0.039","0.01","0"])
        self.assertEqual(base["exposure"],"0")
        self.assertLess(D(base["fills"][-1]["price"]),D("49800"))

    def test_funding_is_one_signed_cash_flow_only_if_held(self):
        for short in [False,True]:
            p=terms(28700,**(dict(stop="50300",take="49500",target="-.02",limit="49900") if short else {}))
            f=Funding(at_ms=28800001,mark="50000",rate="0.0001",grade="B")
            stream=[p,sample(28710),f,f,sample(28805),sample(29004)]
            tape=TradeStudy(scope=SCOPE, start=28699,end=29100,events=stream,equity="10100",require_minutes=False)
            out=replay(tape,"base")
            self.assertEqual(D(out["funding"]),D("-.1" if short else ".2"))
            self.assertEqual(out["duplicates"],1)
            self.assertEqual(D(out["pnl"]),D(out["gross"])-D(out["fees"])-D(out["funding"]))
            missing=replay(tape.model_copy(update={"events":[p,stream[1],*stream[4:]]}),"base")
            self.assertIn("missing_funding",missing["unresolved"])
            self.assertIsNone(missing["pnl"])

    def test_trigger_and_limit_require_fresh_quote_and_no_implicit_fill(self):
        p=terms(trigger=Trigger(source="ask",price="49999",direction="above"),limit="50001")
        result=compare(study([p,sample(105),sample(106),sample(108),sample(260,"50100"),sample(405,"50200")]))
        self.assertFalse(result["scenarios"]["base"]["fills"])
        self.assertEqual(result["scenarios"]["optimistic"]["fills"][0]["at"],107)
        self.assertEqual(result["scenarios"]["base"]["orders"],[])
        self.assertIn("execution_expired",[e["reason"] for e in result["scenarios"]["base"]["transitions"]])

    def test_gap_protection_partial_exit_retries_only_the_residue(self):
        p=terms()
        out=replay(study([p,sample(102),sample(210,"49000",depth=".1"),sample(250,"48900")]),"base")
        self.assertEqual([f["amount"] for f in out["fills"]],["0.04","-0.02","-0.02"])
        self.assertEqual([f["effect"] for f in out["fills"]],["open","stop","stop"])
        self.assertEqual(out["exposure"],"0")
        self.assertEqual(len(set(o["key"] for o in out["orders"])),3)
        self.assertEqual(out["fills"][1]["protected"],"0.02")

    def test_unavailable_exit_and_account_or_time_mismatch(self):
        result=replay(study([terms(),sample(104)]),"base")
        self.assertIsNone(result["pnl"])
        self.assertIn("open_position",result["unresolved"])
        self.assertEqual(result["exposure"],"0.04")
        self.assertEqual(replay(study([terms(approved=None),sample(104)]),"base")["orders"],[])
        with self.assertRaises(ValidationError):study([sample(120),sample(119)])
        with self.assertRaises(ValidationError):study([sample(102),sample(102,"49900")])
        with self.assertRaises(ValidationError):study([sample(700)])
        with self.assertRaises(ValidationError):study([terms(target=".0009")])
        with self.assertRaises(ValidationError):study([sample(120,"0")])
        with self.assertRaises(ValidationError):study([terms(idea="a"),terms(120,2,"increase",idea="b")])

    def test_duplicate_tickets_caps_and_risk(self):
        p=terms()
        out=replay(study([p,p,sample(103),sample(103),sample(404)]),"base")
        self.assertEqual((out["duplicates"],len(out["orders"])),(2,2))
        for kwargs in [dict(target=".041"),dict(stop="49000"),dict(target=".042",stop="49900")]:
            out=replay(study([terms(**kwargs),sample(102)]),"base")
            self.assertFalse(out["orders"])
            self.assertEqual(out["pnl"],"0")

    def test_bare_exit_not_inferred_from_incomplete_history(self):
        p=terms(trigger=Trigger(source="ask",price="49999",direction="above"))
        result=replay(study([p,sample(102)]),"base")
        self.assertEqual(result["orders"],[])
        self.assertEqual(result["exposure"],"0")
        self.assertEqual(result["transitions"][-1]["reason"],"plan_expired")

    def test_double_charge_and_false_quote_rejected(self):
        f=Funding(at_ms=28800001,mark="50000",rate="0.0001",grade="B")
        with self.assertRaises(ValidationError):
            study([f,Funding(at_ms=28800002,mark="50000",rate="0.0002",grade="B")],end=30000)
        with self.assertRaises(ValidationError):
            study([sample(103,"50000.15")])
        with self.assertRaises(ValidationError):
            study([Sample(observed_ms=104000,visible_ms=103900,bid="50000",ask="50001",bid_depth=1,ask_depth=1)])

    def test_invalidation_applies_on_same_observation_as_a_trigger(self):
        p=terms(trigger=Trigger(source="bid",price="49999",direction="above"),invalidate_above="50000")
        result=replay(study([p,sample(103),sample(120)]),"base")
        self.assertFalse(result["orders"])
        self.assertEqual(result["transitions"][-1]["reason"],"invalidation")

    def test_no_post_expiry_entry_while_missing_exit(self):
        p=terms()
        out=replay(study([p,sample(400),sample(402)]),"base")
        self.assertFalse(out["orders"])
        self.assertEqual(out["pnl"],"0")

    def test_api_and_in_memory_identical(self):
        from investment.api import scenario_review
        tape=study([terms(),sample(103),sample(410)])
        self.assertEqual(scenario_review(1,tape),compare(tape))

    def test_missing_book_while_holding_is_not_an_executable_path(self):
        data=study([terms(),sample(102),sample(405,"49990")],require_minutes=True)
        result=replay(data,"base")
        self.assertIn("missing_held_quote",result["unresolved"])
        self.assertIsNone(result["pnl"])
        self.assertIsNotNone(result["gross"])

    def test_quote_at_or_before_activation_cannot_stand_for_next_order(self):
        stale=Sample(observed_ms=99000,visible_ms=102000,bid="50000",ask="50001",bid_depth=1,ask_depth=1)
        result=replay(study([terms(),stale]),"optimistic")
        self.assertFalse(result["orders"])
        self.assertEqual(result["pnl"],"0")

    def test_nontradable_size_and_tiny_equity_do_not_become_one_lot(self):
        data=study([terms(target=".001",stop="50090"),sample(105,"50091"),sample(404)])
        result=replay(data.model_copy(update={"equity":D("220")}),"optimistic")
        self.assertFalse(result["orders"])

    def test_no_automatic_reversal_or_downgrade_to_real_execution(self):
        with self.assertRaises(ValidationError):
            terms(intent="reverse")
        with self.assertRaises(ValidationError):
            TradeStudy(scope=Scope(environment="observation",account="normalized",venue="binance",product="BTC"),
                       start=50,end=105,events=[sample(101)])

    def test_adverse_fill_cannot_hide_a_stop_already_hit_or_create_capacity(self):
        for bid,stop,limit in [("48298","48270","48050"),("48278","48270","48050"),
                               ("48269.9","48270","48050"),("48809.1","48860","48620")]:
            with self.subTest(bid=bid):
                decision=terms(target="-.041",limit=limit,stop=stop,take="47715")
                tape=TradeStudy(scope=SCOPE,start=95,end=500,events=[decision,sample(105,bid)])
                for name,r in compare(tape)["scenarios"].items():
                    self.assertFalse(r["orders"],name)
                    self.assertTrue(any(t["reason"] in ("precheck_failed","size_outside","price_outside")
                                        for t in r["transitions"]))

    def test_long_stop_and_target_on_raw_book_are_binding(self):
        for bid,stop,take,limit in [("48999.9","49000","50000","49200"),
                                    ("49999.9","49700","50000","49990")]:
            with self.subTest(bid=bid):
                p=terms(target=".01",limit=limit,stop=stop,take=take)
                for result in compare(study([p,sample(105,bid)]))["scenarios"].values():
                    self.assertFalse(result["orders"])
