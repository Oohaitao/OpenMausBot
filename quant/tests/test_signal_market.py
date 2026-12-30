"""Closed crypto bars, signal evidence and cooldown. No network, database or inference calls."""
import json
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from investment import discovery, facts
from services.canonical_market.ingestion import BinanceMarketIngestion, CanonicalMarketIngestion
from services.canonical_market.repository import MarketDataRepository
from services.signal_defaults import RULES
from services.signal_rules import advance_pool, combine, derivative_points, relative_points
from services.signal_workbench import freeze_pool, replay_definitions, signal_exchange, verify_pool_hit


def member(metric, value, at, sid=1, active=True):
    return dict(observed_at=at, valid_until=at+180, is_active=active, evidence=dict(
        signal_id=sid, metric=metric, value=value, threshold=1, operator="abs_gt",
        source="binance", observed_at=at))


class SignalMarketTests(unittest.TestCase):
    def setUp(self):
        self.products = {v: dict(id=v, series="BTC", base="BTC", venue=v, market="CRYPTO",
                                 symbol="BTC", kind="PERPETUAL", currency="USD")
                         for v in ["binance", "hyperliquid"]}
        self.pool = dict(venue="hyperliquid", markets=["CRYPTO"])

    def test_one_btc_one_closed_observation_with_real_source(self):
        req = SimpleNamespace(interval=900, lookback=12, include=["bars"], target_products=None)
        with patch.object(discovery, "get_clickhouse_client") as ch:
            ch().query.return_value.result_rows = [("BTC", "binance", 900, 100, 101, 1, 1801)]
            result = discovery.scan(None, self.products, self.pool, req, 900, 1810, public=({}, {}, []))
            self.assertEqual((result["eligible"], result["observed"], result["coverage"]["ratio"]), (1, 1, 1))
            self.assertEqual(result["observed_products"], ["hyperliquid"])
            self.assertFalse(result["gaps"])
            self.assertNotIn("source=", ch().query.call_args.args[0])
            ch().query.return_value.result_rows = []
            self.assertEqual(discovery.scan(None,self.products,self.pool,req,900,1810,public=({}, {}, []))["observed"],0)
        self.assertEqual(signal_exchange("binance","CRYPTO"),signal_exchange("hyperliquid","CRYPTO"))
        self.assertNotEqual(signal_exchange("binance","US_EQUITY"),signal_exchange("hyperliquid","US_EQUITY"))

    def test_equity_writer_is_independent_of_crypto_source(self):
        from services.canonical_market.equity_market import EquityRepository

        with patch("services.canonical_market.equity_market.get_clickhouse_client") as client:
            repo = EquityRepository()
            self.assertEqual(repo.records("market_klines_1m", [{"close": 101}]), 1)
            client.return_value.insert.assert_called_once_with(
                "equity_market.market_klines_1m", [[101]], column_names=["close"])

    def test_switch_uses_existing_watermark_and_partial_flow_can_be_repaired(self):
        repo = object.__new__(MarketDataRepository)
        repo.present_minutes = MagicMock(side_effect=lambda s, a, b, flow=False: {60,180} if flow else {60,120,180})
        self.assertEqual(repo.missing_ranges("BTC",60,240),[])
        self.assertEqual(repo.missing_ranges("BTC",60,240,include_flow=True),[(120,180)])
        for cls in (BinanceMarketIngestion,CanonicalMarketIngestion):
            client, store = MagicMock(), MagicMock()
            store.missing_ranges.return_value = []
            with patch("services.canonical_market.ingestion.time.time",return_value=18000):
                cls(client,store).collect_recent("BTC")
            client.fetch_klines.assert_not_called()
            self.assertGreaterEqual(store.missing_ranges.call_args.args[1],17700)

    def test_oi_cannot_compare_two_venues_and_relative_windows_require_continuity(self):
        repo = MagicMock()
        repo.oi_boundary_records.return_value=[dict(ts=at,ingested_at=at+1,source=source,open_interest=oi)
            for at,source,oi in [(3600,"binance",10),(7200,"hyperliquid",100),(10800,"hyperliquid",110)]]
        points=list(derivative_points(repo,"oi_delta_percent","BTC",3600,3600,10800))
        self.assertEqual(len(points),1)
        self.assertAlmostEqual(points[0][1]["measure"],10)
        repo.oi_boundary_records.return_value[-1].update(ingested_at=10799.999,funding_rate=0.001)
        for metric in ("oi_delta_percent","funding_level"):
            self.assertEqual(len(list(derivative_points(repo,metric,"BTC",3600,3600,10800))),1)
        repo.oi_boundary_records.return_value[-1].update(ingested_at=10739.999)
        for metric in ("oi_delta_percent","funding_level"):
            self.assertEqual(list(derivative_points(repo,metric,"BTC",3600,3600,10800)),[])
        bars=[dict(timestamp=i*180,open=100,close=101,volume=10) for i in range(22)]
        self.assertEqual(len(list(relative_points("volume_breakout",bars,180))),2)
        del bars[12]
        self.assertFalse(list(relative_points("volume_breakout",bars,180)))

    def test_cooldown_is_separate_for_each_pool(self):
        def pulse(at):
            return dict(is_active=True, observed_at=at, evidence={"level": 1})
        original = pulse(1000)
        self.assertTrue(advance_pool(None, original))
        for seconds, notify in ((0, True), (60, True), (900, False)):
            again = pulse(1060)
            self.assertTrue(advance_pool(original, again, seconds))
            self.assertEqual(again["evidence"]["wake"], notify)
            self.assertEqual(again["evidence"]["cooldown_seconds"], seconds)

    def test_frozen_trigger_replays_its_own_rules_and_pre_event_cooldown(self):
        rules = {"1": RULES[0][2]}
        previous = dict(last_wake_at=900, last_trigger_at=900, wake_level=1, is_active=False)
        sample = member("volume_breakout", dict(measure=.8, volume_ratio=3), 1080)
        sample["evidence"]["threshold"] = rules["1"]["threshold"]
        for seconds, wake in ((60, True), (900, False)):
            event = combine("OR", [sample], 1)
            advance_pool(previous, event, seconds)
            hit = json.loads(json.dumps(freeze_pool(event["evidence"], rules, [sample], previous)))
            self.assertEqual(hit["wake"], wake)
            self.assertTrue(verify_pool_hit(hit))
            hit["wake"] = not wake
            self.assertFalse(verify_pool_hit(hit))
            hit["wake"] = wake
            hit["evaluation"]["rules"]["1"]["threshold"] = .6
            self.assertFalse(verify_pool_hit(hit))
        self.assertIsNone(verify_pool_hit(event["evidence"]))

    def test_momentum_cooldown_and_strength_upgrade(self):
        def pulse(at, price, flow):
            return combine("MOMENTUM",[member("volume_breakout",price,at),
                member("cvd_pulse",flow,at,2),member("macd",{"events":["golden_cross"]},at,3)],3)
        self.assertIsNone(combine("MOMENTUM",[member("macd",{},180)],3))
        self.assertFalse(pulse(180,1.1,-1.1)["is_active"])
        prior=None
        for at,price,expected in [(180,1.1,True),(360,1.4,False),(540,2.2,True),(720,2.4,False)]:
            current=pulse(at,price,1.1)
            self.assertTrue(advance_pool(prior,current))
            self.assertIs(current["evidence"]["wake"],expected)
            self.assertFalse(advance_pool(current,pulse(at,price,1.1)))
            prior=current
        later=pulse(1800,1.1,1.1)
        self.assertTrue(advance_pool(prior,later) and later["evidence"]["wake"])

    def test_closed_replay_shares_logical_conditions_and_never_persists(self):
        values=SimpleNamespace(symbol="BTC",source="binance",start=180,end=900)
        rows=[(at,dict(measure=v,volume_ratio=2)) for at,v in [(180,0),(360,.35),(540,.37),(720,.7),(900,0)]]
        with patch("services.signal_workbench.metric_series",return_value=rows), \
             patch("services.signal_workbench.write_engine") as writer:
            result=replay_definitions(values,"OR",[(1,dict(RULES[0][2], threshold=.3, volume_ratio=1.8))])
        self.assertEqual((result["raw"],result["merged"],result["total"]),(3,1,2))
        self.assertEqual(result["coverage"][0]["samples"],4)
        self.assertEqual(result["items"][-1]["reason"],"upgrade")
        writer.assert_not_called()

    def test_published_macro_uses_its_own_position_including_holdings_outside_the_list(self):
        req = SimpleNamespace(products=[], trade_list=["CRYPTO/ETH"], pool="one", since=1700, cursor=17,
                              signals=False, macro_after=1780, held_products=["binance"])
        row = dict(id="digest", available_at=1802, summary=dict(summary="ETF 变动", source_ids=["9"]),
                   facts=[dict(id="9", source="news", title="BTC ETF", url="https://example.com/9",
                               published_at=1540, available_at=1590, symbols=["BTC"])])
        with patch.object(facts, "read_engine"), patch.object(facts, "time", return_value=1805), \
             patch.object(facts, "_group", return_value=self.pool), patch.object(facts, "pool_rows") as pools, \
             patch.object(facts, "products", return_value=self.products) as catalog, \
             patch.object(facts, "macro_rows", side_effect=[[], [row]]) as releases:
            self.assertEqual(facts.signal_events(1, req)["events"], [])
            catalog.assert_not_called()
            result = facts.signal_events(1, req)
            self.assertEqual(releases.call_args.args[1:], (1, 1780, 1805))
            self.assertEqual((result["cursor"], result["macro_at"]), (17, 1802))
            self.assertEqual(result["events"][0]["products"], ["binance"])
            self.assertEqual(result["events"][0]["at"], 1540)
            pools.assert_not_called()

    def test_fast_poll_follows_current_list_and_skips_merged_hits(self):
        def row(i,wake):
            return dict(id=i, venue="crypto", symbol="BTC", event_at=1800,title="池",
                        trigger_value=json.dumps(dict(wake=wake,recorded_at=1812,source="binance")))
        req=SimpleNamespace(products=[],trade_list=["CRYPTO/BTC"],pool="one",since=1700,cursor=0,
                            signals=True,macro_after=None,held_products=[])
        with patch.object(facts,"read_engine"),patch.object(facts,"_group",return_value=self.pool), \
             patch.object(facts,"products",return_value=self.products),patch.object(facts,"time",return_value=1815), \
             patch.object(facts,"pool_rows",return_value=[row(1,True),row(2,False)]):
            result=facts.signal_events(1,req)
            self.assertEqual(result["cursor"],2)
            self.assertEqual([r["ref"] for r in result["events"]],["1"])
            self.assertEqual(result["events"][0]["products"],["hyperliquid"])
            req.trade_list=["CRYPTO/ETH"]
            self.assertEqual(facts.signal_events(1,req)["events"],[])
