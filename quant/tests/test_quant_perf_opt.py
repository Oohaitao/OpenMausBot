"""Unit tests for OPT-05, OPT-06, OPT-10, and OPT-11 Quant performance optimizations."""
import json
import threading
import time
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

import factor_worker
import market_worker
import memory_worker
from services.factor_market_evidence import HistoricalMarketEvidenceService
from services.factor_materialization import (
    build_input_fingerprint,
    classify_missing_gaps,
    factor_definitions_version,
    factor_engine_version,
)
from services.quant_memory import notify_memory_event


def _fake_conn_ctx(scalar_value=None):
    conn = MagicMock()
    res = MagicMock()
    res.scalar_one.return_value = scalar_value
    conn.execute.return_value = res
    @contextmanager
    def _ctx():
        yield conn
    return _ctx, conn


class Opt05MarketEvidenceTests(unittest.TestCase):
    def test_single_bar_depth_uses_narrow_window_and_preserves_missing_semantics(self):
        repo = MagicMock()
        bar_ts = 1798156800
        end = bar_ts + 86400
        repo.orderbook_depth_records.return_value = [{
            'ts': end - 60,
            'last_observed_at': end - 5,
            'ingested_at': end - 4,
            'sample_count': 1,
            'bid_depth_avg': 15.0,
            'ask_depth_avg': 10.0,
        }]
        svc = HistoricalMarketEvidenceService(repo)
        points, meta = svc.series('DEPTH_RATIO', 'BTC', '1d', [{'timestamp': bar_ts}])
        self.assertEqual(points, [(end, 1.5)])
        self.assertEqual(meta['status'], 'COMPLETE')
        repo.orderbook_depth_records.assert_called_once_with('BTC', end - 60, end, limit=60)
        repo.recent_records.assert_not_called()

        # Missing final minute must return ORDERBOOK_HISTORY_GAP, never backfill earlier row.
        repo.orderbook_depth_records.reset_mock()
        repo.orderbook_depth_records.return_value = [{
            'ts': end - 120,
            'last_observed_at': end - 100,
            'sample_count': 1,
            'bid_depth_avg': 15.0,
            'ask_depth_avg': 10.0,
        }]
        svc_gap = HistoricalMarketEvidenceService(repo)
        points_gap, meta_gap = svc_gap.series('DEPTH_RATIO', 'BTC', '1d', [{'timestamp': bar_ts}])
        self.assertEqual(points_gap, [])
        self.assertEqual(meta_gap['status'], 'ORDERBOOK_HISTORY_GAP')

        # Late observation (last_observed_at >= end) must be rejected.
        repo.orderbook_depth_records.return_value = [{
            'ts': end - 60,
            'last_observed_at': end,
            'sample_count': 1,
            'bid_depth_avg': 15.0,
            'ask_depth_avg': 10.0,
        }]
        svc_late = HistoricalMarketEvidenceService(repo)
        points_late, meta_late = svc_late.series('DEPTH_RATIO', 'BTC', '1d', [{'timestamp': bar_ts}])
        self.assertEqual(points_late, [])
        self.assertEqual(meta_late['status'], 'ORDERBOOK_HISTORY_GAP')

    def test_inverted_book_clock_or_source_cannot_become_a_depth_factor(self):
        end = 1798156800
        row = dict(source="binance", ts=end-60, last_observed_at=end-5, sample_count=1,
                   bid_depth_avg=8., ask_depth_avg=4.)
        repo = MagicMock()
        for delta in ({}, {"ingested_at":end-5.012}, {"ingested_at":end-4, "source":"hyperliquid"},
                      {"ingested_at":end-4, "last_observed_at":end-61}):
            repo.orderbook_depth_records.return_value = [{**row, **delta}]
            svc = HistoricalMarketEvidenceService(repo)
            result = svc.series('DEPTH_RATIO', 'BTC', '1m', [{'timestamp': end-60, 'source':'binance'}])
            self.assertEqual(result[0], [])
            self.assertEqual(result[1]['status'], 'ORDERBOOK_HISTORY_GAP')

        repo.orderbook_depth_records.return_value = [{**row, "ingested_at":end+1.001}]
        svc = HistoricalMarketEvidenceService(repo)
        bar = {"timestamp":end-60, "source":"binance", "observed_by_ms":end*1000+1000}
        self.assertEqual(svc.series('DEPTH_RATIO', 'BTC', '1m', [bar])[0], [])
        bar['observed_by_ms'] += 1
        self.assertEqual(svc.series('DEPTH_RATIO', 'BTC', '1m', [bar])[0], [(end,2.)])

    def test_multi_bar_depth_reads_only_the_final_minute_of_each_bar(self):
        repo = MagicMock()
        bar0 = 1798156800
        bar1 = bar0 + 3600
        repo.orderbook_depth_records.return_value = [
            {'ts': bar0 + 3540, 'last_observed_at': bar0 + 3590, 'ingested_at': bar0 + 3591, 'sample_count': 1, 'bid_depth_avg': 10.0, 'ask_depth_avg': 5.0},
            {'ts': bar1 + 3540, 'last_observed_at': bar1 + 3590, 'ingested_at': bar1 + 3591, 'sample_count': 1, 'bid_depth_avg': 8.0, 'ask_depth_avg': 4.0},
        ]
        svc = HistoricalMarketEvidenceService(repo)
        points, meta = svc.series('DEPTH_RATIO', 'BTC', '1h', [{'timestamp': bar0}, {'timestamp': bar1}])
        self.assertEqual(points, [(bar0 + 3600, 2.0), (bar1 + 3600, 2.0)])
        self.assertEqual(meta['status'], 'COMPLETE')
        repo.orderbook_depth_records.assert_called_once_with('BTC', bar0+3540, bar1+3600, limit=2, closing_width=3600)
        repo.recent_records.assert_not_called()

    def test_same_round_microstructure_queries_are_reused(self):
        repo = MagicMock()
        bar_ts = 1798156800
        repo.aggregate_flow_range.return_value = [{
            'timestamp': bar_ts, 'actual_count': 60, 'valid_count': 60,
            'buy_volume': 30.0, 'sell_volume': 20.0, 'sources': ['binance'],
        }]
        repo.oi_boundary_records.return_value = [
            {'ts': bar_ts - 10, 'ingested_at': bar_ts - 8, 'source': 'binance', 'open_interest': 100.0, 'funding_rate': 0.001},
            {'ts': bar_ts + 3590, 'ingested_at': bar_ts + 3591, 'source': 'binance', 'open_interest': 110.0, 'funding_rate': 0.002},
        ]
        svc = HistoricalMarketEvidenceService(repo)
        svc.series('CVD_RATIO', 'BTC', '1h', [{'timestamp': bar_ts}])
        svc.series('TAKER_BUY_RATIO', 'BTC', '1h', [{'timestamp': bar_ts}])
        self.assertEqual(repo.aggregate_flow_range.call_count, 1)

        self.assertEqual(len(svc.series('OI_CHANGE_PCT', 'BTC', '1h', [{'timestamp': bar_ts}])[0]), 1)
        self.assertEqual(len(svc.series('FUNDING_RATE', 'BTC', '1h', [{'timestamp': bar_ts}])[0]), 1)
        self.assertEqual(repo.oi_boundary_records.call_count, 1)
        late = {'timestamp': bar_ts, 'observed_by_ms': (bar_ts+3600)*1000}
        repo.oi_boundary_records.return_value[1]['ingested_at'] = bar_ts+3600.001
        for metric in ('FUNDING_RATE','OI_CHANGE_PCT','CVD_RATIO','TAKER_BUY_RATIO'):
            self.assertEqual(svc.series(metric, 'BTC', '1h', [late])[0], [])
        repo.oi_boundary_records.return_value[1]['ingested_at'] = bar_ts+3591
        repo.oi_boundary_records.return_value.append(dict(ts=bar_ts+3595, ingested_at=bar_ts+3594.99,
                                                          source='binance', open_interest=115., funding_rate=0.003))
        svc = HistoricalMarketEvidenceService(repo)
        for metric, value in (('FUNDING_RATE', .3), ('OI_CHANGE_PCT', 15.)):
            self.assertAlmostEqual(svc.series(metric, 'BTC', '1h', [late])[0][0][1], value)
        repo.oi_boundary_records.return_value[-1]['ingested_at'] = bar_ts+3534.999
        svc = HistoricalMarketEvidenceService(repo)
        for metric in ('FUNDING_RATE','OI_CHANGE_PCT'):
            self.assertEqual(svc.series(metric, 'BTC', '1h', [{'timestamp': bar_ts}])[0], [])


class Opt06FingerprintAndRetryTests(unittest.TestCase):
    @staticmethod
    def micro_revision():
        return {key: {'count': 1, 'max_version': 10, 'xor_version': 10}
                for key in ('flow', 'asset', 'orderbook')}

    def test_classify_missing_gaps(self):
        missing = [
            {'name': 'EMA50', 'reason': 'insufficient_closed_bars'},
            {'name': 'EMA200_DEV', 'reason': 'expression_error'},
            {'name': 'DEPTH_RATIO', 'reason': 'source_or_history_unavailable'},
            {'name': 'X', 'reason': 'missing_closed_bucket'},
            {'name': 'UNKNOWN_CUSTOM', 'reason': 'source_or_history_unavailable'},
        ]
        classified = classify_missing_gaps(missing)
        self.assertEqual([m['name'] for m in classified['insufficient_history']], ['EMA50'])
        self.assertEqual([m['name'] for m in classified['deterministic_error']], ['EMA200_DEV'])
        self.assertEqual([m['name'] for m in classified['retryable_gap']], ['DEPTH_RATIO', 'X', 'UNKNOWN_CUSTOM'])

    def test_build_input_fingerprint_changes_with_every_dimension_and_rejects_unknown(self):
        rev = {'bar_count': 33, 'first_ts': 100, 'last_ts': 200, 'max_version': 9, 'xor_version': 9}
        defs = factor_definitions_version([])
        eng = factor_engine_version()
        base = build_input_fingerprint('binance', 'BTC', '1d', 1798156800, rev, defs, eng)
        self.assertIsNotNone(base)
        self.assertNotEqual(base, build_input_fingerprint('hyperliquid', 'BTC', '1d', 1798156800, rev, defs, eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'ETH', '1d', 1798156800, rev, defs, eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'BTC', '4h', 1798156800, rev, defs, eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'BTC', '1d', 1798243200, rev, defs, eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'BTC', '1d', 1798156800, {**rev, 'xor_version': 10}, defs, eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'BTC', '1d', 1798156800, rev, factor_definitions_version([{'name': 'F1', 'category': 'custom', 'expression': 'RSI(close,14)'}]), eng))
        self.assertNotEqual(base, build_input_fingerprint('binance', 'BTC', '1d', 1798156800, rev, defs, 'other-engine'))
        self.assertIsNone(build_input_fingerprint('binance', 'BTC', '1d', 1798156800, None, defs, eng))

    def test_tick_skips_unchanged_stable_missing_and_recomputes_on_version_change(self):
        rev = {'bar_count': 33, 'first_ts': 1, 'last_ts': 2, 'max_version': 100, 'xor_version': 100}
        repo = MagicMock()
        repo.klines_history_revision.side_effect = lambda sym, end: dict(rev)
        micro = self.micro_revision()
        repo.microstructure_window_revision.return_value = micro
        defs = [{'name': 'EMA200_DEV', 'category': 'custom', 'expression': '(close-EMA(close,200))/close', 'is_active': True}]
        read_ctx, _ = _fake_conn_ctx()
        write_ctx, _ = _fake_conn_ctx()
        completed = {}
        day_end = 1798156800

        calc_result = (
            [{'exchange': 'binance', 'symbol': 'BTC', 'period': '1d', 'factor_name': 'RSI14', 'factor_category': 'momentum', 'timestamp': day_end - 86400, 'value': 50.0}],
            [
                {'name': 'EMA50', 'reason': 'insufficient_closed_bars'},
                {'name': 'EMA200_DEV', 'reason': 'expression_error'},
            ],
        )

        with patch.object(factor_worker, 'get_primary_source', return_value='binance'), \
             patch.object(factor_worker, 'load_watchlist', return_value=['BTC']), \
             patch.object(factor_worker, 'MarketDataRepository', return_value=repo), \
             patch.object(factor_worker, 'read_engine') as mock_read, \
             patch.object(factor_worker, 'factor_write_engine') as mock_write, \
             patch.object(factor_worker, 'active_custom_factors', side_effect=lambda conn: list(defs)), \
             patch.object(factor_worker, 'lock_factor_catalog'), \
             patch.object(factor_worker, 'calculate_latest', return_value=calc_result) as mock_calc, \
             patch.object(factor_worker, 'persist_latest', return_value=1):
            mock_read.return_value.connect.side_effect = read_ctx
            mock_write.return_value.begin.side_effect = write_ctx

            # Simulate 288 calls at the same 1d closed_at with unchanged inputs.
            for i in range(288):
                report = factor_worker.tick(completed, day_end + i * 300, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 1)
            self.assertEqual(report['skipped_unchanged'], 1)
            self.assertEqual(report['incomplete_families'], 0)
            repo.microstructure_window_revision.assert_called_with('BTC', day_end-86400, day_end)

            # History repair (revision change) triggers recomputation.
            rev['max_version'] = 101
            rev['xor_version'] = 101
            factor_worker.tick(completed, day_end + 300, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 2)

            # Factor definition change triggers recomputation.
            defs.append({'name': 'SMA10', 'category': 'custom', 'expression': 'SMA(close,10)', 'is_active': True})
            factor_worker.tick(completed, day_end + 600, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 3)

            # Changing only the latest minute's book must invalidate a stable OHLCV fingerprint.
            micro['orderbook'].update(max_version=11, xor_version=11)
            factor_worker.tick(completed, day_end + 700, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 4)
            # Never skip on an unavailable component.
            repo.microstructure_window_revision.return_value = {**micro, 'asset': None}
            factor_worker.tick(completed, day_end + 800, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 5)
            repo.microstructure_window_revision.return_value = micro
            # Unconfirmable history revision (None) falls back to full calculation.
            repo.klines_history_revision.side_effect = lambda sym, end: None
            factor_worker.tick(completed, day_end + 900, ('1d',), persist_fingerprints=False)
            self.assertEqual(mock_calc.call_count, 6)

    @contextmanager
    def retry_cycle(self):
        read_ctx, _ = _fake_conn_ctx()
        write_ctx, _ = _fake_conn_ctx()
        repo = MagicMock()
        repo.microstructure_window_revision.return_value = self.micro_revision()
        with patch.object(factor_worker, 'get_primary_source', return_value='binance') as source, \
             patch.object(factor_worker, 'load_watchlist', return_value=['BTC']) as watch, \
             patch.object(factor_worker, 'MarketDataRepository', return_value=repo), \
             patch.object(factor_worker, 'read_engine') as reader, \
             patch.object(factor_worker, 'factor_write_engine') as writer, \
             patch.object(factor_worker, 'active_custom_factors', return_value=[]), \
             patch.object(factor_worker, 'lock_factor_catalog'), \
             patch.object(factor_worker, 'calculate_latest') as compute, \
             patch.object(factor_worker, 'persist_latest', return_value=1):
            reader.return_value.connect.side_effect = read_ctx
            writer.return_value.begin.side_effect = write_ctx
            yield repo, source, watch, compute

    def test_confirmed_missing_last_minute_avoids_history_and_recovers_on_arrival(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, watch, compute):
            repo.klines_history_revision.return_value = {'bar_count': 30, 'last_ts': end - 120}
            for n in range(24):
                report = factor_worker.tick(completed, end + 60*n, ('1m',), persist_fingerprints=False)
                self.assertEqual(report['incomplete_families'], 1)
                self.assertEqual(report['processed'], 0)
                self.assertLessEqual(len(completed), 3)
            repo.microstructure_window_revision.assert_not_called()
            compute.assert_not_called()
            repo.klines_history_revision.return_value = {'bar_count': 31, 'last_ts': end + 60*22}
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end + 60*23 + 1, ('1m',), persist_fingerprints=False)
            compute.assert_called_once()
            self.assertEqual(report['incomplete_families'], 0)
            watch.return_value = []
            with self.assertRaises(ValueError):
                factor_worker.tick(completed, end+1500, ('1m',), persist_fingerprints=False)
            self.assertFalse(completed)

    def test_long_backoff_remains_visible_and_full_scope_change_bypasses_old_timer(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, source, watch, compute):
            repo.klines_history_revision.return_value = {'bar_count': 30, 'last_ts': end - 60}
            compute.return_value = ([{'factor_name': 'X'}], [{'name': 'DEPTH_RATIO', 'reason': 'source_or_history_unavailable'}])
            for n in range(8):
                report = factor_worker.tick(completed, end + n*300, ('4h',), persist_fingerprints=False)
                self.assertEqual(report['incomplete_families'], 1)
            self.assertEqual(compute.call_count, factor_worker.MAX_RETRYABLE_GAP_ATTEMPTS)
            repo.microstructure_window_revision.return_value['flow']['xor_version'] += 1
            factor_worker.tick(completed, end + 2110, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 7)
            source.return_value = 'hyperliquid'
            factor_worker.tick(completed, end + 2111, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 8)
            watch.return_value = ['ETH']
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end + 2112, ('4h',), persist_fingerprints=False)
            self.assertEqual(report['incomplete_families'], 0)
            self.assertFalse(any('BTC' in k for k in completed))
            self.assertEqual(compute.call_count, 9)

    def test_unknown_revision_never_proves_a_missing_bucket_or_skips_a_new_period(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, _, compute):
            repo.klines_history_revision.return_value = None
            compute.return_value = ([], [{'reason': 'missing_closed_bucket'}])
            for t in (end+59, end+60):
                report = factor_worker.tick(completed, t, ('1m',), persist_fingerprints=False)
                self.assertEqual(report['incomplete_families'], 1)
            self.assertEqual(compute.call_count, 2)

    def test_unverified_history_keeps_a_late_minute_eligible_before_three_minute_rollover(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, _, compute):
            repo.klines_history_revision.return_value = None
            compute.return_value = ([], [{'reason': 'missing_closed_bucket'}])
            for offset in (8, 23, 38, 53, 68, 83, 84):
                report = factor_worker.tick(completed, end+offset, ('3m',), persist_fingerprints=False)
                self.assertEqual(report['incomplete_families'], 1)
            self.assertEqual(compute.call_count, 6)
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end+128, ('3m',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 7)
            self.assertEqual(report['incomplete_families'], 0)

    def test_empty_bucket_retries_do_not_consume_partial_repair_budget(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, _, compute):
            repo.klines_history_revision.return_value = None
            compute.return_value = ([], [{'reason': 'missing_closed_bucket'}])
            for offset in (8, 23, 38, 53, 68, 83):
                factor_worker.tick(completed, end+offset, ('4h',), persist_fingerprints=False)
            compute.return_value = ([{'factor_name': 'X'}], [{'name': 'DEPTH_RATIO', 'reason': 'source_or_history_unavailable'}])
            for offset in (98, 397):
                factor_worker.tick(completed, end+offset, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 7)
            state = completed[('fp', 'BTC', '4h')]
            self.assertEqual((state['attempts'], state['partial_attempts']), (7, 1))
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end+398, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 8)
            self.assertEqual(report['incomplete_families'], 0)

    def test_partial_unknown_micro_stops_periodic_rebuilds_but_reserves_one_last_check(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, _, compute):
            repo.klines_history_revision.return_value = {'bar_count': 30, 'last_ts': end-60}
            repo.microstructure_window_revision.return_value = {}
            compute.return_value = ([{'factor_name': 'X'}], [{'name': 'DEPTH_RATIO', 'reason': 'source_or_history_unavailable'}])
            for offset in range(0, 14400, 300):
                report = factor_worker.tick(completed, end+offset, ('4h',), persist_fingerprints=False)
                self.assertEqual(report['incomplete_families'], 1)
            self.assertEqual(compute.call_count, factor_worker.MAX_RETRYABLE_GAP_ATTEMPTS)
            for offset in (14348, 14355, 14359, 14399):
                factor_worker.tick(completed, end+offset, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 7)
            self.assertEqual(completed[('fp', 'BTC', '4h')]['attempts'], compute.call_count)
            repo.microstructure_window_revision.return_value = self.micro_revision()
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end+14399, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 8)
            self.assertEqual(report['incomplete_families'], 0)

    def test_missing_micro_revision_still_allows_early_recovery_when_history_changes(self):
        completed = {}
        end = 1798156800
        with self.retry_cycle() as (repo, _, _, compute):
            repo.klines_history_revision.return_value = {'bar_count': 30, 'last_ts': end-60, 'xor_version': 1}
            repo.microstructure_window_revision.return_value = {}
            compute.return_value = ([], [{'reason': 'missing_closed_bucket'}])
            for t in (end+1, end+2):
                factor_worker.tick(completed, t, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 1)
            repo.klines_history_revision.return_value = {'bar_count': 31, 'last_ts': end-60, 'xor_version': 2}
            compute.return_value = ([{'factor_name': 'X'}], [])
            report = factor_worker.tick(completed, end+3, ('4h',), persist_fingerprints=False)
            self.assertEqual(compute.call_count, 2)
            self.assertEqual(report['incomplete_families'], 0)

    def test_restart_redis_fingerprint_verified_against_pg(self):
        rev = {'bar_count': 33, 'first_ts': 1, 'last_ts': 2, 'max_version': 100, 'xor_version': 100}
        day_end = 1798156800
        defs = []
        micro = self.micro_revision()
        fp = build_input_fingerprint('binance', 'BTC', '1d', day_end, rev, factor_definitions_version(defs),
                                     factor_engine_version(), micro_revision=micro)
        cached = {
            'source': 'binance', 'symbol': 'BTC', 'period': '1d', 'bar_end': day_end,
            'fingerprint': fp, 'status': 'stable_missing', 'computed_count': 79, 'missing_count': 7,
        }
        repo = MagicMock()
        repo.klines_history_revision.return_value = rev
        repo.microstructure_window_revision.return_value = micro

        # When PG confirms 79 rows, skip calculate_latest after restart.
        read_ctx, _ = _fake_conn_ctx(scalar_value=79)
        with patch.object(factor_worker, 'get_primary_source', return_value='binance'), \
             patch.object(factor_worker, 'load_watchlist', return_value=['BTC']), \
             patch.object(factor_worker, 'MarketDataRepository', return_value=repo), \
             patch.object(factor_worker, 'read_engine') as mock_read, \
             patch.object(factor_worker, 'active_custom_factors', return_value=defs), \
             patch.object(factor_worker, 'read_cache', return_value=cached), \
             patch.object(factor_worker, 'calculate_latest') as mock_calc:
            mock_read.return_value.connect.side_effect = read_ctx
            report = factor_worker.tick({}, day_end + 10, ('1d',), persist_fingerprints=True)
        self.assertEqual(mock_calc.call_count, 0)
        self.assertEqual(report['skipped_unchanged'], 1)

        # When PG reports fewer rows than cached count, discard cache and recompute.
        read_ctx_low, _ = _fake_conn_ctx(scalar_value=70)
        write_ctx, _ = _fake_conn_ctx()
        with patch.object(factor_worker, 'get_primary_source', return_value='binance'), \
             patch.object(factor_worker, 'load_watchlist', return_value=['BTC']), \
             patch.object(factor_worker, 'MarketDataRepository', return_value=repo), \
             patch.object(factor_worker, 'read_engine') as mock_read, \
             patch.object(factor_worker, 'factor_write_engine') as mock_write, \
             patch.object(factor_worker, 'active_custom_factors', return_value=defs), \
             patch.object(factor_worker, 'lock_factor_catalog'), \
             patch.object(factor_worker, 'read_cache', return_value=cached), \
             patch.object(factor_worker, 'write_cache'), \
             patch.object(factor_worker, 'calculate_latest', return_value=([{'factor_name': 'X'}], [])) as mock_calc, \
             patch.object(factor_worker, 'persist_latest', return_value=1):
            mock_read.return_value.connect.side_effect = read_ctx_low
            mock_write.return_value.begin.side_effect = write_ctx
            factor_worker.tick({}, day_end + 10, ('1d',), persist_fingerprints=True)
        self.assertEqual(mock_calc.call_count, 1)


class Opt10ReadyTriggerTests(unittest.TestCase):
    def test_default_periods_prioritize_1m_first(self):
        self.assertEqual(factor_worker.DEFAULT_PERIODS[0], '1m')
        self.assertLess(factor_worker.DEFAULT_PERIODS.index('1m'), factor_worker.DEFAULT_PERIODS.index('4h'))
        self.assertLess(factor_worker.DEFAULT_PERIODS.index('1m'), factor_worker.DEFAULT_PERIODS.index('1h'))

    def test_wait_for_due_cycle_wakes_on_data_ready_before_fallback(self):
        stopped = threading.Event()
        now = 1798156800.0 + 10
        next_bar = 1798156860
        repo = MagicMock()
        repo.latest_closed_minute_ready.return_value = {'BTC'}
        with patch.object(factor_worker, 'market_redis', return_value=None), \
             patch.object(factor_worker, 'read_cache', return_value={'closed_at': next_bar}), \
             patch('factor_worker.time.time', side_effect=[next_bar + 0.1, next_bar + 0.2, next_bar + 0.3]):
            reason = factor_worker.wait_for_due_cycle(stopped, {}, now, 'binance', ['BTC'], repo, fallback_delay=8, poll_interval=0.5)
        self.assertEqual(reason, 'data_ready')

    def test_wait_for_due_cycle_falls_back_when_not_ready(self):
        stopped = threading.Event()
        now = 1798156800.0 + 10
        next_bar = 1798156860
        repo = MagicMock()
        repo.latest_closed_minute_ready.return_value = set()
        with patch.object(factor_worker, 'market_redis', return_value=None), \
             patch.object(factor_worker, 'read_cache', return_value={}), \
             patch('factor_worker.time.time', side_effect=[next_bar + 0.1, next_bar + 9.0]):
            reason = factor_worker.wait_for_due_cycle(stopped, {}, now, 'binance', ['BTC'], repo, fallback_delay=8, poll_interval=0.5)
        self.assertEqual(reason, 'fallback')

    def test_wait_for_due_cycle_wakes_early_for_retry(self):
        stopped = threading.Event()
        now = 1798156800.0
        with patch('factor_worker.time.time', return_value=now):
            reason = factor_worker.wait_for_due_cycle(stopped, {('fp', 'BTC', '1m'): {'retry_at': now + 0.01}}, now)
        self.assertEqual(reason, 'retry')

    def test_wait_ignores_removed_foreign_or_expired_retries(self):
        stopped = MagicMock()
        now = 1798156800
        completed = {('fp', 'BTC', '1m'): dict(retry_at=now-2, source='binance', symbol='BTC'),
                     ('fp', 'BTC', '5m'): dict(retry_at=now+1, source='other', symbol='BTC'),
                     ('fp', 'OLD', '1m'): dict(retry_at=now+1, source='binance', symbol='OLD')}
        with patch('factor_worker.time.time', return_value=now):
            reason = factor_worker.wait_for_due_cycle(stopped, completed, now, source='binance', symbols=['BTC'])
        self.assertEqual(reason, 'stopped')
        stopped.wait.assert_called_once_with(60)

    def test_market_worker_publishes_closed_at_ready_event(self):
        collector = MagicMock()
        collector.collect_recent.return_value = {'kline_count': 1, 'flow_count': 1}
        redis_client = MagicMock()
        with patch.object(market_worker, 'write_cache') as mock_cache, \
             patch.object(market_worker, 'market_redis', return_value=redis_client):
            market_worker.collect_recent('binance', ['BTC'], collector)
        self.assertEqual(mock_cache.call_count, 1)
        payload = mock_cache.call_args.args[1]
        self.assertIn('closed_at', payload)
        self.assertIn('ready_at', payload)
        redis_client.publish.assert_called_once()
        channel, body = redis_client.publish.call_args.args
        self.assertEqual(channel, 'quant:market:ready:binance')
        self.assertEqual(json.loads(body)['symbols'], ['BTC'])


class Opt11EventFirstMemoryWorkerTests(unittest.TestCase):
    def test_startup_drains_and_runs_all_five_recoveries_then_defers_for_10_min(self):
        with patch.object(memory_worker, 'deliver_pending_memory', return_value=False) as mock_deliver, \
             patch.object(memory_worker, 'next_memory_work_due', return_value={'due_now': False, 'next_due_at': None}) as mock_due, \
             patch.object(memory_worker, 'recover_cycle_memory', return_value=False) as r1, \
             patch.object(memory_worker, 'recover_reflection_memory', return_value=False) as r2, \
             patch.object(memory_worker, 'recover_outcome_memory', return_value=False) as r3, \
             patch.object(memory_worker, 'recover_equity_reflection_memory', return_value=False) as r4, \
             patch.object(memory_worker, 'recover_research_memory', return_value=False) as r5, \
             patch.object(memory_worker, 'write_cache'):
            # Startup check runs immediately.
            last, wait_s = memory_worker.run_memory_iteration(None, force_recovery=True, recovery_interval=600, heartbeat_poll=60)
            self.assertEqual(mock_deliver.call_count, 1)
            self.assertEqual((r1.call_count, r2.call_count, r3.call_count, r4.call_count, r5.call_count), (1, 1, 1, 1, 1))
            self.assertLessEqual(wait_s, 60.0)

            # Idle iteration does NOT run 5 recoveries and skips write-tx deliver_pending_memory.
            _, wait_idle = memory_worker.run_memory_iteration(last, force_recovery=False, event_woke=False, recovery_interval=600, heartbeat_poll=60)
            self.assertEqual(mock_due.call_count, 1)
            self.assertEqual(mock_deliver.call_count, 1)
            self.assertEqual((r1.call_count, r2.call_count, r3.call_count, r4.call_count, r5.call_count), (1, 1, 1, 1, 1))
            self.assertLessEqual(wait_idle, 60.0)

            # Event wakeup drains immediately without running 5 historical recoveries.
            memory_worker.run_memory_iteration(last, force_recovery=False, event_woke=True, recovery_interval=600, heartbeat_poll=60)
            self.assertEqual(mock_deliver.call_count, 2)
            self.assertEqual((r1.call_count, r2.call_count, r3.call_count, r4.call_count, r5.call_count), (1, 1, 1, 1, 1))

            # After 600s elapsed, 5 historical recoveries run again.
            memory_worker.run_memory_iteration(last - 601, force_recovery=False, event_woke=False, recovery_interval=600, heartbeat_poll=60)
            self.assertEqual((r1.call_count, r2.call_count, r3.call_count, r4.call_count, r5.call_count), (2, 2, 2, 2, 2))

    def test_notify_memory_event_emits_pg_notify_only_on_postgresql(self):
        pg_conn = MagicMock()
        pg_conn.dialect.name = 'postgresql'
        self.assertTrue(notify_memory_event(pg_conn, 'revoke', account_id=7))
        pg_conn.execute.assert_called_once()

        sqlite_conn = MagicMock()
        sqlite_conn.dialect.name = 'sqlite'
        self.assertFalse(notify_memory_event(sqlite_conn, 'revoke', account_id=7))
        sqlite_conn.execute.assert_not_called()

    def test_event_listener_falls_back_gracefully_when_listen_unavailable(self):
        stopped = threading.Event()
        with patch.object(memory_worker, 'read_engine') as mock_engine:
            mock_engine.return_value.raw_connection.side_effect = OSError('no pg')
            listener = memory_worker.MemoryEventListener()
            woke = listener.wait(0.01, stopped)
            self.assertFalse(woke)
            listener.close()


if __name__ == '__main__':
    unittest.main()
