"""Unit tests for A01 capital observation error classification, retries and coverage."""
import json
import time
import unittest
from decimal import Decimal
from unittest.mock import MagicMock, patch

from cryptography.fernet import InvalidToken
from requests.exceptions import (
    ConnectionError as RequestsConnectionError,
    JSONDecodeError as RequestsJSONDecodeError,
    Timeout as RequestsTimeout,
)

from investment import facts
from services import trading_market_capital as tmc


def _valid_account(now_s=None, **overrides):
    now_s = int(time.time()) if now_s is None else now_s
    data = {
        "accountEquity": "1000.0",
        "actualEquity": "1000.0",
        "totalAvailableBalance": "850.0",
        "accountInitialMargin": "150.0",
        "accountMaintMargin": "25.0",
        "totalUnrealizedProfit": "0.0",
        "accountStatus": "NORMAL",
        "updateTime": now_s * 1000,
    }
    data.update(overrides)
    return data


def _group(markets=("CRYPTO", "US_EQUITY"), bound=True, venue="binance"):
    return {
        "id": "pool-test-a01",
        "venue": venue,
        "bound": bound,
        "markets": list(markets),
        "accounts": [{"id": 11, "market": m, "mode": "SHADOW", "leverage": 5, "currency": "USD"} for m in markets],
    }


def _policy():
    return {
        "min_leverage": 1, "stop_min": .005, "take_profit_min": .01,
        "margin_per_entry": 0.2,
        "margin_total": 0.6,
        "stop_risk": 0.1,
        "max_leverage": 5,
    }


class TestCapitalObservation(unittest.TestCase):
    def setUp(self):
        facts._LAST_VALID_CAPITAL.clear()

    def test_position_effect_preserves_direction_and_sub_float_precision(self):
        from investment.risk import position_effect
        for before, target, expected in (
            ("-1", "1", "reverse"), ("-1", "0", "close"), ("-1", "-0.5", "reduce"),
            ("0", "-0.000000000001", "open"), ("-0.000000000001", "0.000000000001", "reverse"),
            ("1", "-1", "reverse"), ("1", "1", "protect"), ("-0", "0", "noop"),
            ("999999999999.999999999998", "999999999999.999999999999", "increase"),
            ("-999999999999.999999999999", "-999999999999.999999999998", "reduce"),
        ):
            with self.subTest(before=before, target=target):
                self.assertEqual(position_effect(Decimal(before), Decimal(target)), expected)
        for invalid in ("NaN", "Infinity", "-Infinity"):
            with self.assertRaises(ValueError):
                position_effect(Decimal(invalid), Decimal(0))
            with self.assertRaises(ValueError):
                position_effect(Decimal(0), Decimal(invalid))

    def test_error_classification_is_sanitized(self):
        cases = [
            (RequestsTimeout("secret-key-should-not-leak"), "TIMEOUT", True, None, None),
            (TimeoutError("socket timeout"), "TIMEOUT", True, None, None),
            (RequestsConnectionError("reset by peer"), "NETWORK", True, None, None),
            (InvalidToken(), "AUTH", False, None, None),
            (ValueError("QUANT_CREDENTIAL_ENCRYPTION_KEY_MISSING: apiKey=abc"), "AUTH", False, None, None),
            (ValueError("EXCHANGE_HTTP_401:code=-2015 Invalid API-key"), "AUTH", False, 401, -2015),
            (ValueError("EXCHANGE_HTTP_403:Forbidden"), "AUTH", False, 403, None),
            (ValueError("EXCHANGE_HTTP_429:code=-1003 Too many requests"), "RATE_LIMITED", True, 429, -1003),
            (ValueError("EXCHANGE_HTTP_400:code=-1021 Timestamp outside recvWindow"), "TIMESTAMP_DRIFT", True, 400, -1021),
            (ValueError("EXCHANGE_HTTP_503:code=-1001 Internal error"), "UPSTREAM_5XX", True, 503, -1001),
            (json.JSONDecodeError("Expecting value", "{bad", 1), "DECODE", False, None, None),
            (RequestsJSONDecodeError("Expecting value", "{bad", 0), "DECODE", False, None, None),
            (KeyError("accountEquity"), "DECODE", False, None, None),
            (ValueError("BINANCE_POSITION_SHAPE_INVALID"), "DECODE", False, None, None),
            (ValueError("EXCHANGE_HTTP_400:code=-1121 Invalid symbol"), "VENUE_REJECTED", False, 400, -1121),
        ]
        for exc, category, retryable, status, code in cases:
            info = tmc.classify_capital_error(exc, stage="account")
            self.assertEqual(info["category"], category, msg=repr(exc))
            self.assertEqual(info["retryable"], retryable, msg=repr(exc))
            self.assertEqual(info["stage"], "account")
            self.assertEqual(info["http_status"], status)
            self.assertEqual(info["venue_code"], code)
            self.assertNotIn("secret-key", json.dumps(info))
            self.assertNotIn("apiKey", json.dumps(info))
            self.assertNotIn("Invalid API-key", json.dumps(info))

    def test_observe_binance_retries_transient_errors_and_recovers(self):
        sleeps = []
        calls = {"account": 0, "pos": 0, "open": 0, "algo": 0}
        now_s = int(time.time())

        def fake_get(url):
            if url.endswith("/papi/v1/account"):
                calls["account"] += 1
                if calls["account"] == 1:
                    raise RequestsTimeout("transient timeout")
                if calls["account"] == 2:
                    raise ValueError("EXCHANGE_HTTP_429:code=-1003 Too many requests")
                return _valid_account(now_s)
            if url.endswith("/papi/v1/um/positionRisk"):
                calls["pos"] += 1
                if calls["pos"] == 1:
                    raise ValueError("EXCHANGE_HTTP_503:code=-1001 Disconnected")
                return []
            if url.endswith("/papi/v1/um/openOrders"):
                calls["open"] += 1
                return []
            if url.endswith("/papi/v1/um/algo/openAlgoOrders"):
                calls["algo"] += 1
                return []
            raise AssertionError(url)

        with patch.object(tmc, "_binance_reader", return_value=fake_get):
            obs = tmc.observe_binance({}, _sleep_fn=sleeps.append)

        self.assertEqual(calls, {"account": 3, "pos": 2, "open": 1, "algo": 1})
        self.assertEqual(len(sleeps), 3)
        self.assertFalse(obs["coverage_complete"])
        self.assertIn("SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED", obs["blockers"])
        self.assertNotIn("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE", obs["blockers"])
        self.assertEqual(obs["read_diagnostics"]["retries"], 3)
        self.assertEqual(obs["read_diagnostics"]["time_unit"], "UTC_SECONDS")
        self.assertEqual(obs["observed_markets"], ["BINANCE_UM"])
        self.assertEqual(
            obs["unobserved_markets"],
            ["BINANCE_SPOT", "BINANCE_COIN_M", "BINANCE_CROSS_MARGIN"],
        )
        self.assertEqual(obs["market_coverage"]["binance_um_algo_orders"]["status"], "AVAILABLE")
        self.assertEqual(obs["market_coverage"]["binance_spot"]["status"], "UNCOVERED")

    def test_requested_symbol_leverage_is_read_only_and_optional(self):
        def read(url, **params):
            if url.endswith("/v1/account"):
                return _valid_account()
            if url.endswith("/um/symbolConfig"):
                self.assertEqual(params, {"symbol": "BTCUSDT"})
                return [dict(symbol="BTCUSDT", leverage="5"), dict(symbol="OTHER", leverage="10")]
            return []

        with patch.object(tmc, "_binance_reader", return_value=read):
            sample = tmc.observe_binance({}, leverage_symbols={"BTCUSDT"})
            self.assertEqual(list(sample["um_leverage"]), ["BTCUSDT"])
            self.assertEqual(sample["um_leverage"]["BTCUSDT"]["venue_leverage"], 5)
            self.assertFalse(sample["coverage_complete"])
            self.assertNotIn("um_leverage", tmc.observe_binance({}))

        def unavailable(url, **params):
            if url.endswith("/um/symbolConfig"):
                raise RequestsTimeout("hidden")
            return read(url, **params)

        with patch.object(tmc, "_binance_reader", return_value=unavailable):
            sample = tmc.observe_binance({}, leverage_symbols={"BTCUSDT"})
            self.assertEqual(sample["um_leverage"], {})
            self.assertEqual(sample["account_status"], "NORMAL")
            self.assertNotIn("hidden", str(sample))

    def test_timestamp_drift_invokes_resync_before_retry(self):
        resyncs = []
        attempts = {"account": 0}
        now_s = int(time.time())

        def fake_get(url):
            if url.endswith("/papi/v1/account"):
                attempts["account"] += 1
                if attempts["account"] == 1:
                    raise ValueError("EXCHANGE_HTTP_400:code=-1021 Timestamp outside recvWindow")
                return _valid_account(now_s)
            return []

        def fake_session_reader(_wallet, **_kw):
            return fake_get, lambda: resyncs.append("resync") or 0, lambda: None

        with patch.object(tmc, "_binance_session_reader", side_effect=fake_session_reader):
            obs = tmc.observe_binance({}, _sleep_fn=lambda _: None)

        self.assertEqual(resyncs, ["resync", "resync"])  # initial sync + drift resync
        self.assertEqual(attempts["account"], 2)
        self.assertEqual(obs["read_diagnostics"]["stages"]["account"]["retries"], 1)

    def test_non_retryable_auth_and_decode_fail_fast(self):
        for exc, expected_cat in (
            (InvalidToken(), "AUTH"),
            (ValueError("EXCHANGE_HTTP_401:code=-2015 Invalid"), "AUTH"),
            (RequestsJSONDecodeError("Expecting value", "{bad", 0), "DECODE"),
        ):
            calls = []

            def fake_get(url, _exc=exc, _calls=calls):
                _calls.append(url)
                raise _exc

            with patch.object(tmc, "_binance_reader", return_value=fake_get):
                with self.assertRaises(tmc.CapitalReadError) as ctx:
                    tmc.observe_binance({}, _sleep_fn=lambda _: None)
            self.assertEqual(ctx.exception.category, expected_cat)
            self.assertFalse(ctx.exception.retryable)
            if expected_cat == "DECODE":
                self.assertIsInstance(exc, OSError)
            self.assertEqual(ctx.exception.attempts, 1)
            self.assertEqual(len(calls), 1)

        # Malformed position payload must be DECODE, never silently treated as empty []
        def bad_pos_get(url):
            if url.endswith("/papi/v1/account"):
                return _valid_account()
            if url.endswith("/papi/v1/um/positionRisk"):
                return {"unexpected": "dict"}
            return []

        with patch.object(tmc, "_binance_reader", return_value=bad_pos_get):
            with self.assertRaises(tmc.CapitalReadError) as ctx:
                tmc.observe_binance({}, _sleep_fn=lambda _: None)
        self.assertEqual(ctx.exception.category, "DECODE")
        self.assertEqual(ctx.exception.stage, "um_positions")

    def test_algo_orders_unavailable_keeps_partial_status_and_marks_gap(self):
        def fake_get(url):
            if url.endswith("/papi/v1/account"):
                return _valid_account()
            if url.endswith("/papi/v1/um/algo/openAlgoOrders"):
                raise RequestsTimeout("algo timeout")
            return []

        with patch.object(tmc, "_binance_reader", return_value=fake_get):
            obs = tmc.observe_binance({}, _sleep_fn=lambda _: None)

        self.assertFalse(obs["coverage_complete"])
        self.assertIn("SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED", obs["blockers"])
        self.assertIn("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE", obs["blockers"])
        self.assertIn("BINANCE_UM_ALGO_ORDERS", obs["unobserved_markets"])
        algo_cov = obs["market_coverage"]["binance_um_algo_orders"]
        self.assertEqual(algo_cov["status"], "UNAVAILABLE")
        self.assertIsNone(algo_cov["count"])
        self.assertEqual(algo_cov["error"]["category"], "TIMEOUT")

    def test_capital_status_matrix(self):
        conn = MagicMock()
        now_s = int(time.time())
        group = _group()

        # 1. MISSING (unbound / unsupported venue)
        with patch.object(facts, "account_limits", return_value=_policy()):
            res_missing = facts.capital(conn, 1, _group(bound=False))
        self.assertEqual(res_missing["status"], "MISSING")
        self.assertEqual(res_missing["blockers"], ["NO_SUPPORTED_READ_CONNECTION"])
        self.assertFalse(res_missing["coverage_complete"])
        self.assertEqual(res_missing["coverage_status"], "UNAVAILABLE")
        self.assertNotIn("positions", res_missing)
        self.assertNotIn("orders", res_missing)

        # 2. AVAILABLE + PARTIAL (empty UM positions must NEVER claim full coverage)
        avail_obs = {
            "balance_scope": "BINANCE_PORTFOLIO_MARGIN_ACCOUNT",
            "position_scope": "BINANCE_UM",
            "account_status": "NORMAL",
            "balance_observed_at": now_s - 5,
            "balance_received_at": now_s - 4,
            "venue_reported_equity": "1000",
            "venue_reported_available": "850",
            "venue_reported_margin": "150",
            "positions": [],
            "orders": [],
            "coverage_complete": False,
            "blockers": ["SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"],
        }
        with patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", return_value=avail_obs):
            res_avail = facts.capital(conn, 1, group)
        self.assertEqual(res_avail["status"], "AVAILABLE")
        self.assertEqual(res_avail["freshness"], "FRESH")
        self.assertFalse(res_avail["coverage_complete"])
        self.assertEqual(res_avail["coverage_status"], "PARTIAL")
        self.assertEqual(res_avail["valid_until"], (now_s - 5) + 120)
        self.assertEqual(res_avail["time_unit"], "UTC_SECONDS")
        self.assertEqual(res_avail["pool_market_coverage"]["CRYPTO"]["status"], "PARTIAL")
        self.assertEqual(res_avail["pool_market_coverage"]["US_EQUITY"]["status"], "UNCOVERED")
        self.assertEqual(res_avail["last_valid_at"], now_s - 5)

        # 3. UNAVAILABLE preserves diagnostic last_valid_at, NEVER replays balances/positions
        err = tmc.CapitalReadError("TIMEOUT", stage="account", retryable=True, attempts=3, elapsed_ms=1520.0)
        with patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", side_effect=err):
            res_unavail = facts.capital(conn, 1, group)
        self.assertEqual(res_unavail["status"], "UNAVAILABLE")
        self.assertEqual(res_unavail["blockers"], ["CAPITAL_READ_FAILED"])
        self.assertEqual(res_unavail["read_error"]["category"], "TIMEOUT")
        self.assertEqual(res_unavail["read_error"]["stage"], "account")
        self.assertTrue(res_unavail["read_error"]["retryable"])
        self.assertEqual(res_unavail["last_valid_at"], now_s - 5)
        self.assertNotIn("positions", res_unavail)
        self.assertNotIn("orders", res_unavail)
        self.assertNotIn("venue_reported_equity", res_unavail)

        # 4. STALE (expired > 120s, missing timestamp, future skew)
        for bad_at, expected_freshness in (
            (now_s - 121, "STALE"),
            (None, "MISSING_TIMESTAMP"),
            (now_s + 30, "FUTURE_TIMESTAMP"),
        ):
            stale_obs = {**avail_obs, "balance_observed_at": bad_at}
            with patch.object(facts, "account_limits", return_value=_policy()), \
                 patch.object(facts, "bound_wallet", return_value={}), \
                 patch.object(facts, "observe_binance", return_value=stale_obs):
                res_stale = facts.capital(conn, 1, group)
            self.assertEqual(res_stale["status"], "STALE")
            self.assertEqual(res_stale["freshness"], expected_freshness)
            self.assertEqual(res_stale["coverage_status"], "STALE")
            self.assertFalse(res_stale["coverage_complete"])

        # 5. RESTRICTED
        with patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", return_value={**avail_obs, "account_status": "MARGIN_CALL"}):
            res_rest = facts.capital(conn, 1, group)
        self.assertEqual(res_rest["status"], "RESTRICTED")
        self.assertEqual(res_rest["freshness"], "FRESH")
        self.assertFalse(res_rest["coverage_complete"])

        # 6. INCOMPLETE
        with patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", return_value={**avail_obs, "venue_reported_margin": None}):
            res_inc = facts.capital(conn, 1, group)
        self.assertEqual(res_inc["status"], "INCOMPLETE")
        self.assertEqual(res_inc["freshness"], "FRESH")
        self.assertFalse(res_inc["coverage_complete"])

        # 7. AVAILABLE + COMPLETE only when single covered market and explicit full coverage
        full_obs = {
            **avail_obs,
            "coverage_complete": True,
            "blockers": [],
            "market_coverage": {
                "binance_spot": {"status": "AVAILABLE"},
                "binance_coin_m": {"status": "AVAILABLE"},
                "binance_cross_margin": {"status": "AVAILABLE"},
            },
        }
        with patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", return_value=full_obs):
            res_full = facts.capital(conn, 1, _group(markets=("CRYPTO",)))
        self.assertEqual(res_full["status"], "AVAILABLE")
        self.assertTrue(res_full["coverage_complete"])
        self.assertEqual(res_full["coverage_status"], "COMPLETE")


    def test_a06_contract_alignment_with_codex_capital_recovery(self):
        conn = MagicMock()
        now_s = int(time.time())
        group = _group(markets=("CRYPTO", "US_EQUITY"))
        base_obs = {
            "balance_scope": "BINANCE_PORTFOLIO_MARGIN_ACCOUNT",
            "position_scope": "BINANCE_UM",
            "account_status": "NORMAL",
            "balance_observed_at": now_s - 5,
            "balance_received_at": now_s - 4,
            "venue_reported_equity": "1000",
            "venue_reported_available": "850",
            "venue_reported_margin": "150",
            "positions": [],
            "orders": [],
            "unobserved_markets": ["BINANCE_SPOT", "BINANCE_COIN_M", "BINANCE_CROSS_MARGIN"],
            "coverage_complete": False,
            "blockers": ["SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"],
        }

        # 1. DECODE on missing timestamp MUST have retryable=False (matches classify_capital_error)
        with patch.object(facts, "account_limits", return_value=_policy()),              patch.object(facts, "bound_wallet", return_value={}),              patch.object(facts, "observe_binance", return_value={**base_obs, "balance_observed_at": None}):
            res_missing_ts = facts.capital(conn, 1, group)
        self.assertEqual(res_missing_ts["status"], "STALE")
        self.assertEqual(res_missing_ts["freshness"], "MISSING_TIMESTAMP")
        self.assertEqual(res_missing_ts["read_error"]["category"], "DECODE")
        self.assertFalse(res_missing_ts["read_error"]["retryable"])

        # 2. Non-monotonic timestamps (observed > received OR received > now) -> STALE / FUTURE_TIMESTAMP
        for obs_override in (
            {"balance_observed_at": now_s - 2, "balance_received_at": now_s - 5},
            {"balance_observed_at": now_s - 2, "balance_received_at": now_s + 20},
        ):
            with patch.object(facts, "account_limits", return_value=_policy()),                  patch.object(facts, "bound_wallet", return_value={}),                  patch.object(facts, "observe_binance", return_value={**base_obs, **obs_override}):
                res_mono = facts.capital(conn, 1, group)
            self.assertEqual(res_mono["status"], "STALE")
            self.assertEqual(res_mono["freshness"], "FUTURE_TIMESTAMP")
            self.assertFalse(res_mono["coverage_complete"])

        # 3. Multi-market unobserved_markets includes US_EQUITY; single-market full coverage is empty
        with patch.object(facts, "account_limits", return_value=_policy()),              patch.object(facts, "bound_wallet", return_value={}),              patch.object(facts, "observe_binance", return_value=base_obs):
            res_multi = facts.capital(conn, 1, group)
        self.assertIn("US_EQUITY", res_multi["unobserved_markets"])
        self.assertFalse(res_multi["coverage_complete"])

        full_obs = {
            **base_obs,
            "unobserved_markets": [],
            "coverage_complete": True,
            "blockers": [],
            "market_coverage": {
                "binance_spot": {"status": "AVAILABLE"},
                "binance_coin_m": {"status": "AVAILABLE"},
                "binance_cross_margin": {"status": "AVAILABLE"},
            },
        }
        with patch.object(facts, "account_limits", return_value=_policy()),              patch.object(facts, "bound_wallet", return_value={}),              patch.object(facts, "observe_binance", return_value=full_obs):
            res_full = facts.capital(conn, 1, _group(markets=("CRYPTO",)))
        self.assertEqual(res_full["unobserved_markets"], [])
        self.assertTrue(res_full["coverage_complete"])
        self.assertLessEqual(res_full["balance_observed_at"], res_full["balance_received_at"])
        self.assertLessEqual(res_full["balance_received_at"], res_full["checked_at"])

    def test_a06_multi_stage_total_time_budget_enforced(self):
        def slow_fail(url):
            time.sleep(0.03)
            raise RequestsTimeout("slow endpoint")

        with patch.object(tmc, "_binance_reader", return_value=slow_fail):
            with self.assertRaises(tmc.CapitalReadError) as ctx:
                tmc.observe_binance({}, _sleep_fn=lambda _: None, total_budget_sec=0.05)
        self.assertEqual(ctx.exception.category, "TIMEOUT")
        self.assertTrue(ctx.exception.budget_exhausted)
        self.assertLessEqual(ctx.exception.attempts, 2)

        # Normal run exposes budget_ms and budget_exhausted=False
        now_s = int(time.time())
        def ok_get(url):
            return _valid_account(now_s) if url.endswith("/papi/v1/account") else []

        with patch.object(tmc, "_binance_reader", return_value=ok_get):
            obs = tmc.observe_binance({}, _sleep_fn=lambda _: None, total_budget_sec=10.0)
        self.assertEqual(obs["read_diagnostics"]["budget_ms"], 10000.0)
        self.assertFalse(obs["read_diagnostics"]["budget_exhausted"])

    def test_a06_over_budget_blocking_callback_rejected_not_ok(self):
        # 1. Direct _read_with_retry rejects a synchronous 20ms callback under a 5ms budget
        def slow_ok():
            time.sleep(0.020)
            return {"ok": True}

        with self.assertRaises(tmc.CapitalReadError) as ctx:
            tmc._read_with_retry(
                slow_ok,
                stage="account",
                max_attempts=2,
                sleep_fn=lambda _: None,
                deadline=time.monotonic() + 0.005,
            )
        self.assertEqual(ctx.exception.category, "TIMEOUT")
        self.assertEqual(ctx.exception.attempts, 1)
        self.assertTrue(ctx.exception.budget_exhausted)
        self.assertTrue(ctx.exception.rejected_after_budget)
        self.assertIsNotNone(ctx.exception.blocking_elapsed_ms)
        self.assertGreaterEqual(ctx.exception.blocking_elapsed_ms, 15.0)

        # 2. Required stage via facts.capital surfaces UNAVAILABLE + rejected_after_budget
        def slow_account_get(url):
            if url.endswith("/papi/v1/account"):
                time.sleep(0.020)
                return _valid_account()
            return []

        conn = MagicMock()
        orig_observe = tmc.observe_binance
        with patch.object(tmc, "_binance_reader", return_value=slow_account_get), \
             patch.object(facts, "account_limits", return_value=_policy()), \
             patch.object(facts, "bound_wallet", return_value={}), \
             patch.object(facts, "observe_binance", side_effect=lambda w: orig_observe(w, _sleep_fn=lambda _: None, total_budget_sec=0.005)):
            cap = facts.capital(conn, 1, _group(markets=("CRYPTO",)))
        self.assertEqual(cap["status"], "UNAVAILABLE")
        self.assertEqual(cap["read_error"]["category"], "TIMEOUT")
        self.assertTrue(cap["read_diagnostics"]["budget_exhausted"])
        self.assertTrue(cap["read_diagnostics"]["rejected_after_budget"])
        self.assertIsNotNone(cap["read_diagnostics"]["blocking_elapsed_ms"])
        self.assertGreaterEqual(cap["read_diagnostics"]["blocking_elapsed_ms"], 15.0)

        # 3. Last optional stage (um_algo_orders) exceeding 5ms budget is UNAVAILABLE, never OK
        def slow_algo_get(url):
            if url.endswith("/papi/v1/account"):
                return _valid_account()
            if url.endswith("/papi/v1/um/algo/openAlgoOrders"):
                time.sleep(0.020)
                return []
            return []

        with patch.object(tmc, "_binance_reader", return_value=slow_algo_get):
            obs = tmc.observe_binance({}, _sleep_fn=lambda _: None, total_budget_sec=0.005)
        algo_stage = obs["read_diagnostics"]["stages"]["um_algo_orders"]
        self.assertEqual(algo_stage["status"], "UNAVAILABLE")
        self.assertTrue(algo_stage["budget_exhausted"])
        self.assertTrue(algo_stage["rejected_after_budget"])
        self.assertIsNotNone(algo_stage["blocking_elapsed_ms"])
        self.assertGreaterEqual(algo_stage["blocking_elapsed_ms"], 15.0)
        self.assertEqual(algo_stage["error"]["category"], "TIMEOUT")
        self.assertEqual(obs["market_coverage"]["binance_um_algo_orders"]["status"], "UNAVAILABLE")
        self.assertIn("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE", obs["blockers"])
        self.assertTrue(obs["read_diagnostics"]["budget_exhausted"])
        self.assertTrue(obs["read_diagnostics"]["rejected_after_budget"])


if __name__ == "__main__":
    unittest.main()
