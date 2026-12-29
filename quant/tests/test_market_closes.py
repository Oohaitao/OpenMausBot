import unittest

from investment import facts
from scripts.audit_market_closes import classify, group_minutes, summarize, signal_evidence


class CloseAuditTests(unittest.TestCase):
    def test_latest_book_requires_a_sample_inside_its_minute_before_database_receipt(self):
        self.assertIsNone(facts.book_issue(60000, 60000, 60000, 1))
        self.assertIsNone(facts.book_issue(60000, 119999, 120007, 1))
        for observed, received in ((59999, 61000), (120000, 120000), (62345, 62333), (63000, 62126)):
            self.assertEqual(facts.book_issue(60000, observed, received, 1), "BOOK_CLOCK_UNVERIFIED")
        self.assertEqual(facts.book_issue(60123, 60500, 61000, 1), "BOOK_CLOCK_UNVERIFIED")
        self.assertEqual(facts.book_issue(60000, 61000, 62000, 0), "BOOK_NO_SAMPLES")

    def test_metrics_keep_other_buckets_and_use_the_actual_receive_cutoff(self):
        rows = [dict(t=61, observed_ms=61110, received_ms=61109, available_at=62),
                dict(t=123, observed_ms=123110, received_ms=123110, available_at=124),
                dict(t=179, observed_ms=179999, received_ms=180001, available_at=181)]
        issues = {}
        actual = facts.verified_observations("derivatives", rows, 181, issues)
        self.assertEqual(actual, [{"t": 123, "available_at": 124}, {"t": 179, "available_at": 181}])
        self.assertEqual(issues, {"derivatives": "METRICS_CLOCK_UNVERIFIED"})

    def test_availability_is_bounded_by_both_the_requested_cutoff_and_the_read_time(self):
        self.assertEqual(classify(120, 123, 123, 125), "on_time")
        self.assertEqual(classify(120, 124, 123, 125), "late")
        self.assertEqual(classify(120, 119, 123, 125), "invalid")
        self.assertEqual(classify(120, 126, 123, 125), "invalid")
        self.assertEqual(classify(120, None, 130, 125), "pending")
        self.assertEqual(classify(120, None, 123, 125), "missing")

    def test_missing_minutes_break_the_window_and_duplicates_cannot_replace_them(self):
        minutes = [(60, 124), (120, 183), (180, 241)]
        self.assertEqual(group_minutes(minutes, 180), {360: None, 180: None})
        self.assertEqual(group_minutes([(0, 63), *minutes], 180)[180], 183)
        self.assertEqual(group_minutes([(0, 63), (0, 64), *minutes], 180)[180], -1)
        self.assertEqual(group_minutes([(0, 63), (60, 119), (120, 181)], 180)[180], -1)
        self.assertEqual(group_minutes(minutes, 180, final_only=True)[180], 183)
        self.assertIsNone(group_minutes(minutes, 180, final_only=True)[360])

    def test_late_and_missing_ranges_remain_distinct(self):
        report = summarize({60: 65, 120: 129, 180: 196, 300: 301}, 60, 300, 60, 5, 310)
        self.assertEqual(report["counts"], {"on_time": 2, "late": 2, "missing": 1})
        self.assertEqual(report["exceptions"], [["late", 120, 180], ["missing", 240, 240]])
        self.assertEqual(report["max_delay"], 16)

    def test_silent_signals_do_not_fill_gaps_or_claim_evidence_for_another_interval(self):
        trigger = dict(time_window="3m", source="binance", observed_at=900, recorded_at=904)
        check = lambda row: signal_evidence(900, row, "binance", "3m", 905, 915)
        self.assertEqual(check(trigger), "on_time")
        self.assertEqual(check({**trigger, "time_window": "15m"}), "other_interval")
        self.assertEqual(check({**trigger, "recorded_at": 899}), "invalid")
        self.assertEqual(check({**trigger, "recorded_at": 912}), "late")
        self.assertEqual(check({**trigger, "source": "hyperliquid"}), "other_source")
        self.assertEqual(check({**trigger, "observed_at": 720}), "invalid")
        self.assertEqual(check({"source": "binance", "signals_triggered": []}), "pool")
