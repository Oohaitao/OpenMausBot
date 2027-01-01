"""Deterministic branch tests. Deployed replay and Nautilus comparisons use real market events."""
from decimal import Decimal as D
import os
from pathlib import Path
import unittest
from unittest.mock import patch
from dotenv import dotenv_values

from pydantic import ValidationError
from investment.conditional import Plan, Scope, Trigger
from investment.scenario import Sample, Replay, TradeStudy, Directive, Funding, replay, compare
from investment.replay_risk import local_policy, account_policy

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


@unittest.skipUnless(Path("/etc/openmausbot/quant.env").is_file(), "Requires the Home-Intel account settings")
class TestReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        env = dotenv_values("/etc/openmausbot/quant.env")
        ctx = patch.dict(os.environ, {k:env[k] for k in ("DATABASE_URL","INVESTMENT_STATE_DIR") if env.get(k)})
        ctx.start()
        cls.addClassCleanup(ctx.stop)
        from investment.authorization import read_grant
        from investment.replay_risk import local_mandate
        from services.trading_settings import read_risk_settings
        owner, pool, _ = local_mandate()
        account = int(read_grant(owner, pool)["binding"].split(":")[1])
        settings = read_risk_settings(owner, account, "CRYPTO")
        if settings.get("risk_error")=="ACCOUNT_RISK_INVALID" and settings.get("saved_fields") and (
                {"min_leverage","stop_min","take_profit_min"} - settings["saved_fields"].keys()):
            with cls().assertRaisesRegex(ValueError, "REPLAY_ACCOUNT_RISK_UNAVAILABLE"):
                local_policy()
            raise unittest.SkipTest("Owner has not completed the seven account limits. Replay is blocked.")
        cls.policy = local_policy()

    def test_account_policy_is_bound_and_cannot_be_supplied_or_changed(self):
        from investment.api import scenario_review, replay_risk, ReplayRiskRequest
        from fastapi import HTTPException
        from dataclasses import replace
        from services.trading_settings import read_risk_settings
        from investment.live_ledger import journal_path
        import sqlite3
        from contextlib import closing
        policy = self.policy
        with closing(sqlite3.connect(journal_path().resolve().as_uri()+"?mode=ro",uri=True)) as db:
            binding = db.execute("SELECT binding FROM grants WHERE owner=? AND pool=?",
                                 (policy.owner,policy.pool)).fetchone()[0]
        settings = read_risk_settings(policy.owner,int(binding.split(":")[1]),"CRYPTO")
        self.assertEqual(settings["limits"],policy.limits.model_dump())
        request = ReplayRiskRequest(pool=policy.pool)
        self.assertEqual(replay_risk(policy.owner,request),dict(limits=settings["limits"],version=policy.version))
        with self.assertRaises(HTTPException):
            replay_risk(-1,request)
        with self.assertRaises(ValidationError):
            ReplayRiskRequest(pool=policy.pool, limits=settings["limits"])
        self.assertEqual(account_policy(policy.owner,policy.pool).version,policy.version)
        with self.assertRaisesRegex(ValueError,"ACCOUNT_RISK_CHANGED"):
            replace(policy,version="obsolete").check_current()
        with self.assertRaises(HTTPException):
            scenario_review(policy.owner,study([sample(120)]))
        with self.assertRaises(ValidationError):
            study([sample(120)],limits=settings["limits"])

    def test_read_real_boundary_and_reject_one_unit_over(self):
        policy = self.policy
        l = policy.limits
        equity, price = D(10000), D(100)
        entry, total = l.entry_margin_cap, min(D(1),l.total_margin_cap)
        self.assertEqual(set(l.model_dump()), {"min_leverage","max_leverage","stop_min","take_profit_min","margin_per_entry","margin_total","stop_risk"})
        args = dict(equity=equity,held=D(0),price=price,fee=D(0),
                    stop=price*(1-D(str(l.stop_min))*D(".99")/l.max_leverage),
                    take=price*(1+D(str(l.take_profit_min))*D(".99")/l.max_leverage))
        quantity = equity*min(entry,total)/(price/l.max_leverage)
        self.assertEqual(policy.max_target(equity,D(0),price),quantity)
        full = equity*total/(price/l.max_leverage)
        self.assertEqual(policy.max_target(equity,full,price),full)
        policy.check_entry(target=quantity,**args)
        for change,reason in [
            (dict(target=quantity+D(".001")), "ACCOUNT_MARGIN_LIMIT"),
            (dict(stop=args["stop"]+D(".000001")),"STOP_DISTANCE_TOO_SMALL"),
            (dict(take=args["take"]-D(".000001")),"TAKE_PROFIT_DISTANCE_TOO_SMALL"),
            (dict(stop=price),"STOP_DIRECTION_INVALID"),
            (dict(take=price),"TAKE_PROFIT_DIRECTION_INVALID"),
            (dict(stop=price*(1-l.stop_risk_cap/l.max_leverage)-D(".000001")),"ACCOUNT_STOP_RISK_LIMIT"),
        ]:
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError,reason):
                policy.check_entry(**{**args,"target":quantity,**change})

    def test_risk_endpoint_refuses_an_extra_loss_budget_before_assessment(self):
        from fastapi import HTTPException
        from investment.api import Assessment, feasibility
        for override in (0, 0.0025):
            request = Assessment(snapshot={}, targets=[dict(product="BTC", intent="open", quantity="1",
                                                           max_risk=override, exit="stop")])
            with self.assertRaises(HTTPException) as error:
                feasibility(self.policy.owner, request)
            self.assertEqual((error.exception.status_code,error.exception.detail),
                             (422,"ACCOUNT_RISK_OVERRIDE_FORBIDDEN"))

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
        excessive = self.policy.max_target(D("10100"),D(0),D("50000.05")).quantize(D(".001"))+D(".001")
        for kwargs in [dict(target=excessive),dict(stop="45000"),dict(target=".042",stop="50000")]:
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
        scoped = tape.model_copy(update={"scope":SCOPE.model_copy(update={"account":self.policy.pool})})
        self.assertEqual(scenario_review(self.policy.owner,scoped),compare(scoped))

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
        limits = self.policy.limits
        required = D(".001") * D("50091.1") / limits.max_leverage / limits.entry_margin_cap
        result=replay(data.model_copy(update={"equity":required/2}),"optimistic")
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
                target = D(".041")
                if bid == "48809.1":
                    cap = self.policy.max_target(D(10000),D(0),D(bid)+D(".05"))
                    target = (cap // D(".001") + 1)*D(".001")
                decision=terms(target=-target,limit=limit,stop=stop,take="47715")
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
