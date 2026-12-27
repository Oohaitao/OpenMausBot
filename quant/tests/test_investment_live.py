"""Run on Home with a temporary journal and a venue incapable of external requests."""
import tempfile
import time
import unittest
from contextlib import closing, ExitStack
from decimal import Decimal as D
from unittest.mock import MagicMock, patch

from investment import execution as ex
from investment.api import Dispatch
from investment.authorization import Control, controls, outstanding
from investment.live_ledger import Journal, database, now_ms
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_risk_policy import RiskLimits


class Venue:
    _round_price = BinanceTradingClient._round_price

    def __init__(self):
        self.sent, self.protection, self.lookups = [], [], []
        self.failure = None

    def _get_precision(self, symbol):
        return dict(step_size=D(".001"), min_qty=D(".001"), tick_size=D(".01"), min_notional=D(5))

    def get_mark_price(self, symbol):
        return 100

    def submit_ioc(self, symbol, params):
        self.sent.append(params)
        if self.failure in ("timeout", "unknown"):
            raise TimeoutError()
        return dict(raw_response=self.order(params))

    def order(self, params):
        return dict(orderId=len(self.sent), clientOrderId=params["newClientOrderId"], side=params["side"],
                    symbol=params["symbol"], status="FILLED", avgPrice="100",
                    executedQty="0.3" if self.failure == "partial" else params["quantity"])

    def get_order(self, symbol, client_order_id):
        self.lookups.append(client_order_id)
        if self.failure == "unknown":
            raise TimeoutError()
        return self.order(self.sent[-1])

    def place_stop_order(self, symbol, side, quantity, stop_price, client_algo_id):
        if self.failure == "stop":
            raise TimeoutError()
        self.protection.append(dict(symbol=symbol, side=side, quantity=str(quantity), triggerPrice=str(stop_price),
                                    clientAlgoId=client_algo_id, algoId=42, algoStatus="NEW",
                                    reduceOnly=True, orderType="STOP_MARKET"))

    def get_open_algo_orders(self, symbol):
        return [o for o in self.protection if o["symbol"] == symbol]

    def _request(self, method, endpoint, args, signed):
        assert method == "GET"
        if endpoint.endswith("userTrades"):
            p = self.sent[int(args["orderId"])-1]
            return [dict(id=88, orderId=args["orderId"], symbol=args["symbol"], price="100", realizedPnl="0",
                         qty=self.order(p)["executedQty"], commissionAsset="USDT", commission=".04")]
        raise AssertionError(endpoint)


class LiveExecution(unittest.TestCase):
    def setUp(self):
        ctx = ExitStack()
        self.addCleanup(ctx.close)
        ctx.enter_context(patch.dict("os.environ", INVESTMENT_STATE_DIR=ctx.enter_context(tempfile.TemporaryDirectory())))
        self.db = ctx.enter_context(closing(database()))
        self.j = Journal(self.db, 11, "pool")
        self.venue = Venue()
        now = int(time.time()) - 1
        account = dict(pool="pool", status="AVAILABLE", venue="binance", position_scope="BINANCE_UM",
                       balance_observed_at=now, venue_reported_equity="1000", venue_reported_available="850",
                       venue_reported_margin="10", positions=[], orders=[],
                       blockers=["SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"],
                       limits=RiskLimits(max_leverage=3, position_portion_tolerance=.1).model_dump())
        catalog = {s:dict(id=s, symbol=s, market="CRYPTO", venue="binance", kind="PERPETUAL",
                          settlement="USDT", currency="USDT", multiplier=1) for s in ["BTCUSDT", "ETHUSDT"]}
        items = [dict(product=p, data=dict(bars=[dict(close_at=now, available_at=now, c=100)]),
                      fx=dict(quote_to_usd=1, observed_at=now)) for p in catalog.values()]
        observation = dict(id="test", as_of=now, portfolio=account, instruments=items,
                           scope=dict(pool="pool", interval=900, products=list(catalog)))
        self.req = Dispatch(mode="formal", work="work", mandate="mandate", started=now_ms(), revision=1,
                            targets=[dict(product="BTCUSDT", weight=.1, stop=96, max_risk=.02, exit="跌破")],
                            expires_at=now+60, snapshot=observation)
        self.account = self.req.snapshot["portfolio"]
        for name, value in dict(read_engine=MagicMock(), _group=dict(id="pool", venue="binance", bound=True),
                                binding=({}, "binding"), binance_other_exposure={}, capital=self.account, products=catalog, client_for=self.venue,
                                account_limits=account["limits"], venue_terms=(3, D(".0004"))).items():
            ctx.enter_context(patch.object(ex, name, return_value=value))

    def enable(self):
        with self.j.locked():
            self.j.change(True, "binding")
        self.req.started = now_ms()
        self.req.revision = self.j.grant()["revision"]

    def run_order(self):
        return ex.execute(11, self.req)

    def test_closed_stale_grant_pause_and_unbound(self):
        self.assertEqual(self.run_order()["status"], "OBSERVATION")
        self.enable()
        controls(11, Control(action="pause"))
        self.assertEqual(self.run_order()["status"], "OBSERVATION")
        self.assertEqual(self.venue.sent, [])
        with self.assertRaises(ValueError):
            from investment.authorization import binding
            binding(None, 11, {"bound":False})

    def test_shared_research_close_needs_current_execution_quote_on_a_different_venue(self):
        from investment.risk import assess
        snapshot=self.req.snapshot
        item=snapshot["instruments"][0]
        item["data"]["bars"][0].update(source="hyperliquid", c=99999)
        self.assertIn("PRICE_MISSING_OR_STALE",assess(snapshot,self.req)["missing"])
        at=snapshot["as_of"]
        item["quote"]=dict(product="BTCUSDT",venue="binance",currency="USDT",source="BINANCE_USD_M",
                           ticker=dict(t=at,available_at=at,last_price=100))
        self.assertEqual(D(assess(snapshot,self.req)["adjustments"][0]["price"]),100)
        item["quote"]["ticker"]["t"]-=121
        self.assertIn("PRICE_MISSING_OR_STALE",assess(snapshot,self.req)["missing"])

    def test_account_risk_rejects_without_clipping(self):
        self.enable()
        for field, value, reason in (("stop", None, "LOSS_BOUND_OR_EXIT_MISSING"),
                                      ("stop", 105, "STOP_DIRECTION_OR_DISTANCE_INVALID"),
                                      ("take_profit", 90, "TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID"),
                                      ("weight", .5, "ENTRY_MARGIN_LIMIT")):
            with self.subTest(field=field):
                with patch.object(self.req.targets[0], field, value):
                    self.assertEqual(self.run_order()["reason"], reason)
        self.req.reserve = .84
        self.assertEqual(self.run_order()["status"], "REJECTED")
        self.req.reserve = 0
        self.assertFalse(self.venue.sent)

    def test_spot_exposure_rechecks_before_opening_without_blocking_a_close(self):
        self.enable()
        ex.binance_other_exposure.return_value = {"ETHUSDT": D(120)}
        self.assertEqual(self.run_order()["reason"], "ACCOUNT_STOP_RISK_LIMIT")
        ex.binance_other_exposure.side_effect = TimeoutError()
        self.assertEqual(self.run_order()["reason"], "CROSS_MARKET_READ_INCOMPLETE")
        self.assertFalse(self.venue.sent)
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets[0].weight = 0
        self.req.targets[0].stop = None
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(ex.binance_other_exposure.call_count, 2)

    def test_spot_valuation_and_conditional_scope(self):
        from services import trading_market_capital as cap
        def read(url, **_):
            if url.endswith("/algo/openAlgoOrders"):
                raise ValueError("EXCHANGE_HTTP_405:code=-4084 not available")
            if url.endswith("/balance"):
                return [dict(asset="USDT", totalWalletBalance="10", crossMarginBorrowed="0",
                             crossMarginInterest="0", negativeBalance="0")]
            if url.endswith("/account"):
                return dict(balances=[dict(asset="BTC", free=".1", locked=".2")])
            return []

        reader, close = MagicMock(side_effect=read), MagicMock()
        with (patch.object(cap, "_binance_session_reader", return_value=(reader, lambda: 0, close)),
              patch.object(cap.requests, "get") as quote):
            quote.return_value.status_code = 200
            tick = dict(symbol="BTCUSDT", closeTime=int(time.time()*1000), lastPrice="100")
            quote.return_value.json.return_value = tick
            self.assertEqual(cap.binance_other_exposure({}, D(".99")), {"BTCUSDT": D("29.7")})
            self.assertTrue(any(c.args[0].endswith("/cm/conditional/openOrders") for c in reader.call_args_list))
            close.assert_called_once()
            tick["closeTime"] -= 180000
            with self.assertRaisesRegex(ValueError, "SPOT_VALUATION_UNAVAILABLE"):
                cap.binance_other_exposure({}, D(1))
            self.assertEqual(close.call_count, 2)

    def mixed_market(self):
        from investment.facts import account_limits
        from investment.api import Target
        group = dict(venue="binance", accounts=[
            dict(id=1, market="US_EQUITY", leverage=1),
            dict(id=2, market="CRYPTO", leverage=10),
            dict(id=3, market="CRYPTO", leverage=20)])
        with patch("investment.facts.configured_limits", side_effect=[
                RiskLimits(max_leverage=1, stop_min=.0045),
                RiskLimits(max_leverage=10, position_portion_tolerance=.1),
                RiskLimits(max_leverage=20)]):
            policy = account_limits(None, group)
        self.account["limits"] = policy
        ex.account_limits.return_value = policy
        self.assertEqual(policy["market_leverage_caps"], {"CRYPTO": 10, "US_EQUITY": 1})
        self.assertEqual(policy["max_leverage"], 1)
        self.assertEqual(policy["position_portion_tolerance"], 0)
        self.assertEqual(policy["stop_min"], .0045)
        ex.venue_terms.return_value = (5, D(".0004"))
        self.req.snapshot["instruments"][0]["trading_terms"] = dict(
            venue_leverage=5, step_size=".001", min_qty=".001")
        self.req.targets = [Target(product="BTCUSDT", quantity="1.001", stop=96, max_risk=.02, exit="stop")]
        self.enable()

    def test_market_cap_does_not_multiply_the_shared_gross_budget(self):
        self.mixed_market()
        self.req.targets[0].quantity = "3.1"
        self.assertEqual(self.run_order()["reason"], "ACCOUNT_GROSS_EXPOSURE_LIMIT")
        self.req.targets[0].quantity = "1.001"
        self.account["venue_reported_margin"] = "290"
        self.assertEqual(self.run_order()["reason"], "ENTRY_MARGIN_LIMIT")
        self.assertFalse(self.venue.sent)
        self.account["venue_reported_margin"] = "10"
        row = ex.assess(self.req.snapshot, self.req)["adjustments"][0]
        self.assertEqual(row["market_leverage_cap"], 10)
        self.assertEqual(D(row["estimated_margin_usd"]), D("20.02"))
        self.assertEqual(D(row["estimate_quantity"]), D("1.001"))
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(D(self.venue.sent[0]["quantity"]), D("1.001"))
        self.assertEqual(D(self.venue.protection[0]["quantity"]), D("1.001"))

    def test_market_and_lot_constraints_survive_at_the_venue_boundary(self):
        self.mixed_market()
        terms = self.req.snapshot["instruments"][0].pop("trading_terms")
        self.req.targets[0].quantity = "1.0011"
        self.assertEqual(self.run_order()["reason"], "POSITION_PORTION_TOLERANCE")
        self.req.targets[0].quantity = "1.001"
        self.req.targets[0].stop = None
        self.assertEqual(self.run_order()["reason"], "LOSS_BOUND_OR_EXIT_MISSING")
        self.req.targets[0].stop = 96
        ex.venue_terms.return_value = (11, D(".0004"))
        self.assertEqual(self.run_order()["reason"], "VENUE_LEVERAGE_LIMIT")
        self.req.snapshot["instruments"][0]["trading_terms"] = terms
        ex.venue_terms.return_value = (6, D(".0004"))
        self.assertEqual(self.run_order()["reason"], "ORDER_TERMS_CHANGED")
        ex.venue_terms.return_value = (5, D(".0004"))
        self.req.snapshot["instruments"][0]["product"] = dict(ex.products.return_value["BTCUSDT"], market="US_EQUITY")
        self.assertEqual(self.run_order()["reason"], "INSTRUMENT_CHANGED")
        ex.products.return_value["BTCUSDT"]["market"] = "US_EQUITY"
        self.assertEqual(self.run_order()["reason"], "VENUE_LEVERAGE_LIMIT")
        self.assertFalse(self.venue.sent)

    def test_exact_target_is_exclusive_and_may_reduce_above_the_market_cap(self):
        from investment.api import Target
        self.mixed_market()
        for size in ({}, {"quantity": "1", "weight": 0}, {"quantity": "1e20"}, {"quantity": 1.001},
                     {"quantity": "NaN"}, {"quantity": "0.0000000000001"}, {"weight": True}):
            with self.assertRaises(ValueError):
                Target(product="BTCUSDT", exit="stop", **size)
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1.001", position_side="BOTH", mark_price=100)]
        self.req.targets[0] = Target(product="BTCUSDT", quantity="0", exit="exit")
        ex.venue_terms.return_value = (11, D(".0004"))
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertTrue(self.venue.sent[0]["reduceOnly"])
        self.assertEqual(self.venue.sent[0]["side"], "BUY")

    def test_legacy_limits_are_history_only(self):
        from investment.facts import account_limits
        self.enable()
        legacy = '{"perOrder":1,"perDay":1,"orders":1,"leverage":1}'
        with self.db:
            self.db.execute("UPDATE grants SET limits=?", (legacy,))
        self.assertNotIn("limits", self.j.public())
        group = dict(id="pool", bound=True, venue="binance", accounts=[dict(id=11, leverage=1)])
        from investment import authorization as auth
        with (patch("investment.facts.configured_limits") as read,
              patch.object(auth, "read_engine"), patch.object(auth, "_group", return_value=group),
              patch.object(auth, "binding", return_value=({}, "binding")),
              patch.object(ex, "_group", return_value=group),
              patch.object(ex, "account_limits", side_effect=account_limits),
              patch.object(ex, "venue_terms", return_value=(5, D(".0004")))):
            for maximum in (3, 5):
                read.return_value = RiskLimits(max_leverage=maximum, position_portion_tolerance=.1)
                fresh, grant = auth.current_risk(11, self.req.snapshot)
                self.assertTrue(grant["enabled"] and grant["supported"])
                report = ex.assess(fresh, self.req)
                self.assertEqual(report["risk_parameters"]["max_leverage"], maximum)
                self.account["limits"] = fresh["portfolio"]["limits"]
                result = self.run_order()
                if maximum == 3:
                    self.assertEqual(result["reason"], "VENUE_LEVERAGE_LIMIT")
                    self.assertFalse(self.venue.sent)
                else:
                    self.assertEqual(result["status"], "EXECUTED", result)
        controls(11, Control(action="pause"))
        self.assertEqual(self.db.execute("SELECT limits FROM grants").fetchone()[0], legacy)

    def test_close_first_exactly_once_with_fees_and_stop(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="ETHUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets.append(self.req.targets[0].model_copy(update=dict(product="ETHUSDT", weight=0, stop=None)))
        ex.capital.side_effect = [self.account, dict(self.account, positions=[])]
        result = self.run_order()
        self.assertEqual(result["status"], "EXECUTED", result)
        self.assertEqual(self.run_order(), result)
        self.assertEqual([p["symbol"] for p in self.venue.sent], ["ETHUSDT", "BTCUSDT"])
        self.assertEqual(result["orders"][1]["fees"], {"USDT":"0.04"})
        self.assertEqual(result["orders"][1]["stopOrder"], "42")
        self.assertEqual(self.j.usage()["count"], 2)
        self.assertEqual(ex.binance_other_exposure.call_count, 2)
        with patch("investment.live_ledger.business_day", return_value="2099-01-01"):
            self.assertEqual(self.j.usage()["count"], 0)
        self.assertEqual(len(self.venue.sent), 2)

    def test_changed_open_orders_block_dispatch_and_reduced_cash_stops_the_second_leg(self):
        self.enable()
        ex.capital.return_value = dict(self.account, orders=[dict(order_id="new")])
        self.assertEqual(self.run_order()["reason"], "ORDERS_CHANGED")
        ex.capital.return_value = dict(self.account, venue_reported_equity="800")
        self.assertEqual(self.run_order()["reason"], "CAPITAL_CHANGED")
        self.assertFalse(self.venue.sent)
        self.account["positions"] = [dict(venue_symbol="ETHUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets.append(self.req.targets[0].model_copy(update=dict(product="ETHUSDT", weight=0, stop=None)))
        ex.capital.side_effect = [self.account, dict(self.account, positions=[], venue_reported_available="1")]
        result = self.run_order()
        self.assertEqual((result["status"], result["reason"]), ("PARTIAL", "CASH_AFTER_COSTS"))
        self.assertEqual([p["symbol"] for p in self.venue.sent], ["ETHUSDT"])
        self.assertEqual(self.run_order(), result)

    def test_partial_protected_and_timeout_queried_by_original_id(self):
        self.enable()
        self.venue.failure = "partial"
        self.assertEqual(self.run_order()["status"], "PARTIAL")
        self.assertEqual(self.venue.protection[0]["quantity"], "0.3")
        self.venue.failure = "timeout"
        self.req.work = "other"
        self.req.targets[0].product = "ETHUSDT"
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(self.venue.lookups, [self.venue.sent[-1]["newClientOrderId"]])
        self.assertEqual(len(self.venue.sent), 2)

    def test_stop_failure_or_unknown_pauses_and_alerts(self):
        for fault in ("stop","unknown"):
            with self.subTest(fault=fault):
                self.enable()
                self.venue.failure = fault
                self.req.work = fault
                result = self.run_order()
                self.assertEqual(result["status"], "TRIPPED", result)
                self.assertFalse(self.j.grant()["enabled"])
                self.assertEqual(outstanding(11, [])[-1]["result"]["status"], "TRIPPED")
                self.assertEqual(self.run_order(), result)
                with self.j.locked():
                    self.j.mark(result["orders"][0], "CLOSED")
        self.assertEqual(len(self.venue.sent), 2)

    def test_lost_protection_stays_paused_until_verified_and_reauthorized(self):
        self.enable()
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        stops = self.venue.protection
        self.venue.protection = []
        ex.reconcile(11)
        ex.reconcile(11)
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertEqual(sum(n["result"]["status"] == "TRIPPED" for n in outstanding(11, [])), 1)
        self.venue.protection = stops
        ex.reconcile(11)
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(len(self.venue.sent), 1)

    def test_account_leverage_and_freshness_checked_before_submission(self):
        self.enable()
        with patch.object(ex, "venue_terms", return_value=(5, D(".0004"))):
            self.assertEqual(self.run_order()["reason"], "VENUE_LEVERAGE_LIMIT")
        with patch.dict(self.account, balance_observed_at=int(time.time())-121):
            self.assertEqual(self.run_order()["reason"], "CAPITAL_STALE")
        with patch.dict(self.req.snapshot["instruments"][0]["fx"], observed_at=int(time.time())-121):
            self.assertEqual(self.run_order()["reason"], "FX_MISSING_OR_STALE")
        with patch.object(self.req.targets[0], "weight", .001):
            self.assertEqual(self.run_order()["reason"], "VENUE_LOT_OR_NOTIONAL_LIMIT")
        self.assertFalse(self.venue.sent)

    def test_crash_never_resends(self):
        self.enable()
        plan = dict(client="x", symbol="BTCUSDT", amount="100")
        with self.j.locked():
            self.j.reserve("work","mandate",[plan])
            self.j.mark(plan,"SENDING")
        ex.after_restart(self.db,11)
        self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.venue.sent, [])
