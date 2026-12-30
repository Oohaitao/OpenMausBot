import unittest
import os
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from services.canonical_market.ingestion import BinanceMarketIngestion
from services.canonical_market.repository import MarketDataRepository, metric_clock_ok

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
        rows = [dict(t=61, observed_ms=61110, received_ms=61108, available_at=62),
                dict(t=62, observed_ms=62001, received_ms=2001, available_at=3),
                dict(t=63, observed_ms=63001, received_ms=3000, available_at=3),
                dict(t=64, observed_ms=64001, received_ms=124002, available_at=125),
                dict(t=123, observed_ms=123110, received_ms=123110, available_at=124),
                dict(t=179, observed_ms=179999, received_ms=180001, available_at=181)]
        issues = {}
        actual = facts.verified_observations("derivatives", rows, 181, issues)
        self.assertEqual(actual, [{"t": 61, "available_at": 62}, {"t": 62, "available_at": 63},
                                  {"t": 123, "available_at": 124}, {"t": 179, "available_at": 181}])
        self.assertEqual(issues, {"derivatives": "METRICS_CLOCK_UNVERIFIED"})

    def test_metric_skew_does_not_move_the_visibility_cutoff(self):
        for observed, received in [(119999, 120001), (120001, 119999)]:
            issues = {}
            self.assertFalse(facts.verified_observations("derivatives", [
                dict(observed_ms=observed, received_ms=received, available_at=120)], 120, issues))
            self.assertEqual(issues, {"derivatives": "NO_VERSION_VISIBLE_AT_CUTOFF"})

    def test_context_checks_current_and_prior_metric_clocks_at_the_read_cutoff(self):
        from services.market_context import build_factual_market
        repo = MagicMock()
        cutoff = datetime(2026, 1, 1, tzinfo=timezone.utc)
        end = int(cutoff.timestamp())
        for delta, accepted in [(-60, True), (-60.001, False), (.999, True), (1.001, False)]:
            asset = dict(ts=end-1, ingested_at=end-1+delta, funding_rate=.002)
            repo.oi_boundary_records.return_value = [
                dict(ts=end-86401, ingested_at=end-86401+delta, funding_rate=.001)]
            result = build_factual_market(repo, "X", cutoff, {"timeframes": {}}, asset, {}, [])
            self.assertEqual(result["market"]["funding"], .002 if accepted else None)
            self.assertEqual(result["market"]["funding_change_24h"], .001 if accepted else None)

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

    def test_factor_diagnostics_distinguish_missing_evidence_and_unmatched_values(self):
        from scripts.audit_market_closes import factor_gaps
        reasons = {(120, "OI_CHANGE_PCT"): ["begin_clock"], (180, "FUNDING_RATE"): ["value_mismatch"]}
        names = {120: {"OI_CHANGE_PCT"}, 180: {"OI_CHANGE_PCT", "FUNDING_RATE"}}
        matched = {180: {"OI_CHANGE_PCT"}}
        self.assertEqual(factor_gaps(names, matched, reasons, {"OI_CHANGE_PCT", "FUNDING_RATE"}),
                         {120: {"FUNDING_RATE": ["missing"], "OI_CHANGE_PCT": ["begin_clock"]},
                          180: {"FUNDING_RATE": ["value_mismatch"]}})

    def test_asset_diagnostics_prefer_the_nearest_observation_and_keep_both_boundaries(self):
        from services.factor_market_evidence import HistoricalMarketEvidenceService
        repository = MagicMock()
        records = [dict(ts=t, ingested_at=seen, source="binance", open_interest=1, funding_rate=.001)
                   for t, seen in [(50, 51), (59, 119.001), (119, 120.001), (179, 179.2)]]
        repository.oi_boundary_records.return_value = records
        reasons = {}
        service = HistoricalMarketEvidenceService(repository, rejected=reasons)
        bars = [dict(timestamp=t, source="binance", observed_by_ms=(t+60)*1000) for t in [60, 120]]
        self.assertEqual(service.series("OI_CHANGE_PCT", "X", "1m", bars)[0], [(180, 0.)])
        self.assertEqual(service.series("FUNDING_RATE", "X", "1m", bars)[0], [(180, .1)])
        self.assertEqual(reasons, {(120, "OI_CHANGE_PCT"): ["begin_clock", "end_late"],
                                   (120, "FUNDING_RATE"): ["end_late"]})
        repository.oi_boundary_records.assert_called_once()

    def test_factor_verification_reports_source_failures_and_disagreements_without_accepting_them(self):
        repo = MagicMock()
        repo.oi_boundary_records.return_value = [dict(ts=119, ingested_at=120, source="binance", funding_rate=.001)]
        rows = [dict(id=i, timestamp=60, factor_name=name, value=1., written_ms=120100, source="binance")
                for i, name in enumerate(["FUNDING_RATE", "OI_CHANGE_PCT", "DEPTH_RATIO"])]
        repo.orderbook_depth_records.side_effect = TimeoutError()
        reasons, issues = {}, {}
        with patch.object(facts, "MarketDataRepository", return_value=repo):
            self.assertEqual(facts.verified_factors(rows, "X", "1m", issues, rejected=reasons), [])
        self.assertEqual(issues, {"factors": "FACTOR_INPUT_UNVERIFIED"})
        self.assertEqual(reasons, {(120, "FUNDING_RATE"): ["value_mismatch"],
                                   (120, "OI_CHANGE_PCT"): ["begin_missing", "end_missing"],
                                   (120, "DEPTH_RATIO"): ["read_failed"]})

    def test_asset_boundary_diagnostics_leave_the_production_projection_unchanged(self):
        from services.factor_market_evidence import HistoricalMarketEvidenceService
        bars = [dict(timestamp="60", source="binance", observed_by_ms=121000)]
        for begin, finish, expected in [
            ({"open_interest": 0}, {}, ["begin_value"]),
            ({}, {"open_interest": -1}, ["end_value"]),
            ({"source": "hyperliquid"}, {"source": ""}, ["begin_source", "end_source"]),
            ({}, {"ingested_at": 121.001}, ["end_late"]),
            ({}, {"open_interest": 0}, []),
        ]:
            repository = MagicMock()
            repository.oi_boundary_records.return_value = [
                {**dict(ts=t, ingested_at=t, open_interest=1., source="binance"), **overrides}
                for t, overrides in [(59, begin), (119, finish)]]
            reasons = {}
            check = HistoricalMarketEvidenceService(repository, rejected=reasons)
            plain = HistoricalMarketEvidenceService(repository)
            verified = check.series("OI_CHANGE_PCT", "X", "1m", bars)
            self.assertEqual(verified, plain.series("OI_CHANGE_PCT", "X", "1m", bars))
            self.assertEqual(verified[0], [] if expected else [(120, -100.)])
            self.assertEqual(reasons.get((120, "OI_CHANGE_PCT"), []), expected)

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

    def test_derivative_metric_tolerance_is_symmetric_and_inclusive(self):
        for delta in (-60001, -60000, -2, 0, 60000, 60001):
            with self.subTest(delta=delta):
                received = self.start_ms + delta
                self.assertEqual(metric_clock_ok(dict(ts=self.start_ms, ingested_at=received)), abs(delta) <= 60000)
                self.repo.client.query.return_value.result_rows = [(received,)]
                sample = self.observed.replace(microsecond=0)
                if abs(delta) <= 60000:
                    self.assertEqual(self.repo.await_metric_clock(sample, derivative=True), 1)
                else:
                    with self.assertRaises(TimeoutError):
                        self.repo.await_metric_clock(sample, derivative=True)
        self.assertFalse(metric_clock_ok(dict(ts=self.observed)))
        self.assertFalse(metric_clock_ok(dict(ingested_at=self.observed)))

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
        self.assertEqual(repository.await_metric_clock.call_args.kwargs, {"derivative": True})
        self.assertNotIn('ingested_at', records[0])


class ClosedMinuteTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("CLICKHOUSE_HOST"), "requires retained ClickHouse minutes")
    def test_subsecond_early_receipt_is_not_a_closed_minute_or_a_gap_to_overwrite(self):
        from database.clickhouse_connection import get_clickhouse_client
        from scripts.audit_market_closes import series
        client = get_clickhouse_client()
        # A retained early receipt, selected by its observed time rather than the current watchlist.
        minute = int(datetime(2026, 12, 26, 11, 50, tzinfo=timezone.utc).timestamp())
        records = client.query("""SELECT source, symbol FROM market_klines_1m FINAL
            WHERE ts=fromUnixTimestamp({t:Int64}) AND is_closed=1 AND ts+INTERVAL 1 MINUTE>ingested_at
        """, parameters={"t": minute}, settings={"readonly": 1}).result_rows
        if not records:
            self.skipTest("the historical anomaly is no longer retained")
        for source, symbol in records:
            repo = MarketDataRepository(source)
            end = minute + 60
            self.assertEqual(repo.present_minutes(symbol, minute, end), {minute})
            self.assertEqual(repo.missing_ranges(symbol, minute, end), [])
            self.assertFalse(repo.read_1m(symbol, minute, end))
            self.assertFalse(repo.recent_records("market_flow_1m", symbol, minute, end))
            from services.canonical_market.binance_archive import repair_day
            from datetime import date
            # The outgoing worker can import archive repair after loading the previous repository.
            # Its read_1m signature differs. Inventory must not depend on a filtered reader.
            with patch.object(repo, "read_1m", side_effect=AssertionError("filtered reader used for inventory")), \
                    patch("services.canonical_market.binance_archive.requests.get", side_effect=AssertionError("unexpected download")):
                report = repair_day(symbol, date(2026, 12, 26), repository=repo, missing_only=True, start_ts=minute, end_ts=end)
            self.assertEqual((report["missing_klines"], report["written_klines"]), (0, 0))
            self.assertIsNone(repo.latest_closed_end(symbol, end))
            self.assertFalse(repo.latest_closed_minute_ready([symbol], end))
            self.assertFalse(repo.aggregate_range(symbol, "1m", minute, end))
            self.assertFalse(repo.aggregate_range(symbol, "15m", end // 900 * 900, end // 900 * 900 + 900))
            product = dict(market="CRYPTO", venue=source, series=symbol)
            self.assertFalse(facts.market_data(product, 60, 1, end + 15, {"bars"})["bars"])
            raw, _ = series(client, source, symbol, minute, end, end + 15)
            self.assertEqual(raw["bars"], [(minute, -1)])
            self.assertEqual(raw["flow"], [(minute, -1)])

    def test_gap_diagnostics_keep_all_causes_but_count_each_close_once(self):
        from scripts import audit_market_closes as audit
        streams = dict(bars={60:60,120:148,180:181,240:242},flow={60:60,120:148,180:182,240:241},
                       book={60:61,180:180,240:240},derivatives={60:60,180:-1,240:240},
                       online_factors={60:64,180:188,240:245},aligned_verified={60:64,180:-1})
        actual = audit.close_gaps(streams, {180: {"FUNDING_RATE": ["end_clock"]}, 240: {"OI_CHANGE_PCT": ["missing"]}},
                                  {240}, 60, 300, 60, 10, 304)
        self.assertEqual(actual["total"], 4)
        self.assertEqual(actual["counts"], {"missing":2,"invalid":1,"pending":1})
        self.assertEqual(actual["closes"][0], dict(close=120, state="missing",
            streams={"bars":"late","flow":"late","book":"missing","derivatives":"missing","online_factors":"missing"},
            microstructure=[], factor_issues={}, factor_set_changed=False))
        self.assertEqual(actual["closes"][1]["microstructure"], ["FUNDING_RATE"])
        self.assertEqual(actual["closes"][1]["factor_issues"], {"FUNDING_RATE": ["end_clock"]})
        self.assertTrue(actual["closes"][2]["factor_set_changed"])
        self.assertEqual(actual["closes"][3]["state"], "pending")

    def test_clock_failure_stops_a_closed_batch_before_any_writes(self):
        repo = MarketDataRepository.__new__(MarketDataRepository)
        repo.source = "binance"
        repo.write_guard = None
        minute = datetime(2026, 1, 1, tzinfo=timezone.utc)
        end = datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc)
        candle = dict(ts=minute, open=1, high=1, low=1, close=1, volume=1)
        flow = dict(ts=minute, source="binance", symbol="asset", taker_buy_volume=1)
        with patch.object(repo, "_insert_batches") as submit, patch.object(repo, "await_metric_clock", side_effect=TimeoutError) as check:
            with self.assertRaises(TimeoutError):
                repo.write_klines("asset", [candle], now=end)
            check.assert_called_once_with(end)
            check.reset_mock()
            with self.assertRaises(TimeoutError):
                repo.write_records("market_flow_1m", [flow])
            check.assert_called_once_with(end)
            submit.assert_not_called()

    def test_clock_gate_pins_the_last_minute_once_and_rejects_fractional_keys(self):
        repo = MarketDataRepository.__new__(MarketDataRepository)
        repo.source, repo.write_guard = "binance", None
        first = datetime(2026, 1, 1, tzinfo=timezone.utc)
        later = datetime(2026, 1, 1, 0, 2, tzinfo=timezone.utc)
        end = datetime(2026, 1, 1, 0, 3, tzinfo=timezone.utc)
        candle = dict(ts=first, open=1, high=1, low=1, close=1, volume=1)
        with patch.object(repo, "_insert_batches") as submit, patch.object(repo, "await_metric_clock") as check:
            self.assertEqual(repo.write_klines("asset", [{**candle,"ts":later},candle],now=end), 2)
            check.assert_called_once_with(end)
            submit.assert_called_once()
            self.assertEqual(repo.write_klines("asset", [{**candle,"ts":first.replace(microsecond=1000)}],now=end), 0)
            with self.assertRaises(ValueError):
                repo.write_records("market_flow_1m", [dict(ts=first.replace(microsecond=1000),source="binance")])
            submit.assert_called_once()
