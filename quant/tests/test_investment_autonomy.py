import unittest
from unittest.mock import patch

from investment import facts
from investment.api import FieldQuery, Probe, Study
from investment.research import study
from investment.program import query_fields, run_program


PRODUCT = dict(id="btc", market="CRYPTO", venue="binance", series="BTC")
SCOPE = dict(pool="p", products=["btc"], interval=900, lookback=4, include=["bars"])


def close(t, c, delay=1):
    return dict(t=t, c=c, close_at=t+900, available_at=t+900+delay, source="binance")


class InvestmentAutonomy(unittest.TestCase):
    def test_program_preserves_integral_float_types_without_duplicating_the_result(self):
        source = dict(as_of=901, scope=SCOPE, instruments=[dict(product=PRODUCT, data=dict(bars=[close(0, 10)]))])
        data = {"😀": 2, "中": [True, 1e-7, 2., -0., None], "\ue000": "a\n", "10": 1e-5, "2": 1}
        with patch("investment.program._compute", return_value=data) as compute:
            report = run_program(source, "result = {}", "precision")
            self.assertEqual(report["result_float_tokens"], {"3": "2.0", "4": "-0.0"})
            from scripts.l4_programs import result_matches
            merged = {**report, "result": {**data, "中": [True, 1e-7, 2, 0, None]}}
            self.assertTrue(result_matches(merged))
            for tokens in [[], {}, None, {"3": "2.00", "4": "-0.0"}, {"3": "2.0", "4": "0.0"},
                           {"3": "2.0", "4": "-0.0", "6": "3.0"}]:
                self.assertFalse(result_matches({**merged, "result_float_tokens": tokens}))
            compute.return_value = {"ok": 1, "score": 1e-7}
            normal = run_program(source, "result = {}", "precision")
            self.assertNotIn("result_float_tokens", normal)
            self.assertTrue(result_matches(normal))

    def test_independent_program_projection_matches_the_producer_without_running_a_script(self):
        from investment.program import market_dataset, skill_dataset
        from scripts.l4_programs import dataset
        from services.research_artifacts import encoded
        item = dict(product=PRODUCT, units={"time": "s", "price": "USD", "volume": "lot"},
                    data={"bars": [{**close(0, 2), "flow_available_at": 902, "taker_buy_volume": 5}, close(900, 4)]})
        obs = dict(as_of=901, scope=SCOPE, instruments=[item])
        inputs = dict(inputMode="single", intervalMode="fixed", minimumBars=1, requiredFields=["bars.c"])
        for cutoff in [901, 902, 1801]:
            snapshot = {**obs, "as_of": cutoff}
            expected = market_dataset(snapshot)
            self.assertEqual(encoded(dataset(snapshot, {})), encoded(expected))
            skill_dataset(expected, inputs, "btc")
            self.assertEqual(encoded(dataset(snapshot, {"inputs": inputs, "product": "btc"})), encoded(expected))
        for change in [dict(minimumBars=2), dict(requiredFields=["bars.taker_buy_volume"]),
                       dict(inputMode="basket"), dict(requiredFields=["bars.secret"])]:
            with self.assertRaises(ValueError):
                dataset(obs, {"inputs": {**inputs, **change}})

    def test_six_conditions_share_a_read_and_gap_reopens_only_on_new_input(self):
        product = {"btc": PRODUCT}
        for name, value in [("time", 3605), ("products", product), ("eligible_products", product),
                            ("_group", {}), ("read_engine", None)]:
            mock = self.enterContext(patch.object(facts, name))
            if value is not None:
                mock.return_value = value
        revision = self.enterContext(patch.object(facts, "_market_revision", return_value="1"))
        read = self.enterContext(patch.object(facts, "market_data", return_value={"bars": [close(2700, 10)]}))
        probes = [Probe(context=SCOPE, after=1800, threshold=dict(product="btc", direction="above", price=p))
                  for p in (5, 8, 9, 10, 11, 12)]
        results = facts.changed_batch(1, probes)
        read.assert_called_once()
        self.assertEqual([r["changed"] for r in results], [True]*4+[False]*2)
        self.assertEqual(results[-1]["through"], 1800)
        self.assertIn("btc:INCOMPLETE_WINDOW", results[-1]["gaps"])
        waiting = probes[-2:]
        for p in waiting:
            p.revision = "1"
        self.assertTrue(all(r["unchanged"] for r in facts.changed_batch(1, waiting)))
        read.assert_called_once()
        revision.return_value = "2"
        read.return_value = {"bars": [close(1800, 11, 901), close(2700, 10)]}
        first, second = facts.changed_batch(1, waiting)
        self.assertEqual((first["hit"]["close_at"], first["hit"]["available_at"]), (2700, 3601))
        self.assertEqual(first["hit"]["inputs"][0]["source"], "binance")
        self.assertEqual((second["changed"], second["through"], second["gaps"]), (False, 3600, []))
        self.assertEqual(read.call_count, 2)

    def test_only_exploratory_results_accept_nonempty_lists(self):
        source = dict(as_of=901, scope=SCOPE, instruments=[dict(product=PRODUCT, data=dict(bars=[close(0, 10)]))])
        rows = [[900, 10], ["成交量", None]]
        with patch("investment.program._compute", return_value=rows) as compute:
            result = run_program(source, "result = []", "按时间列出变化")
            self.assertEqual((result["status"], result["result_shape"], result["result"]["rows"]),
                             ("COMPLETED", "list", rows))
            self.assertEqual(run_program(source, "result = []", "复用", expected={})["error"],
                             "RESULT_MUST_BE_NONEMPTY_OBJECT")
            compute.return_value = []
            self.assertEqual(run_program(source, "result = []", "空样本")["error"], "RESULT_MUST_BE_NONEMPTY_OBJECT")

    def test_research_capacity_uses_real_entry_lag_and_distinguishes_costs(self):
        product = dict(PRODUCT, kind="PERPETUAL", currency="USDT")
        def run(n, method):
            rows = [close(i*900, 10+i) for i in range(n)]
            snapshot = dict(id="s", as_of=n*900+1, scope=dict(SCOPE, lookback=n), instruments=[
                dict(product=product, requested=n, gaps=0, data=dict(bars=rows))])
            params = Study(snapshot=snapshot, product="btc", question="compare", method=method, horizon=4)
            return study(snapshot, params)

        result = run(120, "momentum")
        self.assertEqual(result["capacity"]["minimum_bars_for_ten_each"], 301)
        self.assertEqual(result["capacity"]["holdout_max"], 3)
        self.assertEqual(result["holdout"]["n"], 3)
        self.assertIn("SHORT_HOLDOUT", result["unknowns"])
        self.assertEqual(run(120, "drift")["holdout"]["n"], 8)
        extended = run(301, "momentum")
        self.assertEqual(extended["holdout"]["n"], 10)
        self.assertIn("FEE_OR_SLIPPAGE_UNKNOWN", extended["unknowns"])
        self.assertFalse(extended["independent_validation"])

    def test_fields_from_the_frozen_public_snapshot_only(self):
        data = dict(bars=[close(0, 10), close(900, 11), close(1800, 20, 400)])
        snapshot = dict(id="s", as_of=3000, scope=SCOPE, portfolio={"private": 42},
                        instruments=[dict(product=PRODUCT, data=data, units=dict(price="USDT"))])

        def query(**kw):
            args = dict(snapshot=snapshot, product="btc", group="bars", fields=["c"])
            return query_fields(snapshot, FieldQuery(**dict(args, **kw)))

        page = query(fields=["closedUTC", "c", "v"], limit=1)
        self.assertEqual((page["count"], page["next_offset"], page["missing"]["v"]), (2, 1, 1))
        self.assertEqual(page["rows"][0]["closedUTC"], "1970-01-01T00:30:00.000Z")
        self.assertEqual(page["rows"][0]["source"], "binance")
        self.assertNotIn("private", str(page))
        self.assertAlmostEqual(query(aggregate="change_pct")["values"]["c"], 10)
        self.assertEqual(query(provider="other")["status"], "NO_VISIBLE_ROWS")
        data["bars"][0]["available_at"] = 2400
        delta = query(availableAfter=1801)
        self.assertEqual([b["c"] for b in delta["rows"]], [10])
        self.assertEqual(delta["coverage"], "FROZEN_WINDOW_ONLY")
        self.assertEqual(query(availableAfter=2400)["status"], "NO_VISIBLE_ROWS")
        with self.assertRaisesRegex(ValueError, "CUTOFF_AFTER_SNAPSHOT"):
            query(availableAfter=3001)
        self.assertEqual(query(aggregate="percentile_rank", limit=1)["status"], "INCOMPLETE")
        with self.assertRaisesRegex(ValueError, "UNKNOWN_DATASET_FIELD"):
            query(fields=["private"])
        data["derivatives"] = [dict(t=i*900, available_at=i*900+1, open_interest=4, source=s)
                               for i, s in enumerate(("binance", "hyperliquid"))]
        snapshot["scope"] = dict(SCOPE, include=["bars", "derivatives"])
        with self.assertRaisesRegex(ValueError, "DIFFERENT_DERIVATIVE_VENUES"):
            query(group="derivatives", fields=["open_interest"], aggregate="change_pct")
