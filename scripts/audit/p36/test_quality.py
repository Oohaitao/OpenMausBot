import unittest
from dataclasses import replace
from decimal import Decimal
from pydantic import ValidationError

from guard import ROOT, guarded, load
from quality import check_grid, verify_binding, matches, COUNTERS, validate_counts


class QualityTest(unittest.TestCase):
    def test_grid_rejects_missing_repeated_unaligned_or_outside_keys(self):
        check_grid([0, 60000, 120000], 0, 180)
        for keys in ([0, 120000], [0, 0, 120000], [0, 60001, 120000], [0, 60000, 180000],
                     [-60000, 0, 60000], [0, 120000, 60000], [0, 60000, 120000, 180000]):
            with self.subTest(keys=keys), self.assertRaisesRegex(ValueError, "MINUTE_GRID"):
                check_grid(keys, 0, 180)

    def test_never_accept_nonzero_errors_or_mismatched_totals(self):
        record = dict.fromkeys(COUNTERS, 0)
        record.update(expected=43200, klines=43200, flow=43200, paired=43200)
        validate_counts(record)
        for key in COUNTERS:
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_counts({**record, key: record[key]+1})
        with self.assertRaises(ValueError):
            validate_counts({})

    def test_declared_float_tolerance_and_signs(self):
        self.assertTrue(matches(2.0, 1.0, 1.0, -1))
        self.assertFalse(matches(2.0, 1.0, -1.0, -1))
        self.assertTrue(matches(0., 0., 1e-8, 1))
        self.assertFalse(matches(0., 0., 1.00001e-8, 1))
        self.assertTrue(matches(1e9, 1e9, 2e9+1e-6, 1))
        self.assertFalse(matches(1e9, 1e9, 2e9+1e-5, 1))
        for val in (float("nan"), float("inf"), -1.):
            self.assertFalse(matches(val, 0., val, 1))

    def test_real_account_missing_wrong_or_drifted_fails_closed(self):
        from investment.replay_risk import account_policy
        from services.trading_risk_policy import RiskLimits
        with guarded(load(ROOT/"learning-scope.json")["policyVersion"]) as policy:
            for missing in policy.limits.model_dump():
                with self.subTest(key=missing), self.assertRaises(ValidationError):
                    RiskLimits.model_validate(policy.limits.model_dump(exclude={missing}))
            with self.assertRaisesRegex(ValueError, "REPLAY_ACCOUNT_RISK_UNAVAILABLE"):
                account_policy(-1, policy.pool)
            with self.assertRaisesRegex(ValueError, "ACCOUNT_RISK_CHANGED"):
                replace(policy, version="stale").check_current()
            with self.assertRaises(ValueError):
                verify_binding(policy, -1)
            from account_risk import verify_paused
            verify_binding(policy, verify_paused(policy))

    def test_margin_exact_boundary_from_current_settings(self):
        with guarded(load(ROOT/"learning-scope.json")["policyVersion"]) as policy:
            limits = policy.limits
            equity = Decimal(10000)
            # A unit conversion check, with the same source as the deployed preflight.
            price = Decimal(limits.max_leverage)
            one = min(equity, Decimal(str(limits.margin_per_entry)) * Decimal("1.01") * equity)
            total = min(equity, Decimal(str(limits.margin_total)) * Decimal("1.01") * equity)
            self.assertEqual(policy.max_target(equity, Decimal(0), price), one)
            self.assertEqual(policy.max_target(equity, total, price), total)
            for held, bound in [(Decimal(0), one), (total, total)]:
                with self.assertRaisesRegex(ValueError, "ACCOUNT_MARGIN_LIMIT"):
                    policy.check_entry(equity=equity, held=held, target=bound+Decimal("1e-10"),
                                       price=price, stop=price, take=price, fee=Decimal(0))

    def test_millisecond_receipts_are_not_rounded_into_a_close(self):
        from quality import receipt_issues
        for received in [59999, 59600, 59612]:
            self.assertEqual(["early"], receipt_issues(0, 61_000_000_000, received, 1))
        self.assertEqual([], receipt_issues(0, 61_000_000_000, 60000, 1))
        self.assertEqual([], receipt_issues(0, 61_000_000_000, 121000, 1))
        self.assertIn("openBar", receipt_issues(0, 61_000_000_000, 61000, 0))
        self.assertIn("invalidVersion", receipt_issues(0, 0, 61000, 1))

    def test_early_receipt_live_reader_and_immutable_inventory(self):
        from quality import A, B, BAR, FLOW, metadata, check_site, receipt_issues
        from guard import stamp
        from services.canonical_market.repository import MarketDataRepository
        t = stamp("2026-12-26T11:50:00Z")
        with guarded(load(ROOT/"learning-scope.json")["policyVersion"]):
            check_site()
            self.assertTrue(A <= t < B)
            repo = MarketDataRepository("binance")
            for table, early in [(BAR, 400), (FLOW, 388)]:
                [row] = metadata(table, t, t+60)
                self.assertEqual(row[0], t*1000)
                self.assertEqual(row[2], (t+60)*1000-early)
                self.assertEqual(receipt_issues(*row[:4]), ["early"])
                self.assertEqual(repo.present_minutes("BTC", t, t+60, flow=table==FLOW), {t})
            self.assertFalse(repo.read_1m("BTC", t, t+60))
            self.assertFalse(repo.recent_records(FLOW, "BTC", t, t+60))

    def test_query_allowlist(self):
        from quality import A, B, BAR, selection
        for args in [("unregistered", A, B), (BAR, A-60, B), (BAR, A, B+60),
                     (BAR, A, A), (BAR, A+1, B), (BAR, A, B-1), (BAR, A, float(B))]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                selection(*args)

    def test_frozen_rejection_is_not_accepted_as_a_success(self):
        from quality import CALENDAR, PRECISION, PLAN, verify_sources, validate_report
        from guard import digest
        report = load(ROOT/"quality-rejected.json")
        self.assertIs(report["accepted"], False)
        self.assertEqual(report["policyVersion"], PLAN["policyVersion"])
        self.assertEqual(report["calendar"], CALENDAR)
        self.assertEqual(report["precision"], PRECISION)
        self.assertEqual(digest((ROOT/"calendar.json").read_bytes()), CALENDAR)
        self.assertEqual(report["totals"]["closedPairs"], 43199)
        self.assertEqual(report["totals"]["early"], 2)
        self.assertEqual(len(report["days"]), 31)
        self.assertEqual(set(report["windowDigests"]), {w["start"] for w in PLAN["windows"]})
        for key, count in report["totals"].items():
            self.assertEqual(sum(day[key] for day in report["days"].values()), count)
        with self.assertRaisesRegex(ValueError, "QUALITY_REJECTED"):
            validate_report(report)
        verify_sources(report["sources"])
        for k in report["sources"]:
            changed = {**report["sources"], k: {**report["sources"][k], "digest": "0"*64}}
            with self.assertRaisesRegex(ValueError, "FROZEN_SOURCE_CHANGED"):
                verify_sources(changed)

    def test_binary64_query_matches_declared_absolute_and_relative_tolerance(self):
        from quality import query, residual_exceeded, check_site
        examples = [(0., 0., 1e-8, 1), (0., 0., 1.00001e-8, 1), (1e9, 1e9, 2e9+1e-6, 1),
                    (1e9, 1e9, 2e9+1e-5, 1), (1., 2., -1., -1), (1., 2., 1., -1)]
        with guarded(load(ROOT/"learning-scope.json")["policyVersion"]):
            check_site()
            for buy, sell, total, sign in examples:
                expr = residual_exceeded("buy", "sell", "total", "+" if sign > 0 else "-")
                [result] = query(f"WITH {buy} AS buy, {sell} AS sell, {total} AS total SELECT {expr}")
                self.assertEqual(bool(result[0]), not matches(buy, sell, total, sign))
