"""Boundary arithmetic plus read-only integration with the active policy and closed preheat."""
import unittest
from decimal import Decimal as D

from run import Bridge, Replay, binding, decode, local_policy, PRIVATE
from engine import Account, Fill, MAKER, TAKER, check_wake, sweep
from market import Feed, START, WARM, TRIAL, END, calculate, news_and_signals


def candle(o=10000, low=9999, high=10001, **other):
    return dict(open=D(o), high=D(high), low=D(low), close=D(o), **other)


def entry(**extra):
    return dict(dict(action="conditional_entry", side="long", order_type="limit",
                     margin_pct=5, leverage=10, stop_loss=9650, take_profit=10100,
                     limit_price=9900, ttl_minutes=60), **extra)


class Continuous(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.policy = local_policy()
        binding(cls.policy)

    def setUp(self):
        self.b = Account(self.policy)

    def test_read_only_bridge_and_budget(self):
        bridge = Bridge(self.policy, "A")
        try:
            self.assertIn("fingerprint", bridge.call("check"))
            self.assertIsInstance(bridge.call("recall", now=START, query="position sizing and liquidity"), list)
            with self.assertRaises(RuntimeError):
                bridge.call("publish", now=START)
            replay = Replay(bridge, PRIVATE, "A")
            replay.cost["calls"] = replay.cap
            self.assertEqual(replay.infer(["start"]), (None, set()))
            self.assertEqual(replay.report()["interrupted_at"], START)
            self.assertEqual(replay.report()["memory"]["writes"], 0)
        finally:
            bridge.close()

    def test_window_and_tools(self):
        self.assertEqual(((TRIAL-START)//60, (END-START)//60), (4320, 15840))
        feed = Feed()
        self.assertEqual(len(feed.rows), 10080)
        for interval in ("1m", "5m", "15m"):
            self.assertEqual(feed.bars(interval, 10), [])
        days = feed.bars("1d", 10)
        self.assertEqual((days[0]["t"], days[-1]["close_at"]), (WARM, START))
        self.assertTrue(all(r["ts"] <= START for rows in news_and_signals(START, 60, 2).values() for r in rows))
        self.assertEqual(feed.tool("orderbook_and_derivatives", {"limit": 10}, D(1))["rows"], [])
        self.assertEqual(calculate("(len(close), sum(high>=low))", days, {}), (7, 7))
        self.assertEqual(len(calculate("close[-3:]", days, {})), 3)
        self.assertEqual(calculate("len(abs(close-open)[high>=low])", days, {}), 7)
        with self.assertRaises(ValueError):
            calculate("close[high]", days, {})
        with self.assertRaises(ValueError):
            calculate("close", list(days)*40, {})
        for code in ("__import__('os')", "equity.__class__", "open('/etc/passwd')", "close*close.__class__",
                     "2**10000000", "[n for n in close]"):
            with self.assertRaises((ValueError, KeyError, TypeError)):
                calculate(code, days, {})

    def test_schema(self):
        for raw in ('{"a":1,"a":2}', '{"a":NaN}', '[]', 'null'):
            with self.assertRaises(ValueError):
                decode(raw)
        for n in (60, 240):
            self.assertEqual(check_wake({"next_check_minutes": n}, 1)[0], n)
        for n in (True, 15, 30, 59, 60.1, 241):
            with self.assertRaises(ValueError):
                check_wake({"next_check_minutes": n}, 1)

    def test_margin_tolerance_once_and_leverage_strict(self):
        b = self.b
        b.submit(entry(margin_pct=10.1), START, D(10000))
        with self.assertRaises(ValueError):
            b.submit(entry(margin_pct=10.101), START, D(10000))
        for t in range(3):
            b.submit(entry(margin_pct=9.7), START+60*t, D(10000))
            b.step(START+60*t, candle(low=9900))
        self.assertEqual(b.counts["filled"], 3)
        with self.assertRaisesRegex(ValueError, "MARGIN"):
            b.submit(entry(margin_pct=2), START+180, D(10000))
        with self.assertRaisesRegex(ValueError, "LEVERAGE"):
            b.submit(entry(leverage=10.01), START+180, D(10000))

    def test_invalid_order_never_replaces(self):
        b = self.b
        b.submit(entry(), START, D(10000))
        prior = b.pending
        for bad in (dict(invalidate_above=10000), dict(invalidate_below=10001), dict(limit_price=10000),
                    dict(leverage=11), dict(leverage=4), dict(leverage=5.5), dict(stop_loss=9650.01),
                    dict(stop_loss=None), dict(stop_loss=9999), dict(stop_loss=9500), dict(stop_loss=9800),
                    dict(take_profit=9950), dict(margin_pct=10.2), dict(margin_pct=-1)):
            with self.assertRaises(ValueError):
                b.submit(entry(**bad), START, D(10000))
            self.assertIs(prior, b.pending)
        self.assertEqual(b.counts["replaced"], 0)

    def test_invalidation_and_expiry(self):
        b = self.b
        b.submit(entry(invalidate_above=10100, invalidate_below=9950), START, D(10000))
        self.assertEqual(b.step(START, candle()), [])
        self.assertEqual(b.step(START+60, candle(high=10101)), ["invalidate_above"])
        b.submit(entry(invalidate_below=9950), START+120, D(10000))
        self.assertEqual(b.step(START+120, candle(low=9949)), ["invalidate_below"])
        b.submit(entry(ttl_minutes=1), START+180, D(10000))
        self.assertEqual(b.step(START+180, candle()), ["expired"])
        self.assertIsNone(b.pending)

    def test_gap_stop_limit_does_not_fill_on_retrace(self):
        b = self.b
        b.submit(entry(order_type="stop_limit", trigger_price=10100, limit_price=10110,
                       stop_loss=9850, take_profit=10400, invalidate_above=10500), START, D(10000))
        b.step(START, candle(10200, 10000, 10250))
        self.assertTrue(b.pending.triggered)
        self.assertIsNone(b.pos)
        b.step(START+60, candle(10100, 10090, 10110))
        self.assertIsNone(b.pending)
        self.assertEqual(b.pos.fees, b.pos.avg*b.pos.qty*TAKER)
        self.assertEqual(b.pos.lots[0]["source"], "fallback_4bps")

    def test_stop_first_book_impact_and_gap(self):
        b = self.b
        b.submit(entry(), START, D(10000))
        b.step(START, candle(low=9899))
        self.assertEqual(b.pos.avg, 9900)
        self.assertEqual(b.pos.fees, b.pos.avg*b.pos.qty*MAKER)
        b.step(START+60, candle(9600, 9500, 10200))
        self.assertIsNone(b.pos)
        self.assertEqual(b.counts["ambiguous_bars"], 1)
        self.assertLess(b.trades[0]["exit"]["price"], 9600)
        self.assertGreater(b.events[-2]["alternative_net"], b.trades[0]["net"])
        self.assertEqual(b.cash, 10000+b.trades[0]["net"])
        row = candle(ask=D("10001"), bid=D("9999"), ask_depth=D(10), bid_depth=D(10))
        self.assertGreater(sweep(row, 1, D(1)).price, row["ask"])
        self.assertLess(sweep(row, -1, D(1)).price, row["bid"])

    def test_entry_precedes_more_distant_invalidation(self):
        b = self.b
        b.submit(entry(invalidate_below=9800), START, D(10000))
        b.step(START, candle(10000, 9790, 10050))
        self.assertIsNotNone(b.pos)
        self.assertEqual(b.counts["invalidate_below"], 0)
        b.submit(dict(action="close"), START+60, D(10000))
        b.step(START+60, candle())
        b.step(START+120, candle(9500, 9400, 9600))
        self.assertEqual(b.trades[-1]["reason"], "stop_loss")
        self.assertIsNone(b.delayed)

    def test_short_funding_and_tp(self):
        b = self.b
        b.submit(entry(side="short", limit_price=10100, stop_loss=10350, take_profit=9900), START, D(10000))
        b.step(START, candle(high=10100))
        b.step(START+28800, candle(funding_rate=D(".001"), mark=D(10000)))
        self.assertLess(b.funding, 0)
        b.step(START+57600, candle())
        self.assertEqual(b.counts["funding_missing"], 1)
        b.step(START+86400, candle(9800, 9700, 9850, funding_rate=D(0), mark=D(9800)))
        self.assertEqual(b.trades[0]["exit"]["price"], 9900)
        self.assertEqual(b.trades[0]["minutes"], 1440)
        self.assertEqual(b.trades[0]["net"], b.cash-10000)

    def test_delay_tightening_and_replacement(self):
        b = self.b
        b.submit(entry(action="market_entry", stop_loss=9750, take_profit=10400), START, D(10000))
        b.step(START, candle())
        self.assertIsNone(b.pos)
        b.step(START+60, candle())
        p = b.pos
        self.assertEqual(p.avg, 10004)
        b.submit(dict(action="protect", stop_loss=9770), START+120, D(10100))
        for a in (dict(action="protect", stop_loss=9769), entry(side="short", limit_price=10300),
                  entry(limit_price=10000, stop_loss=9700)):
            with self.assertRaises(ValueError):
                b.submit(a, START+120, D(10100))
        for limit in (10000, 10010):
            b.submit(entry(limit_price=limit, stop_loss=9780, take_profit=None), START+120, D(10100))
        self.assertEqual(b.counts["replaced"], 1)
        self.assertEqual((p.stop, p.take), (9770, 10400))
        b.step(START+120, candle())
        self.assertEqual(len(p.lots), 2)
        self.assertTrue(10004 < p.avg < 10010)
        b.exit(START+180, D(".25"), Fill(D(10100), D(0), "orderbook"), "reduce")
        b.exit(START+240, p.qty, Fill(D(10200), D(0), "orderbook"), "close")
        self.assertAlmostEqual(sum(r["net"] for r in b.trades), b.cash-10000)


if __name__ == "__main__":
    unittest.main()
