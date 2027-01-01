"""Projection and rejection cases over the actual first development window."""
from dataclasses import replace
import unittest

from admission import KEY_ONLY
from guard import guarded, stamp
from quality import PLAN, BAR, FLOW
from replay import (Alarm, Clock, Tape, DEV, Minute, Window, market, load_window, key_scan, tool,
                    replay_guard, validate_pair)


class ReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        gate = replay_guard(learning=True)
        gate.__enter__()
        cls.addClassCleanup(gate.__exit__, None, None, None)
        cls.tape = load_window(DEV[0])
        cls.t = DEV[0]

    def test_all_keys_but_no_prices_or_holdout_requests(self):
        summary = key_scan()
        self.assertEqual((summary["minutes"], summary["inventoryOnly"]), (43200, 1))
        for s in [KEY_ONLY, self.t+60, stamp(PLAN["holdout"][0]), stamp(PLAN["holdout"][-1]), 0, True]:
            with self.subTest(s=s), self.assertRaisesRegex(ValueError, "UNREGISTERED"):
                load_window(s)

    def test_single_minute_bounds_and_no_partial_buckets(self):
        clk = Clock(self.tape)
        self.assertEqual(clk.now, self.t)
        with self.assertRaisesRegex(ValueError, "NOT_VISIBLE"):
            clk.view().read(BAR, self.t, self.t+60)
        clk.advance(self.t+60)
        view = clk.view()
        row = view.read(BAR, self.t, self.t+60)[0]
        self.assertEqual(row["close"], str(self.tape.rows[0].close))
        self.assertEqual(view.read(FLOW, self.t, self.t+60)[0]["delta"], str(self.tape.rows[0].delta))
        self.assertEqual(len(view.read(BAR, self.t, self.t+60, 5)), 0)
        clk.advance(self.t+59*60)
        self.assertEqual(len(clk.view().read(FLOW, self.t, clk.now, 15)), 3)
        self.assertFalse(clk.view().read(BAR, self.t, clk.now, 60))
        clk.advance(self.t+3600)
        self.assertEqual(len(clk.view().read(BAR, self.t, clk.now, 60)), 1)
        self.assertEqual(len(view.minutes), 1)
        with self.assertRaisesRegex(ValueError, "NOT_VISIBLE"):
            view.read(FLOW, self.t, clk.now)
        clk.advance(self.t+14400)
        self.assertEqual(len(clk.view().read(BAR, self.t, clk.now, 240)), 1)
        for at in (clk.now-60, clk.now+60, clk.now+.1):
            with self.assertRaises(ValueError):
                clk.advance(at)

    def test_all_unregistered_tool_inputs_fail_closed(self):
        clk = Clock(self.tape)
        clk.advance(self.t+3600)
        view = clk.view()
        request = dict(source=BAR, start=self.t, end=clk.now, minutes=1)
        self.assertEqual(len(tool(view, request)["data"]), 60)
        for update in ({"start":self.t-60}, {"end":clk.now+60}, {"start":self.t+1}, {"end":self.t},
                       {"minutes":True}, {"minutes":0}, {"minutes":7}, {"minutes":1.0}, {"account":1},
                       {"at":clk.now+1}, {"sql":"SELECT 1"}, {"source":None}, {"source":"derived "},
                       {"symbol":"ETH"}, {"venue":"other"}, {"source": []}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                tool(view, {**request, **update})
        for source in ("market_orderbook_1m", "market_asset_metrics", "trades", "news", "funding",
                       "mark", "portfolio", "orders", "recall", "cache", "web", "memory", "review", "answers"):
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, "FORBIDDEN"):
                tool(view, {**request, "source": source})

    def test_both_sources_closed_and_timely_reveal_of_late_backfill(self):
        first = self.tape.rows[0]
        self.assertTrue(first.late)
        self.assertEqual(first.t, self.t)
        self.assertNotIn("received", str(market(Window(self.t, (first.visible(),)))))
        for row in (replace(first, closed=0), replace(first, flow_at=self.t*1000+59999),
                    replace(first, bar_at=self.t*1000+59999), replace(first, bar_version=0),
                    replace(first, t=KEY_ONLY), replace(first, flow_version=0)):
            with self.assertRaises(ValueError):
                validate_pair(row, self.t)

    def test_truncation_hole_repeated_or_reordered_minute(self):
        rows = self.tape.rows
        for broken in (rows[:3]+rows[4:], rows[:3]+rows[2:], rows[1:], rows[::-1], rows+rows[-1:]):
            with self.assertRaisesRegex(ValueError, "GAP|DUPLICATE|OUT_OF_ORDER|WINDOW"):
                Tape(self.t, broken)
        clock = Clock(Tape(self.t, rows[:120]))
        clock.advance(self.t+7200)
        with self.assertRaisesRegex(ValueError, "GAP"):
            clock.advance(self.t+7260)
        self.assertEqual(clock.now, self.t+7200)

    def test_restored_event_is_once_only_and_identical(self):
        clock = Clock(self.tape)
        self.assertEqual(clock.next_event()["kind"], "initial")
        pending = clock.pending
        self.assertEqual(clock.next_event(), pending)
        with self.assertRaises(ValueError):
            clock.advance(clock.now+60)
        alarm = Alarm(clock.now+600, "close", "gte", str(clock.view().minutes[-1].close))
        self.assertTrue(clock.answer(pending["id"], "branch-receipt", alarm))
        self.assertFalse(clock.answer(pending["id"], "branch-receipt", alarm))
        with self.assertRaises(ValueError):
            clock.answer(pending["id"], "other", alarm)
        record = clock.checkpoint()
        restored = Clock.restore(self.tape, record)
        self.assertEqual(restored.next_event(), clock.next_event())
        self.assertGreater(clock.now, pending["at"])
        self.assertLessEqual(clock.now, alarm.due)
        self.assertEqual(Clock.restore(self.tape, clock.checkpoint()).pending, clock.pending)
        with self.assertRaises(ValueError):
            Clock.restore(self.tape, {**record, "at": self.t+1})
        with self.assertRaises(ValueError):
            Clock.restore(self.tape, {**record, "prefix": "0"*64})

    def test_bad_alarms_and_reveals_rejected(self):
        c = Clock(self.tape)
        event = c.next_event()
        for a in (Alarm(c.now), Alarm(c.now+1), Alarm(self.t+14460),
                  Alarm(c.now+60, "openInterest", "gte", "1"),
                  Alarm(c.now+60, "close","gte","nan"), Alarm(c.now+60, "delta", "lte", None),
                  Alarm(c.now+60, "close", "gt", "1")):
            with self.assertRaises(ValueError):
                c.answer(event["id"], "invalid", a)
            self.assertEqual(c.pending, event)
        with self.assertRaises(ValueError):
            c.answer("unknown", "answer", Alarm(c.now+60))

    def test_a_direct_step_cannot_skip_an_unconsumed_trigger(self):
        c = Clock(self.tape)
        event = c.next_event()
        c.answer(event["id"], "on-close", Alarm(c.end, "close", "gte", "0"))
        c.advance(c.end)
        self.assertEqual(c.now, self.t+3660)
        with self.assertRaisesRegex(ValueError, "UNCONSUMED"):
            c.advance(c.end)
        self.assertEqual(c.next_event()["kind"], "trigger")

    def test_trigger_only_on_closed_minutes_before_the_truncated_end(self):
        prefix = Tape(self.t, self.tape.rows[:61])
        c = Clock(prefix)
        event = c.next_event()
        c.answer(event["id"], "expiry", Alarm(c.end))
        with self.assertRaisesRegex(ValueError, "GAP"):
            c.next_event()
        self.assertEqual(c.now, self.t+3660)
        self.assertEqual(len(c.view().minutes), 61)
        with self.assertRaisesRegex(ValueError, "GAP"):
            c.next_event()

    def test_checkpoint_cannot_replay_against_another_input_or_a_tampered_prefix(self):
        c = Clock(self.tape)
        c.next_event()
        changed = (replace(self.tape.rows[0], proof="0"*64),) + self.tape.rows[1:]
        with self.assertRaisesRegex(ValueError, "DRIFT"):
            Clock.restore(Tape(self.t, changed), c.checkpoint())
        exposed = c.view()
        self.assertTrue(all(type(m) is not Minute and not hasattr(m, "proof") for m in exposed.minutes))
        with self.assertRaises(ValueError):
            Window(self.t, (self.tape.rows[0],))
