import unittest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from services.canonical_market.ingestion import BinanceMarketIngestion
from services.canonical_market.repository import MarketDataRepository

from investment import facts
from scripts.audit_market_closes import classify, group_minutes, summarize, signal_evidence, verified_closes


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

    def test_factor_is_never_replaced_by_a_different_or_later_reconstruction(self):
        row = dict(factor_name="DEPTH_RATIO", value=3.25, timestamp=60, written_ms=120100, source="binance")
        self.assertTrue(facts.factor_matches(row, 60, 3.25))
        self.assertFalse(facts.factor_matches(row, 60, None))
        self.assertFalse(facts.factor_matches(row, 60, 3.26))
        self.assertFalse(facts.factor_matches({**row, "written_ms":119999}, 60, 3.25))

    def test_first_online_values_and_verified_inputs_remain_separate(self):
        stored = {60: 65, 120: 129, 180: 184, 240: -1}
        required = {"X", "Y"}
        present = {60: required, 120: required, 180: {"X"}, 240:required}
        matched = {60: required, 120: {"X"}, 180: {"X"}, 240:required}
        self.assertEqual(verified_closes(stored, present, matched, required), {60:65, 120:-1, 240:-1})
        self.assertEqual(stored[120], 129)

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

class MetricClockTests(unittest.TestCase):
    def setUp(self):
        self.observed = datetime(2026, 1, 1, 0, 0, 0, 1, tzinfo=timezone.utc)
        self.start_ms = int(self.observed.timestamp()) * 1000
        self.repo = MarketDataRepository.__new__(MarketDataRepository)
        self.repo.client = MagicMock()

    def test_checks_milliseconds_against_database_and_rounds_up(self):
        self.repo.client.query.side_effect = [
            MagicMock(result_rows=[(self.start_ms,)]), MagicMock(result_rows=[(self.start_ms + 1,)])]
        with patch('services.canonical_market.repository.time.sleep') as wait:
            self.assertEqual(self.repo.await_metric_clock(self.observed), 2)
            wait.assert_called_once()
            self.assertGreater(wait.call_args.args[0], 0)
        self.assertEqual(self.repo.client.query.call_count, 2)
        self.repo.client.insert.assert_not_called()

    def test_invalid_late_and_stalled_clocks_fail_before_any_insert(self):
        for row in ([], [(True,)], [('1',)], [(0,)], [(1, 2)], [(1,), (2,)], [(None,)]):
            self.repo.client.query.return_value.result_rows = row
            with self.assertRaises(ValueError):
                self.repo.await_metric_clock(self.observed)
        self.repo.client.query.return_value.result_rows = [(self.start_ms,)]
        with patch('services.canonical_market.repository.time.sleep') as wait, self.assertRaises(TimeoutError):
            self.repo.await_metric_clock(self.observed)
        self.assertLessEqual(wait.call_count, 2)
        self.repo.client.query.return_value.result_rows = [(self.start_ms + 1,)]
        with patch('services.canonical_market.repository.time.monotonic', side_effect=[0, 0, .5]), self.assertRaises(TimeoutError):
            self.repo.await_metric_clock(self.observed)
        self.repo.client.insert.assert_not_called()

    def test_binance_uses_the_verified_observation_unchanged_and_never_retries_a_write(self):
        repository = MagicMock()
        collector = BinanceMarketIngestion(client=MagicMock(), repository=repository)
        for error in (TimeoutError(), ValueError(), OSError()):
            repository.await_metric_clock.side_effect = error
            with self.assertRaises(type(error)):
                collector.collect_metrics('X')
            repository.write_records.assert_not_called()
        repository.await_metric_clock.side_effect = None
        repository.write_records.side_effect = OSError()
        with self.assertRaises(OSError):
            collector.collect_metrics('X')
        repository.write_records.assert_called_once()
        table, records = repository.write_records.call_args.args
        self.assertEqual(table, 'market_asset_metrics')
        self.assertIs(records[0]['ts'], repository.await_metric_clock.call_args.args[0])
        self.assertNotIn('ingested_at', records[0])
