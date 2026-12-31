"""Branch tests for immutable program input. No database, venue or account writer."""
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal as D
import unittest

from pydantic import ValidationError

from investment.conditional import ConditionalBook, Plan, Scope, Trigger, project, Trace


class ProgramTest(unittest.TestCase):
    def setUp(self):
        self.scope = Scope(environment="replay", account="normalized", venue="binance", product="BTC")
        self.book = ConditionalBook(self.scope)
        self.plan = Plan(idea="one", version=1, start=100, until=250, ttl=20, grant=2, approved=99,
                         trigger=Trigger(source="mark", direction="above", price="100"),
                         intent="open", target="2", limit="102", stop="95", take="109")
        self.events = []

    def modify(self, **change):
        return Plan.model_validate({**self.plan.model_dump(), **change})

    def event(self, kind, at, **kwargs):
        payload = dict(kind=kind, at=at, event=str(len(self.events)), **kwargs)
        self.events.append(payload)
        return self.book.accept(payload)

    def price(self, at, value="101", **more):
        return self.event("market", at, source=more.pop("source", "mark"), observed=at,
                          visible=at, price=value, venue=more.pop("venue","binance"),
                          product=more.pop("product","BTC"), **more)

    def check(self, at, **changes):
        facts = dict(program=self.book.program, grant=2, authorized=True, risk=True, valid_until=at+30, checked=at,
                     position=str(self.book.position), bound="3", bid="100.9", ask="101", clear=True,
                     protection_ok=True, other_entry=False)
        return self.event("check", at, **{**facts, **changes})

    def active(self):
        self.event("prepare", 100, plan=self.plan.model_dump(mode="json"))
        self.assertEqual(self.price(101)["reason"], "triggered")
        cmd = self.check(102)
        self.assertEqual(cmd["effect"], "submit")
        return cmd["client"]

    def report(self, at, key, state, qty, position):
        return self.event("receipt", at, client=key, status=state, cumulative=str(qty), position=str(position))

    def test_source_approval_deadlines_and_no_implicit_fill(self):
        self.event("prepare", 100, plan=self.plan)
        for source in ("bid", "ask", "last"):
            self.assertEqual(self.price(101, source=source)["reason"], "source_mismatch")
        self.assertEqual(self.price(102, "100")["reason"], "not_met")
        self.assertEqual(self.price(103)["reason"], "triggered")
        self.assertEqual(self.book.position, 0)
        self.assertEqual(self.check(104, ask="103")["reason"], "price_outside")
        self.assertEqual(self.check(123)["reason"], "execution_expired")
        self.assertEqual(self.check(124)["effect"], "none")
        self.assertEqual(self.book.position, 0)

    def test_preflight_is_bound_to_one_version_and_account(self):
        for changes in (dict(authorized=False), dict(grant=3), dict(program="old"), dict(risk=False),
                        dict(position="1"), dict(bound="1.99"), dict(other_entry=True),
                        dict(protection_ok=False), dict(valid_until=102), dict(checked=99),
                        dict(ask="109"), dict(bid="101.1"), dict(clear=False)):
            self.setUp()
            self.event("prepare", 100, plan=self.plan)
            self.price(101)
            self.assertNotEqual(self.check(102, **changes)["effect"], "submit", changes)
        with self.assertRaises(ValidationError):
            Scope.model_validate({**self.scope.model_dump(), "environment": "live"})
        self.setUp()
        self.event("prepare", 100, plan=self.modify(approved=None))
        self.price(101)
        self.assertEqual(self.check(102)["effect"], "wake_lead")

    def test_alert_requires_explicit_clearance_and_new_facts(self):
        self.event("prepare", 100, plan=self.plan)
        self.price(101)
        self.assertEqual(self.event("alert", 101, alert="risk", product="OTHER")["reason"], "other_product")
        for code in ("high_news", "risk"):
            self.assertEqual(self.event("alert", 102, alert=code, product="BTC")["effect"], "wake_lead")
        self.assertNotEqual(self.check(103)["effect"], "submit")
        self.event("clear", 104, alert="risk", product="BTC")
        self.assertNotEqual(self.check(105)["effect"], "submit")
        self.event("clear", 106, alert="high_news", product="BTC")
        self.assertNotEqual(self.check(107, checked=105)["effect"], "submit")
        self.assertEqual(self.check(108)["effect"], "submit")
        self.assertEqual(self.check(109)["effect"], "none")

    def test_ack_partial_cancel_race_and_protection(self):
        key = self.active()
        self.assertEqual(self.report(103, key, "ack", 0, 0)["state"], "working")
        self.assertEqual(self.report(104, key, "partial", ".5", ".5")["state"], "partially_filled")
        self.assertEqual(self.book.remaining, D("1.5"))
        self.assertEqual(self.event("prepare", 105, plan=self.plan)["reason"], "kept")
        self.assertEqual(self.event("prepare", 105, plan=self.modify(idea="two"))["reason"], "master_exists")
        new = self.modify(version=2, limit="101.5", start=106, approved=106)
        command = self.event("prepare", 106, plan=new)
        self.assertEqual((command["effect"], command["client"]), ("cancel", key))
        self.assertEqual(self.event("prepare", 106, plan=new)["effect"], "none")
        self.assertNotEqual(self.report(107, "protection", "cancelled", 0, 0)["effect"], "submit")
        self.report(108, key, "partial", ".8", ".8")
        self.assertEqual(self.book.plan.version, 1)
        self.assertTrue(self.book.cancelling)
        self.report(109, key, "cancelled", ".9", ".9")
        self.assertEqual(self.book.plan.version, 2)
        self.assertEqual(self.book.position, D(".9"))
        self.assertNotEqual(self.check(109)["effect"], "submit")
        self.price(110)
        self.assertNotEqual(self.check(111, protection_ok=False)["effect"], "submit")
        self.event("protected", 112, position=".9", stop="95")
        order = self.check(113)
        self.assertEqual((order["effect"], order["delta"]), ("submit", "1.1"))
        self.assertNotEqual(order["client"], key)
        self.report(114, order["client"], "filled", "1.1", "2")
        self.assertEqual(self.book.position, D(2))
        self.assertNotEqual(self.check(115)["effect"], "submit")
        self.assertEqual(self.event("prepare", 116, plan=self.plan)["reason"], "stale_version")

    def test_unknown_resend_conflict_and_full_fill_during_cancel(self):
        key = self.active()
        self.report(103, key, "unknown", 0, 0)
        self.assertTrue(self.book.unknown)
        for e in (self.check(104), self.event("cancel", 105, program=self.book.program),
                  self.event("prepare", 106, plan=self.modify(version=2)), self.price(107)):
            self.assertNotIn(e["effect"], ("submit", "cancel"))
        self.assertEqual(self.report(108, key, "ack", 0, 0)["state"], "working")
        new = self.modify(version=2, start=109, approved=109, limit="101")
        self.event("prepare", 109, plan=new)
        self.report(110, key, "filled", "2", "2")
        self.assertEqual(self.book.state, "filled")
        self.assertIsNone(self.book.replacement)
        self.assertNotEqual(self.check(111)["effect"], "submit")
        self.assertNotEqual(self.report(112, key, "cancelled", "1", "1")["effect"], "submit")
        self.assertEqual(self.book.position, D(2))

    def test_reverse_requires_exit_then_fresh_independent_clearance(self):
        self.book = ConditionalBook(self.scope, position=D("-1"), stop=D("107"))
        self.event("prepare", 100, plan=self.modify(intent="reverse"))
        self.price(101)
        leg = self.check(102)
        self.assertEqual((leg["effect"], leg["delta"], leg["reduce_only"]), ("submit", "1", True))
        self.assertNotEqual(self.check(103)["effect"], "submit")
        self.report(104, leg["client"], "filled", 1, 0)
        self.assertNotEqual(self.check(105, checked=102)["effect"], "submit")
        self.assertNotEqual(self.check(106, position="-1")["effect"], "submit")
        new = self.check(107)
        self.assertEqual((new["effect"], new["delta"], new["reduce_only"]), ("submit", "2", False))
        self.assertNotEqual(new["client"], leg["client"])

    def test_repeat_restore_and_safety(self):
        key = self.active()
        check = self.events[-1]
        with ThreadPoolExecutor(max_workers=8) as threads:
            self.assertTrue(all(r["effect"] == "none" for r in threads.map(self.book.accept, [check]*24)))
        self.report(103, key, "partial", ".3", ".3")
        self.assertEqual(self.report(104, key, "partial", ".3", ".3")["delta_filled"], "0")
        restored = project(Trace(scope=self.scope, events=self.events+[check]))
        self.assertEqual(sum(r["effect"]=="submit" for r in restored["results"]), 1)
        self.assertEqual(restored["position"], "0.3")
        self.assertTrue(restored["read_only"])
        self.assertEqual(self.report(105, key, "filled", "3", "3")["effect"], "reconcile")
        self.assertEqual(self.book.position, D(".3"))
        self.assertTrue(self.book.unknown)
        self.assertEqual(self.book.accept({**check,"grant":42})["effect"], "reconcile")

    def test_invalidated_in_flight_and_unconfirmed_invalidation(self):
        for unknown in (True, False):
            self.setUp()
            self.plan = self.modify(invalidate_below="98")
            key = self.active()
            if unknown:
                self.report(103, key, "unknown", 0, 0)
                self.assertNotEqual(self.report(104, key, "sent", 0, 0)["effect"], "submit")
                self.assertTrue(self.book.unknown)
                self.assertEqual(self.price(105, "97")["effect"], "reconcile")
                cancel = self.report(106, key, "ack", 0, 0)
            else:
                cancel = self.price(105, "97")
            self.assertEqual((cancel["effect"], cancel["client"]), ("cancel", key))
            self.assertEqual(self.price(107, "96")["effect"], "none")
            self.report(108, key, "cancelled", ".5", ".5")
            self.assertEqual(self.book.position, D(".5"))
            self.assertEqual(self.book.state, "terminated")

    def test_expiry_beats_kept_and_unknown_until_settlement(self):
        key = self.active()
        self.assertEqual(self.event("prepare", 121, plan=self.plan)["effect"], "cancel")
        self.assertEqual(self.event("prepare", 122, plan=self.plan)["effect"], "none")
        self.report(123, key, "unknown", 0, 0)
        self.assertEqual(self.event("tick", 250)["effect"], "reconcile")
        self.assertEqual(self.report(260, key, "cancelled", 0, 0)["state"], "terminated")
        self.assertEqual(self.event("prepare", 261, plan=self.plan)["effect"], "none")

    def test_protection_must_cover_the_position_before_more_risk(self):
        key = self.active()
        self.report(103, key, "filled", 2, 2)
        self.assertEqual(self.event("protected", 104, position="2", stop="94.5")["effect"], "reconcile")
        self.assertEqual(self.book.protected, 0)
        self.assertEqual(self.event("protected", 105, position="2", stop="96")["reason"], "protection_confirmed")
        self.assertEqual(self.event("prepare", 106, plan=self.modify(
            intent="increase", version=2, target="3"))["reason"], "stop_widening")
        change = self.modify(intent="reduce", version=3, target="1", stop="96", limit="100")
        self.event("prepare", 107, plan=change)
        self.price(108)
        order = self.check(109)
        self.assertTrue(order["reduce_only"])
        self.assertEqual(order["delta"], "-1")
        self.report(110, order["client"], "filled", 1, 1)
        self.assertEqual(self.book.position, 1)
        self.assertEqual(self.event("prepare", 111, plan=self.modify(
            intent="reduce", version=4, target="1.1", stop="96"))["reason"], "recheck_position")

    def test_scope_source_and_competing_masters(self):
        for src in ("mark", "last", "bid", "ask"):
            self.setUp()
            plan = self.modify(trigger=Trigger(source=src, direction="above", price="100"))
            self.event("prepare", 100, plan=plan)
            for label, other in (("product", "other"), ("venue", "elsewhere")):
                self.assertEqual(self.price(101, source=src, **{label: other})["reason"], "source_mismatch")
            self.assertEqual(self.price(102, source=src)["reason"], "triggered")
            twin = ConditionalBook(Scope(**{**self.scope.model_dump(), "account":"other"}))
            self.assertNotEqual(self.book.program, twin.accept(self.events[0])["program"])
            self.assertEqual(self.check(103, program=twin.program)["reason"], "precheck_failed")
            self.assertEqual(self.check(104)["effect"], "submit")
            self.assertEqual(self.event("prepare", 105, plan=self.modify(idea="another"))["reason"], "master_exists")

    def test_closed_bar_late_factor_mixed_source_and_real_deadline(self):
        plan = self.modify(trigger=Trigger(source="close", period=60, direction="above", price="100",
            factors=[dict(metric="volume_ratio", operator="gt", window=1, threshold=1),
                     dict(metric="taker_buy_ratio", operator="gt", window=1, threshold=.55),
                     dict(metric="oi_change_pct", operator="gt", window=1, threshold=0)]),
            invalidate_above="108")
        self.event("prepare", 100, plan=plan)
        def bar(t, v):
            return dict(t=t,close_at=t+60,c=101,v=v,available_at=t+61,source="binance",sources=["binance"],
                        taker_buy_volume=6,taker_sell_volume=4,flow_available_at=t+62,
                        derivatives=dict(source="binance",open_interest=v,t=t+55,available_at=t+63))
        a, b = bar(0, 5),bar(60, 10)
        def attempt(at, rows, price="101"):
            return self.event("market", at, observed=120, visible=at, price=price, bars=rows, source="close",
                              venue="binance", product="BTC")
        for invalid in ([a,b],[a,{**b, "flow_available_at":125}], [a,{**b, "sources":["other"]}],
                        [a,{**b,"derivatives":{**b["derivatives"],"source":"other"}}],
                        [a,{**b,"t":120}], [a,{**b,"v":None}], [a,b,b]):
            self.assertEqual(attempt(122 if invalid==[a,b] else 123, invalid)["reason"], "factors_unavailable")
        self.assertEqual(attempt(124, [a,b], price="110")["reason"], "factors_unavailable")
        self.assertEqual(attempt(131, [a,b])["triggered"], 123)
        self.assertEqual(self.check(143)["reason"], "execution_expired")

    def test_cancel_while_replacing_and_terminal_response_identity(self):
        key = self.active()
        self.assertEqual(self.event("prepare",103,plan=self.modify(version=2,limit="101"))["effect"], "cancel")
        self.assertEqual(self.event("cancel",104,program=self.book.program)["effect"], "none")
        self.report(105, key, "cancelled", 0, 0)
        self.assertEqual(self.book.state, "terminated")
        self.assertEqual(self.event("prepare",106,plan=self.modify(version=2,limit="101"))["reason"], "stale_version")
        self.assertEqual(self.report(107, key, "partial", 1, 1)["effect"], "reconcile")
        self.assertEqual(self.event("prepare",108,plan=self.modify(version=3))["effect"], "reconcile")

    def test_service_preserves_read_only_and_rejects_live(self):
        from investment.api import conditional_review
        self.active()
        review = conditional_review(1, Trace(scope=self.scope, events=self.events))
        self.assertEqual(review["results"][-1]["effect"], "submit")
        self.assertTrue(review["read_only"])
        self.assertEqual(review["position"], "0")

    def test_unchanged_proposal_does_not_reset_deadline_or_create_new_order(self):
        self.event("prepare",100,plan=self.plan)
        self.price(101)
        original = self.book.program
        renewed = self.modify(version=2, start=103)
        kept = self.event("prepare",103,plan=renewed)
        self.assertEqual((kept["reason"], kept["deadline"], kept["program"]),("kept",121,original))
        self.assertEqual(self.event("prepare",104,plan=self.modify(version=2,limit="101"))["reason"],"stale_version")
        self.assertEqual(self.check(105)["effect"], "submit")
        self.assertEqual(self.event("prepare",106,plan=renewed)["effect"],"none")
        self.assertEqual(self.check(107, authorized=False)["effect"], "cancel")
        self.assertNotEqual(self.check(108, authorized=False)["effect"], "cancel")

    def test_cancel_during_reversal_cannot_reopen(self):
        self.book = ConditionalBook(self.scope, position=D("-1"), stop=D("107"))
        self.event("prepare", 100, plan=self.modify(intent="reverse"))
        self.price(101)
        leg = self.check(102)
        self.assertEqual(self.event("cancel",103,program=self.book.program)["effect"],"cancel")
        self.report(104, leg["client"], "filled", 1, 0)
        self.assertEqual(self.check(105)["effect"], "none")
        self.assertEqual(self.book.position, 0)

    def test_expired_replacement_and_no_implicit_increase(self):
        key = self.active()
        new = self.modify(version=2, target="1", start=103, approved=103, until=109)
        self.event("prepare", 103, plan=new)
        self.report(105,key,"partial","1.25","1.25")
        self.assertEqual(self.report(106,key,"cancelled","1.25","1.25")["effect"], "wake_lead")
        self.assertEqual(self.book.position,D("1.25"))
        self.assertNotEqual(self.check(107)["effect"], "submit")
        self.setUp()
        key = self.active()
        self.event("prepare",103,plan=new)
        self.report(109,key,"cancelled",0,0)
        self.assertEqual(self.book.state,"terminated")
        self.assertNotEqual(self.check(110)["effect"], "submit")

    def test_ack_and_bogus_receipts_never_confirm_a_protection(self):
        key = self.active()
        self.assertEqual(self.report(103,key,"ack",0,0)["acknowledged"],103)
        self.assertEqual(self.report(104,key,"sent",0,0)["effect"],"reconcile")
        self.assertTrue(self.book.unknown)
        self.report(105,key,"partial",".2",".2")
        self.assertFalse(self.book.unknown)
        self.assertEqual(self.report(106,key,"cancelled",".1",".1")["effect"],"reconcile")
        self.assertEqual(self.report(107,"other","filled",1,1)["reason"],"not_active_primary")
        self.assertEqual(self.book.position,D(".2"))
        self.assertTrue(self.book.unknown)
        self.assertEqual(self.report(108,key,"cancelled",".35",".35")["position"],"0.35")
        self.assertFalse(self.book.unknown)

    def test_second_fill_cannot_undo_tightened_protection(self):
        key=self.active()
        self.report(103,key,"partial",".2",".2")
        self.event("protected",104,position=".2",stop="97")
        self.report(105,key,"filled",2,2)
        self.assertEqual(self.event("protected",106,position="2",stop="95")["effect"],"reconcile")
        self.assertEqual(self.book.protected,D(".2"))
        self.assertEqual(self.event("protected",107,position="2",stop="97")["reason"],"protection_confirmed")

    def test_closed_state_cannot_be_rearmed_by_withdrawn_versions(self):
        self.event("prepare",100,plan=self.plan)
        self.price(101)
        self.event("cancel",102,program=self.book.program)
        self.event("prepare",103,plan=self.modify(idea="another",start=103))
        self.event("cancel",104,program=self.book.program)
        self.assertEqual(self.event("prepare",105,plan=self.plan)["reason"],"stale_version")
        self.assertEqual(self.check(106)["effect"],"none")
