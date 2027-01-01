"""Run on Home with a temporary journal and a venue incapable of external requests."""
import tempfile
import time
import json
import unittest
from contextlib import closing, ExitStack
from decimal import Decimal as D
from unittest.mock import MagicMock, patch

from requests import Request, exceptions as http_errors

from investment import execution as ex
from investment.api import Dispatch, Target, NoticePage, NoticeAck, live_notices, acknowledge_notices
from investment.authorization import Control, controls, outstanding
from investment.live_ledger import Journal, database, now_ms
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_risk_policy import RiskLimits


def account_policy(**fields):
    """Existing dispatch protocol fixtures, never used as replay or runtime policy."""
    return RiskLimits.model_validate(dict({
        "min_leverage": 1, "stop_min": .001, "take_profit_min": .005,
        "max_leverage": 3, "margin_per_entry": .1, "margin_total": .3, "stop_risk": .4,
    }, **fields))


class AccountPolicy(unittest.TestCase):
    def test_margin_return_floors_are_directional_and_use_the_observed_multiple(self):
        from investment.risk import verify_exit_prices, verify_take_distance
        from services.trading_risk_engine import take_profit_check
        policy = account_policy(max_leverage=10, stop_min=.2, take_profit_min=.1)
        price = D(100)
        for sign in (1, -1):
            for lev in (1, 10):
                stop = price - sign*D("19.8")/lev
                take = price + sign*D("9.9")/lev
                def verify(s, t):
                    verify_exit_prices(sign, s, t, price, leverage=lev, entry_limits=policy)
                verify(stop, take)
                verify(stop, None)
                verify_take_distance(sign, take, price, policy, lev)
                self.assertTrue(take_profit_check(price,take,sign>0,minimum=.1,leverage=lev)['approved'])
                with self.assertRaisesRegex(ValueError, "STOP_DISTANCE_TOO_SMALL"):
                    verify(stop+sign*D(".00001"), take)
                with self.assertRaisesRegex(ValueError, "TAKE_PROFIT_DISTANCE_TOO_SMALL"):
                    verify(stop, take-sign*D(".00001"))
                # Existing stops can move inside the original floor to reduce risk.
                verify_exit_prices(sign, price-sign*D(".01"), None, price, leverage=lev)

    def test_margin_equity_and_relative_tolerance_include_used_and_reserved_once(self):
        from services.trading_risk_policy import runtime_policy
        from services.trading_plans.portfolio_risk import available_entry_margin, check_limits
        limits = account_policy(max_leverage=10, stop_min=.2, take_profit_min=.1)
        self.assertEqual(limits.entry_margin_cap, D(".101"))
        self.assertEqual(limits.total_margin_cap, D(".303"))
        self.assertEqual(limits.stop_risk_cap, D(".404"))
        policy = runtime_policy(limits)
        def room(reserved):
            return available_entry_margin(equity=10000, cash=8000, margin_used=2000,
                entry_limit=10000*limits.entry_margin_cap, total_ratio=limits.total_margin_cap, reserved_margin=reserved)
        self.assertEqual(room(0), 1010)
        self.assertEqual(room(100), 930)
        def exposure(increment):
            return check_limits(policy, equity=10000, margin_used=2000, positions=[],
                reservations=[dict(margin=100,quantity=0)], proposed=dict(quantity=0,margin=increment))
        exposure(930)
        with self.assertRaisesRegex(ValueError, "ACCOUNT_MARGIN_LIMIT"):
            exposure(D("930.00001"))

    def test_equity_shadow_stop_risk_includes_both_notional_fees(self):
        from services.trading_risk_policy import equity_entry_limits
        limits = account_policy(max_leverage=10, stop_min=.2, take_profit_min=.1)
        account = dict(market_type='US_EQUITY', ledger_currency='USD', execution_mode='SHADOW',
                       max_leverage=10, is_active='true')
        instrument = dict(market_type='US_EQUITY', instrument_type='PERPETUAL', underlying_id='A',
                          venue='venue', instrument_id='A', contract_multiplier=1)
        def check(fee):
            return equity_entry_limits(None, 11, instrument, equity=100, cash=100, margin_used=0,
                positions=[], reservations=[], quantity=1, price=100, stop='96', take='100.99',
                leverage=10, quote_to_usd=1, session_status='REGULAR', stale=False,
                basis_status='available', entry_fee_usd=fee)
        with (patch("services.trading_risk_policy.row", return_value=account),
              patch("services.trading_risk_policy.configured_limits", return_value=limits)):
            self.assertTrue(check('.02')['checks_passed'])
            with self.assertRaisesRegex(ValueError, 'ACCOUNT_ENTRY_STOP_LIMIT'):
                check('.021')

    def test_price_based_rows_cannot_be_silently_reused_as_margin_returns(self):
        from services.trading_risk_policy import configured_limits, stored_fields
        old = account_policy().model_dump()
        with patch("services.trading_risk_policy.row",return_value={"value":json.dumps(old),"max_leverage":3}):
            self.assertEqual(set(stored_fields(None,11)),set(old)-{"stop_min","take_profit_min"})
            with self.assertRaisesRegex(ValueError,"ACCOUNT_RISK_INVALID"):
                configured_limits(None,11)

    def test_explicit_account_leverage_is_not_recapped_by_an_older_column(self):
        from services.trading_risk_policy import configured_limits, runtime_policy
        current = account_policy(max_leverage=7)
        with patch("services.trading_risk_policy.row", return_value={
                "value": json.dumps(dict(basis="margin_return_v1", **current.model_dump())), "max_leverage": 3}):
            saved = configured_limits(None, 11)
        self.assertEqual(saved, current)
        for previous in (3, 15, None):
            self.assertEqual(runtime_policy(saved, previous).leverage_cap, current.max_leverage)

    def test_research_jobs_recheck_the_original_account_and_complete_policy(self):
        from services import research_jobs as jobs
        with (patch.object(jobs, 'require_owned_account') as owned,
              patch.object(jobs, 'read_engine'), patch.object(jobs, 'configured_limits') as fetch):
            for market in ('CRYPTO', 'US_EQUITY'):
                equity = market == 'US_EQUITY'
                snap = {'risk': account_policy().model_dump()} if equity else {
                    'trader_risk_constraints': account_policy().model_dump(), 'account_id': 11}
                job = {'account_id': 11, 'owner_id': 1, 'request': {'account_id': 11},
                       'result': {'operation': 'EQUITY_HOLDOUT' if equity else 'CONFIGURED_REPLAY',
                                  'configuration_snapshot': snap}}
                fetch.return_value = account_policy()
                jobs._check_research_risk(job)
                self.assertEqual(owned.call_args.kwargs['market_type'], market)
                self.assertEqual(fetch.call_args.args[1], 11)
                with patch.dict(job['request'], account_id=12), self.assertRaisesRegex(ValueError, 'RISK_POLICY_VERSION_CHANGED'):
                    jobs._check_research_risk(job)
                fetch.return_value = account_policy(margin_per_entry=.05)
                with self.assertRaisesRegex(ValueError, 'RISK_POLICY_VERSION_CHANGED'):
                    jobs._check_research_risk(job)

    def replay_inputs(self, direction='long'):
        from services.evidence_hash import digest
        limits = account_policy()
        definition = {'symbols': ['BTC'], 'direction': direction}
        rule = {'max_holding_seconds': 300, 'max_additions': 1, 'min_action_interval_seconds': 0,
                'max_position_portion': 1., 'leverage_cap': 20, 'allow_reduce': False}
        versions = {'v': {'definition': definition, 'definition_hash': digest(definition), 'holding_policy': rule}}
        data = dict(bars=[dict(timestamp=60, open=100, high=100, low=100, close=100)], strategies=versions,
                    trader_risk_constraints=limits.model_dump(),
                    initial_equity=1000, fee_rate=0, slippage=0, funding={}, evidence_kind='DETERMINISTIC_REPLAY')
        base = dict(action_id='a', strategy_version_id='v', action='OPEN', deadline=120, available_at=60,
                    position_revision=0, entry_ready=True, quantity=3, leverage=limits.max_leverage,
                    stop_loss=98.901 if direction == 'long' else 101.101,
                    take_profit=101.505 if direction == 'long' else 98.505,
                    signal_evidence={'protection': {'reference_price': 100}})
        return data, base

    def test_replay_cannot_override_account_entry_or_stop_limits(self):
        from services.trading_plans.portfolio_replay import replay
        for direction in ('long', 'short'):
            data, base = self.replay_inputs(direction)
            self.assertEqual(replay(**data, decisions=[base])['actions'][0]['action'], 'OPEN')
            for term, patch_, reason in [
                    ('quantity', 3.031, 'REPLAY_POSITION_RISK_EXCEEDED'),
                    ('leverage', 4, 'REPLAY_POSITION_RISK_EXCEEDED'),
                    ('stop_loss', 100, 'STOP_DIRECTION_INVALID'),
                    ('stop_loss', 86 if direction == 'long' else 114, 'REPLAY_STOP_RISK_LIMIT'),
                    ('take_profit', 100, 'TAKE_PROFIT_DIRECTION_INVALID')]:
                with self.subTest(direction=direction, term=term):
                    report = replay(**data, decisions=[dict(base, **{term: patch_})])
                    self.assertEqual(report['rejected_actions'][0]['reason'], reason)
            # The fill, not a stale signal, determines both distance floors.
            step = .001 if direction == 'long' else -.001
            near = dict(base, stop_loss=100-step, take_profit=100+step,
                        signal_evidence={'protection': {'reference_price': 103}})
            def rejected(plan):
                return replay(**data, decisions=[plan])['rejected_actions'][0]['reason']
            self.assertEqual(rejected(near), 'STOP_DISTANCE_TOO_SMALL')
            without_target = dict(base)
            without_target.pop('take_profit')
            self.assertEqual(replay(**data, decisions=[without_target])['actions'][0]['action'], 'OPEN')
            self.assertEqual(rejected(dict(base, take_profit=near['take_profit'])), 'TAKE_PROFIT_DISTANCE_TOO_SMALL')
            data['trader_risk_constraints']['min_leverage'] = 2
            self.assertEqual(rejected(dict(base, leverage=1)), 'REPLAY_POSITION_RISK_EXCEEDED')
            exact = dict(base, stop_loss=99.9 if direction=='long' else 100.1,
                         take_profit=100.5 if direction=='long' else 99.5, leverage=2, quantity=2)
            self.assertEqual(replay(**data, decisions=[exact])['actions'][0]['action'], 'OPEN')
        del data['trader_risk_constraints']['stop_risk']
        with self.assertRaises(ValueError):
            replay(**data, decisions=[])

    def test_replay_caps_include_one_percent_relative_tolerance_only_once(self):
        from services.trading_plans.portfolio_replay import replay
        for direction,sign in (("long",1),("short",-1)):
            data, base = self.replay_inputs(direction)
            data['trader_risk_constraints'].update(min_leverage=2, max_leverage=10, stop_min=.2, take_profit_min=.1)
            def run(**patch):
                plan=dict(base,quantity=10.1, leverage=10, stop_loss=100-sign*4.04,take_profit=100+sign*.99)
                return replay(**data,decisions=[{**plan,**patch}])
            self.assertEqual(run()['actions'][0]['action'],'OPEN')
            for change, reason in [
                    (dict(stop_loss=100-sign*4.041), 'REPLAY_STOP_RISK_LIMIT'),
                    (dict(quantity=10.1001), 'REPLAY_POSITION_RISK_EXCEEDED'),
                    (dict(stop_loss=100-sign*1.979), 'STOP_DISTANCE_TOO_SMALL'),
                    (dict(take_profit=100+sign*.989), 'TAKE_PROFIT_DISTANCE_TOO_SMALL')]:
                self.assertEqual(run(**change)['rejected_actions'][0]['reason'], reason)
            data['fee_rate']=.0001
            self.assertEqual(run()['rejected_actions'][0]['reason'], 'REPLAY_STOP_RISK_LIMIT')

    def test_replay_stop_risk_includes_both_fees_on_the_actual_cost_basis_and_leverage(self):
        from services.trading_plans.portfolio_replay import replay
        from services.trading_plans.simulation_costs import EquityReplayCosts
        data, base = self.replay_inputs()
        data.update(decisions=[dict(base, quantity=1, leverage=2, stop_loss=79.9)], fee_rate=.001)
        # Price loss 20.1, effective limit 20.2. Both margin fees cost 0.08995.
        self.assertEqual(replay(**data)['actions'][0]['action'], 'OPEN')
        for rate, costs, reason in [
                (.0012, None, 'REPLAY_STOP_RISK_LIMIT'),
                (.001, EquityReplayCosts('equity', 'USD', 1, {60:0}, {}, 'NOT_APPLICABLE'), 'REPLAY_STOP_RISK_LIMIT'),
                (None, None, 'REPLAY_ENTRY_FEE_UNAVAILABLE')]:
            with self.subTest(rate=rate):
                report = replay(**dict(data, fee_rate=rate, equity_costs=costs))
                self.assertEqual(report['rejected_actions'][0]['reason'], reason)

    def test_replay_revalues_after_loss_and_charges_total_margin_once_on_add(self):
        from services.trading_plans.portfolio_replay import replay
        data, base = self.replay_inputs()
        data['bars'].append(dict(data['bars'][0], timestamp=120))
        next_entry = dict(base, action_id='b', available_at=120, deadline=180)
        addition = dict(next_entry, action='ADD', position_revision=1)
        data['trader_risk_constraints']['margin_total'] = .20
        self.assertEqual([a['action'] for a in replay(**data, decisions=[base, addition])['actions']], ['OPEN', 'ADD'])
        data['trader_risk_constraints']['margin_total'] = .198
        report = replay(**data, decisions=[base, addition])
        self.assertEqual(report['rejected_actions'][0]['reason'], 'REPLAY_POSITION_RISK_EXCEEDED')
        data['bars'][0]['low'] = 98
        next_entry['quantity'] = 3.03
        report = replay(**data, decisions=[base, next_entry])
        self.assertLess(report['curve'][0]['equity'], data['initial_equity'])
        self.assertEqual(report['rejected_actions'][0]['reason'], 'REPLAY_POSITION_RISK_EXCEEDED')

    def test_replay_policy_sizes_on_the_fill_at_the_exact_cap(self):
        from services.policy_replay import replay
        from services.strategy_schema import StrategyDSL
        limits = account_policy()
        dsl = StrategyDSL(name='risk', family='TREND_FOLLOWING', symbols=['BTC'], market_sources=['binance'],
            factor_timeframes=['1m'], compatible_matching_timeframes=['3m'], direction='long',
            signal_timeframe='1m', execution_timeframe='1m', regime_allow=['UNCERTAIN'],
            factor_requirements=[dict(name='RSI14', period='1m', role='direction', op='gt', value=50)],
            holding_policy=dict(max_holding_seconds=300, max_additions=1, min_action_interval_seconds=0,
                                max_position_portion=.2, leverage_cap=3, allow_reduce=False),
            management_rules=dict(add_on_new_signal=True, reduce_on_signal_loss=False,
                                  initial_position_portion=.1, addition_portion=.1, reduction_fraction=1))
        bars = [dict(timestamp=t, open=100, high=101, low=99, close=100) for t in range(60, 1020, 60)]
        report = replay(dsl, bars, {('RSI14','1m'): [(900, 60), (960, 60)]}, fee_rate=0, slippage=0,
                        initial=1000, start=60, end=1020, funding={}, risk_policy=limits.model_dump())
        self.assertEqual(report['rejected_actions'], [])
        self.assertEqual([a['action'] for a in report['actions']], ['OPEN', 'ADD'])
        for fill in report['trades'][0]['fill_ledger']['fills'][:2]:
            self.assertAlmostEqual(float(fill['quantity']), 3)

    def test_partial_write_is_never_filled_by_defaults(self):
        from services.trading_routes import RiskSettingsWrite
        from services import trading_settings as settings
        limits = account_policy()
        for key in limits.model_dump():
            with self.subTest(missing=key), self.assertRaises(ValueError):
                RiskSettingsWrite(account_id=11, basis="margin_return_v1", limits=limits.model_dump(exclude={key}))
        with (patch.object(settings, "trading_write_engine") as engine, patch.object(settings, "require_owned_account"),
              patch.object(settings, "configured_limits", return_value=limits) as read):
            result = settings.save_risk_limits(1, 11, limits)
            self.assertEqual(result["limits"], limits.model_dump())
            connection = engine.return_value.begin.return_value.__enter__.return_value
            read.assert_called_once_with(connection, 11)
            saved = connection.execute.call_args.args[1]
            self.assertEqual(saved["key"], "agent_risk.11")
            self.assertEqual(json.loads(saved["value"]), dict(basis="margin_return_v1", **limits.model_dump()))
            read.return_value = account_policy(margin_per_entry=.05)
            with self.assertRaises(settings.HTTPException) as failure:
                settings.save_risk_limits(1, 11, limits)
            self.assertEqual(failure.exception.detail, "ACCOUNT_RISK_SAVE_MISMATCH")

    def test_unconfigured_settings_allow_owner_to_supply_the_missing_values(self):
        from services import trading_settings as settings
        with (patch.object(settings, "read_engine"), patch.object(settings, "require_owned_account"),
              patch.object(settings, "configured_limits",
                           side_effect=settings.RiskConfigurationError("ACCOUNT_RISK_NOT_CONFIGURED"))):
            result = settings.read_risk_settings(1, 11, "US_EQUITY")
            self.assertIsNone(result["limits"])
            self.assertEqual(result["risk_error"], "ACCOUNT_RISK_NOT_CONFIGURED")

    def test_engine_uses_all_current_fractions_once_and_requires_them_for_new_exposure(self):
        from types import SimpleNamespace
        from services.trading_risk_engine import RiskEngine
        from services.trading_risk_review import RecordedIntent
        limits = account_policy()
        state = dict(execution_exchange="binance", **limits.model_dump(exclude={"max_leverage"}))
        intent = RecordedIntent(snapshot_id="t", symbol="BTC", operation="buy", direction="long", thesis="test",
            requested_risk={"target_portion": float(limits.entry_margin_cap), "leverage": limits.max_leverage},
            stop_loss={"price": 99.9}, take_profit={"price": 100.5})
        market = SimpleNamespace(snapshot_id="t", symbol="BTC", data={"data_quality": {"block_new_trade": False}})
        def assess(policy):
            return RiskEngine().validate_and_normalize(intent, market, {"total_assets": 1000, "cash": 1000},
                                                       limits.max_leverage, policy, execution_price=100)
        result = assess(state)
        self.assertTrue(result.approved, result.reason)
        self.assertEqual(result.decision["target_portion_of_balance"], float(limits.entry_margin_cap))
        for key in state.keys() - {"execution_exchange"}:
            with self.subTest(missing=key):
                self.assertEqual(assess({k:v for k,v in state.items() if k != key}).reason, "account_risk_unavailable")
        self.assertEqual(assess(dict(state, stop_risk=.002)).reason, "stop_loss_boundary")
        intent.take_profit.price = 100.15
        self.assertEqual(assess(state).reason, "take_profit_distance")
        intent.take_profit.price = None
        self.assertTrue(assess(state).approved)
        intent.requested_risk.target_portion = .10101
        self.assertEqual(assess(state).reason, "entry_margin_limit")


class Venue:
    _round_price = BinanceTradingClient._round_price

    def __init__(self):
        self.sent, self.protection, self.lookups = [], [], []
        self.algo_history = {}
        self.positions, self.regular = {}, []
        self.failure = None
        self.next_algo = 42

    def _get_precision(self, symbol):
        return dict(step_size=D(".001"), min_qty=D(".001"), tick_size=D(".01"), min_notional=D(5))

    def get_mark_price(self, symbol):
        return 100

    def submit_ioc(self, symbol, params):
        self.sent.append(params)
        fill = D(self.order(params)["executedQty"])
        self.positions[symbol] = self.positions.get(symbol, D(0)) + (fill if params["side"] == "BUY" else -fill)
        if self.failure in ("timeout", "unknown"):
            raise TimeoutError()
        return dict(raw_response=self.order(params))

    def order(self, params):
        return dict(orderId=len(self.sent), clientOrderId=params["newClientOrderId"], side=params["side"],
                    symbol=params["symbol"], status="EXPIRED" if self.failure == "partial" else "FILLED", avgPrice="100",
                    positionSide="BOTH", origQty=params["quantity"], reduceOnly=params.get("reduceOnly", "false"),
                    executedQty="0.3" if self.failure == "partial" else params["quantity"])

    def get_order(self, symbol, client_order_id):
        self.lookups.append(client_order_id)
        if self.failure == "unknown":
            raise TimeoutError()
        return self.order(self.sent[-1])

    def place_stop_order(self, symbol, side, quantity, stop_price, client_algo_id, order_type="STOP_MARKET"):
        if self.failure == "stop" or self.failure == "take" and order_type == "TAKE_PROFIT_MARKET":
            raise TimeoutError()
        self.protection.append(dict(symbol=symbol, side=side, quantity=str(quantity), triggerPrice=str(stop_price),
                                    clientAlgoId=client_algo_id, algoId=self.next_algo, algoStatus="NEW",
                                    actualOrderId="", actualQty="0",
                                    positionSide="BOTH", closePosition=False, reduceOnly=True, orderType=order_type,
                                    workingType="MARK_PRICE", algoType="CONDITIONAL", priceProtect=False))
        self.next_algo += 1
        if self.failure == "take_ack" and order_type == "TAKE_PROFIT_MARKET":
            pending = Request("POST", BinanceTradingClient.PORTFOLIO_BASE_URL + "/papi/v1/um/algo/order",
                              data=dict(symbol=symbol, side=side, quantity=str(quantity), triggerPrice=str(stop_price),
                                        type=order_type, clientAlgoId=client_algo_id, workingType="MARK_PRICE",
                                        algoType="CONDITIONAL", reduceOnly="true")).prepare()
            raise http_errors.ReadTimeout(request=pending)
        row = self.protection[-1]
        return dict(algo_id=row["algoId"], client_algo_id=client_algo_id, raw_response=row.copy())

    def get_open_algo_orders(self, symbol):
        return [o for o in self.protection if o["symbol"] == symbol]

    def cancel_algo_order(self, symbol, order_id):
        order = next(o for o in self.protection if o["symbol"] == symbol and o["algoId"] == order_id)
        self.protection.remove(order)
        self.algo_history[str(order_id)] = dict(order, algoStatus="CANCELED", actualOrderId=0, actualQty="0")
        return {"algoId": order_id}

    def _request(self, method, endpoint, args, signed):
        assert method == "GET"
        if endpoint == "/fapi/v1/ticker/bookTicker":
            assert not signed
            return dict(symbol=args["symbol"],bidPrice="100",askPrice="100")
        if endpoint == "/papi/v1/um/algo/algoOrder":
            assert signed
            return self.algo_history[str(args["algoId"])]
        if endpoint.endswith("positionRisk"):
            symbol = args["symbol"]
            return [dict(symbol=symbol, positionSide="BOTH", positionAmt=str(self.positions.get(symbol, 0)))]
        if endpoint.endswith("openOrders"):
            return [row for row in self.regular if row["symbol"] == args["symbol"]]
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
                       limits=account_policy().model_dump())
        catalog = {s:dict(id=s, symbol=s, market="CRYPTO", venue="binance", kind="PERPETUAL",
                          settlement="USDT", currency="USDT", multiplier=1) for s in ["BTCUSDT", "ETHUSDT"]}
        items = [dict(product=p, data=dict(bars=[dict(close_at=now, available_at=now, c=100)]),
                      fx=dict(quote_to_usd=1, observed_at=now),
                      trading_terms=dict(step_size="0.001", min_qty="0.001")) for p in catalog.values()]
        observation = dict(id="test", as_of=now, portfolio=account, instruments=items,
                           scope=dict(pool="pool", interval=900, products=list(catalog)))
        self.req = Dispatch(mode="formal", work="work", mandate="mandate", started=now_ms(), revision=1,
                            intent_protocol="position_v2",
                            targets=[dict(product="BTCUSDT", intent="open", weight="0.1", stop=96, exit="跌破")],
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
        if not self.j.previous(self.req.work):
            self.venue.positions = {row["venue_symbol"]: D(row["quantity"]) for row in self.account["positions"]}
        return ex.execute(11, self.req)

    def test_position_protocol_rejects_ambiguous_sizes_and_stages(self):
        data = self.req.model_dump()
        for fields in (
            dict(quantity="1"), dict(intent="open", weight=0.1), dict(intent="open", weight=True),
            dict(intent="open", weight="1e-2"), dict(intent="open", weight="0.0000000000001"),
            dict(intent="open", weight="0.1", quantity="1"), dict(intent="open", quantity=1),
            dict(intent="close", quantity="-0.000000000001"), dict(intent="close", weight="0"),
            dict(intent="protect", weight="0.1", stop=96), dict(intent="protect", quantity="1"),
            dict(intent="open", quantity="1", stages=["close", "open"]),
            dict(intent="reverse", quantity="1"), dict(intent="reverse", quantity="1", stages=["open", "close"]),
        ):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                Dispatch.model_validate(dict(data, targets=[dict(product="BTCUSDT", exit="exit", **fields)]))
        for fields in ({}, {"quantity": "-0.0000"}):
            target = Target(product="BTCUSDT", intent="close", exit="exit", **fields)
            self.assertEqual(target.quantity, "0")
        self.assertFalse(self.venue.sent)

    def test_unversioned_dispatch_is_lookup_only_and_does_not_change_history(self):
        self.enable()
        data = self.req.model_dump(exclude={"intent_protocol", "targets"})
        legacy = Dispatch(**data, targets=[dict(product="BTCUSDT", weight=0.1, stop=96, exit="stop")])
        assessment = ex.assess(legacy.snapshot, legacy)
        legacy.targets[0].max_risk = .02
        self.assertNotIn("intent_protocol", assessment)
        self.assertEqual(assessment["orders_sent"], 0)
        for version in (None, "position_v1", "position_v3"):
            with self.subTest(version=version):
                legacy.intent_protocol = version
                self.assertEqual(ex.execute(11, legacy)["reason"], "INTENT_PROTOCOL_REQUIRED")
                self.assertIsNone(self.j.previous(legacy.work))
        self.assertFalse(self.venue.sent)
        ex.capital.assert_not_called()
        with self.j.locked():
            self.j.reserve(legacy.work, legacy.mandate, [dict(client="prior", amount="1")])
        pending = self.j.previous(legacy.work)
        self.assertEqual(ex.execute(11, legacy), pending)
        self.assertEqual(self.run_order(), pending)
        self.assertNotIn("intent_protocol", pending)
        self.assertFalse(self.venue.sent)

    def test_stale_balance_keeps_frozen_effect_but_cannot_authorize_execution(self):
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1", position_side="BOTH", mark_price=100)]
        self.account["balance_observed_at"] = 1
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        risk = ex.assess(self.req.snapshot, self.req)
        self.assertIn("CAPITAL_STALE", risk["missing"])
        self.assertIsNone(risk["valid_until"])
        self.assertEqual(risk["status"], "INSUFFICIENT_DATA")
        self.assertEqual(risk["adjustments"][0]["effect"], "close")
        self.assertEqual(risk["orders_sent"], 0)

    def test_wrong_effect_is_reconsidered_before_stop_or_cash_and_never_sent(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1", position_side="BOTH", mark_price=100)]
        for intent, quantity, effect in (
            ("open", "1", "reverse"), ("increase", "1", "reverse"), ("reduce", "1", "reverse"),
            ("reduce", "0", "close"), ("reduce", "-1.001", "increase"), ("protect", "-0.9", "reduce"),
            ("increase", "-1", "protect"), ("reverse", "-2", "increase"),
        ):
            with self.subTest(intent=intent, quantity=quantity):
                self.req.targets = [Target(product="BTCUSDT", intent=intent, quantity=quantity, stop=104,
                    stages=["close", "open"] if intent == "reverse" else None, exit="exit")]
                risk = ex.assess(self.req.snapshot, self.req)
                self.assertEqual(risk["status"], "RECONSIDER")
                self.assertEqual(risk["adjustments"][0]["effect"], effect)
                self.assertIn("INTENT_POSITION_MISMATCH", risk["conflicts"])
                self.assertNotIn("LOSS_BOUND_OR_EXIT_MISSING", risk["blockers"])
                self.assertEqual(self.run_order()["reason"], "INTENT_POSITION_MISMATCH")
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        self.req.targets[0].quantity = "1"  # Recheck even an already parsed, subsequently altered request.
        for stop in (None, 96):
            self.req.targets[0].stop = stop
            self.assertEqual(self.run_order()["reason"], "INTENT_CLOSE_NONZERO")
        self.assertFalse(self.venue.sent)
        self.assertIsNone(self.j.previous("work"))

    def test_exact_effect_needs_no_quote_and_snapshot_tick_is_binding(self):
        item = self.req.snapshot["instruments"][0]
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1", position_side="BOTH", mark_price=100)]
        target = Target(product="BTCUSDT", intent="reduce", quantity="1", exit="exit")
        self.req.targets = [target]
        with patch.dict(item["data"], bars=[]):
            assessment = ex.assess(self.req.snapshot, self.req)
            self.assertEqual(assessment["adjustments"][0]["effect"], "reverse")
            self.assertIn("INTENT_POSITION_MISMATCH", assessment["conflicts"])
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="-1", stop=104.001, exit="exit")]
        with patch.dict(item["trading_terms"], tick_size="0.01"):
            self.assertIn("INTENT_PRICE_PRECISION", ex.assess(self.req.snapshot, self.req)["conflicts"])
        self.assertFalse(self.venue.sent)

    def test_weight_is_bound_to_frozen_basis_and_exact_lot(self):
        self.enable()
        target = self.req.targets[0]
        item = self.req.snapshot["instruments"][0]
        risk = ex.assess(self.req.snapshot, self.req)
        self.assertEqual((risk["intent_protocol"], risk["orders_sent"]), ("position_v2", 0))
        self.assertEqual(risk["adjustments"][0]["target_quantity"], "1")
        with patch.dict(item["fx"], quote_to_usd="0.8"), patch.dict(item["product"], multiplier="2"):
            row = ex.assess(self.req.snapshot, self.req)["adjustments"][0]
            self.assertEqual(row["target_quantity"], "0.625")
        with patch.dict(item["data"]["bars"][0], c=99):
            self.assertIn("INTENT_WEIGHT_INEXACT", ex.assess(self.req.snapshot, self.req)["conflicts"])
        with patch.dict(item, trading_terms={}):
            self.assertIn("INTENT_WEIGHT_STEP_REQUIRED", ex.assess(self.req.snapshot, self.req)["conflicts"])
        for weight in ("0.10001", "0.000000000001"):
            with self.subTest(weight=weight), patch.object(target, "weight", weight):
                self.assertEqual(self.run_order()["reason"], "INTENT_LOT_MISMATCH")
        ex.capital.return_value = dict(self.account, venue_reported_equity="1000.0001")
        self.assertEqual(self.run_order()["reason"], "CAPITAL_CHANGED")
        ex.capital.return_value = self.account
        with patch.dict(item["trading_terms"], step_size="0.0001"), patch.object(target, "weight", "0.10001"):
            self.assertEqual(self.run_order()["reason"], "INTENT_LOT_MISMATCH")
        self.assertFalse(self.venue.sent)

    def test_protection_requires_real_change_and_never_widens_on_same_direction(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", side="SELL", order_type="STOP_MARKET",
            reduce_only=True, close_position=False, trigger_price="96", quantity="1")]
        for intent, quantity, stop, reason in (
            ("protect", "1", 96, "INTENT_PROTECTION_UNCHANGED"),
            ("protect", "1", 95, "INTENT_STOP_WIDENED"),
            ("increase", "1.1", 95, "INTENT_STOP_WIDENED"),
            ("reduce", "0.8", 95, "INTENT_STOP_WIDENED"),
            ("protect", "1", 96.001, "INTENT_PRICE_PRECISION"),
        ):
            with self.subTest(intent=intent, stop=stop):
                self.req.targets = [Target(product="BTCUSDT", intent=intent, quantity=quantity, stop=stop,
                                           exit="exit")]
                self.assertEqual(self.run_order()["reason"], reason)
        self.assertFalse(self.venue.sent)
        self.assertFalse(self.venue.protection)
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="exit")]
        result = self.run_order()
        self.assertEqual((result["status"], result["orders"][0]["phase"]), ("EXECUTED", "protect"))
        self.assertFalse(self.venue.sent)
        self.assertEqual(len(self.venue.protection), 1)

    def test_partial_close_keeps_tighter_managed_stop_even_when_a_manual_stop_is_looser(self):
        self.enable()
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        manual = dict(self.venue.protection[0], clientAlgoId="manual", algoId=902, triggerPrice="92")
        self.venue.protection.append(manual)
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", side="SELL", order_id=str(o["algoId"]),
            order_type="STOP_MARKET", reduce_only=True, close_position=False, trigger_price=o["triggerPrice"],
            quantity=o["quantity"]) for o in self.venue.protection]
        self.req.work = "partial-exit"
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        self.venue.failure = "partial"
        result = self.run_order()
        self.assertEqual(result["status"], "PARTIAL", result)
        self.assertIn(manual, self.venue.protection)
        self.assertEqual([(D(o["triggerPrice"]), D(o["quantity"])) for o in self.venue.protection if o != manual],
                         [(D(96), D("0.7"))])

    def reverse_request(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1", position_side="BOTH", mark_price=100)]
        self.req.targets = [Target(product="BTCUSDT", intent="reverse", stages=["close", "open"],
                                   quantity="1", stop=96, exit="stop")]
        ex.capital.side_effect = [self.account, dict(self.account, positions=[])]

    def test_reverse_requires_confirmed_close_before_revaluing_the_open(self):
        self.reverse_request()
        report = ex.assess(self.req.snapshot, self.req)
        result = self.run_order()
        self.assertEqual(result["status"], "EXECUTED", result)
        self.assertEqual(result["intent_protocol"], "position_v2")
        self.assertEqual([(p["intent"], p["phase"], p["state"]) for p in result["orders"]],
                         [("reverse", "close", "CLOSED"), ("reverse", "open", "PROTECTED")])
        self.assertEqual([p.get("reduceOnly") for p in self.venue.sent], ["true", None])
        self.assertEqual([p["side"] for p in self.venue.sent], ["BUY", "BUY"])
        self.assertEqual(ex.capital.call_count, 2)
        self.assertEqual(self.run_order(), result)
        self.assertEqual(report["orders_sent"], 0)
        self.assertEqual(report["execution"], "NO_SUBMISSION")
        self.assertEqual(len(self.venue.sent), 2)

    def test_reverse_does_not_reopen_after_partial_exit(self):
        self.reverse_request()
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", side="BUY", order_type="STOP_MARKET",
            reduce_only=True, close_position=False, trigger_price="104", quantity="1")]
        self.venue.failure = "partial"
        result = self.run_order()
        self.assertEqual((result["status"], result["reason"]), ("PARTIAL", "IOC_NOT_FULLY_FILLED"))
        self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        self.assertEqual(self.venue.protection[0]["quantity"], "0.7")
        self.assertEqual(D(self.venue.protection[0]["triggerPrice"]), 104)
        self.assertEqual(len(self.venue.sent), 1)

    def test_reverse_fee_gap_postpones_open_and_reconciliation_never_replays_it(self):
        self.reverse_request()
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            result = self.run_order()
        self.assertEqual((result["status"], result["reason"]), ("PARTIAL", "INTENT_REVERSE_CLOSE_UNCONFIRMED"))
        self.assertTrue(result["orders"][0]["feePending"])
        self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        ex.reconcile(11)
        self.assertNotIn("feePending", self.j.entries(self.req.work)[0])
        self.assertEqual(self.run_order(), result)
        self.assertEqual(len(self.venue.sent), 1)

    def test_reverse_refuses_a_contradictory_close_receipt(self):
        self.reverse_request()
        original = self.venue.order
        with patch.object(self.venue, "order", side_effect=lambda params: dict(original(params), status="REJECTED")):
            result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED", result)
        self.assertEqual(result["orders"][0]["state"], "UNKNOWN")
        self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        self.assertEqual(len(self.venue.sent), 1)

    def test_reverse_rejects_residual_position_order_or_changed_binding(self):
        self.reverse_request()
        for index, (fields, reason) in enumerate((
            (dict(positions=self.account["positions"]), "INTENT_REVERSE_NOT_FLAT"),
            (dict(orders=[dict(venue_symbol="BTCUSDT", reduce_only=True)]), "INTENT_REVERSE_RESIDUAL_ORDER"),
            (dict(execution_account_id=2), "RISK_OR_BINDING_CHANGED"),
            (dict(venue_reported_available="1"), "CASH_AFTER_COSTS"),
        )):
            with self.subTest(reason=reason):
                if not self.j.grant()["enabled"]:
                    self.enable()
                self.req.work = str(index)
                after = dict(self.account, positions=[])
                after.update(fields)
                ex.capital.side_effect = [self.account, after]
                result = self.run_order()
                expected = "TRIPPED" if reason == "INTENT_REVERSE_NOT_FLAT" else "PARTIAL"
                self.assertEqual((result["status"], result["reason"]), (expected, reason))
                self.assertEqual(result["orders"][1]["state"], "SKIPPED")
                self.assertEqual(len(self.venue.sent), index + 1)
                self.assertTrue(self.venue.sent[-1]["reduceOnly"])

    def test_reverse_revalidates_intent_and_expiry_after_close(self):
        self.reverse_request()
        for field, value, reason in (("intent", "open", "INTENT_POSITION_MISMATCH"),
                                     ("expires_at", 1, "INTENT_EXPIRED")):
            with self.subTest(field=field):
                self.req.work = field
                obj = self.req if field == "expires_at" else self.req.targets[0]
                previous = getattr(obj, field)
                def capital_read(*args):
                    if len(self.venue.sent) and self.venue.sent[-1]["newClientOrderId"] == ex.client_id(*self.j.key, field, 0):
                        setattr(obj, field, value)
                        return dict(self.account, positions=[])
                    return self.account
                ex.capital.side_effect = capital_read
                result = self.run_order()
                setattr(obj, field, previous)
                self.assertEqual((result["status"], result["reason"]), ("PARTIAL", reason))
                self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        self.assertEqual(len(self.venue.sent), 2)

    def test_ambiguous_positions_are_rejected_before_netting(self):
        self.enable()
        row = dict(venue_symbol="BTCUSDT", position_side="BOTH", quantity="1", mark_price=100)
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        for positions in ([row, row], [row, dict(row, quantity="-1")], [dict(row, position_side="SHORT")],
                          [dict(row, position_side="LONG")], [dict(row, venue="other")]):
            with self.subTest(positions=positions):
                self.account["positions"] = positions
                self.assertIn("INTENT_POSITION_AMBIGUOUS", ex.assess(self.req.snapshot, self.req)["conflicts"])
                self.assertEqual(self.run_order()["reason"], "INTENT_POSITION_AMBIGUOUS")
        self.assertFalse(self.venue.sent)

    def test_partial_stop_coverage_cannot_hide_a_tighter_stop(self):
        self.enable()
        for sign in (1, -1):
            self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity=str(sign), position_side="BOTH", mark_price=100)]
            tighter = dict(venue_symbol="BTCUSDT", side="SELL" if sign == 1 else "BUY", order_type="STOP_MARKET",
                reduce_only=True, close_position=False, quantity="0.3", trigger_price=str(100 - 3 * sign))
            looser = dict(tighter, quantity="1", trigger_price=str(100 - 5 * sign))
            for orders in ([tighter], [tighter, looser]):
                self.account["orders"] = orders
                for intent, size in (("protect", "1"), ("increase", "1.1"), ("reduce", "0.8")):
                    with self.subTest(side=sign, intent=intent, stops=len(orders)):
                        self.req.targets = [Target(product="BTCUSDT", intent=intent, quantity=str(sign * D(size)),
                                                   stop=100 - 4 * sign, exit="exit")]
                        self.assertEqual(self.run_order()["reason"], "INTENT_STOP_WIDENED")
        self.assertFalse(self.venue.sent)
        self.assertFalse(self.venue.protection)

    def managed_position(self):
        self.enable()
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        stop = self.venue.protection[0]
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", entry_price=100, mark_price=100)]
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", side="SELL", order_id=str(stop["algoId"]), order_scope="ALGO",
            order_type="STOP_MARKET", reduce_only=True, close_position=False, trigger_price=stop["triggerPrice"], quantity="1")]
        self.req.work = "next"
        return stop

    def test_confirmed_close_needs_signed_flat_read_before_retiring_old_protection(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        read = self.venue._request
        def stale_after_fill(method, path, params, signed):
            if path.endswith("positionRisk") and len(self.venue.sent) == 2:
                return [dict(symbol="BTCUSDT", positionSide="BOTH", positionAmt="-1")]
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=stale_after_fill):
            result = self.run_order()
            self.assertEqual(result["status"], "TRIPPED", result)
            self.assertFalse(self.j.grant()["enabled"])
            self.assertNotEqual(result["orders"][0]["state"], "CLOSED")
            self.assertEqual(self.venue.protection, [old])
            ex.reconcile(11)
            self.assertNotEqual(self.j.entries("next")[0]["state"], "CLOSED")
        self.assertEqual(self.run_order(), result)
        self.assertEqual(len(self.venue.sent), 2)

    def test_protect_rechecks_signed_size_after_replacement_before_old_stop_is_canceled(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        read = self.venue._request
        def changed_during_replace(method, path, params, signed):
            if path.endswith("positionRisk") and len(self.venue.protection) > 1:
                return [dict(symbol="BTCUSDT", positionSide="BOTH", positionAmt="-1")]
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=changed_during_replace):
            result = self.run_order()
            self.assertEqual(result["status"], "TRIPPED", result)
            self.assertIn(old, self.venue.protection)
            self.assertFalse(self.j.grant()["enabled"])
            ex.reconcile(11)
            self.assertEqual(self.j.entries("next")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertEqual(len(self.venue.sent), 1)

    def test_replacement_pins_ack_before_any_lookup_and_refuses_substitution(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, take_profit=110, exit="stop")]
        place = self.venue.place_stop_order
        def substituted_take(*args, **kwargs):
            ack = place(*args, **kwargs)
            if kwargs["order_type"] == "TAKE_PROFIT_MARKET":
                self.venue.protection[-1]["algoId"] = 99
            return ack
        with (patch.object(self.venue, "place_stop_order", side_effect=substituted_take) as send,
              patch.object(self.venue, "cancel_algo_order") as cancel):
            result = self.run_order()
            self.assertEqual(result["status"], "TRIPPED")
            self.assertEqual(self.j.entries("next")[0]["takeOrder"], "44")
            self.assertIn(old, self.venue.protection)
            self.assertEqual(self.run_order(), result)
            self.assertFalse(ex.reconcile(11)["ok"])
            self.assertEqual(self.j.entries("next")[0]["takeOrder"], "44")
            self.assertEqual(send.call_count, 2)
            cancel.assert_not_called()

    def test_contradictory_placement_ack_is_never_recovered_as_a_timeout(self):
        self.enable()
        place = self.venue.place_stop_order
        def contradictory(*args, **kwargs):
            ack = place(*args, **kwargs)
            return dict(ack, client_algo_id="other", algo_id=99)
        with patch.object(self.venue, "place_stop_order", side_effect=contradictory) as send:
            result = self.run_order()
            self.assertEqual(result["status"], "TRIPPED")
            self.assertFalse(ex.reconcile(11)["ok"])
            self.assertFalse(ex.reconcile(11)["ok"])
            self.assertFalse(self.j.grant()["enabled"])
            self.assertEqual(self.run_order(), result)
            send.assert_called_once()

    def test_partial_ack_requires_a_full_lookup_and_conflicting_echoes_fail(self):
        self.enable()
        place = self.venue.place_stop_order
        def partial(*args, **kwargs):
            ack = place(*args, **kwargs)
            return dict(algo_id=None, client_algo_id=ack["client_algo_id"], raw_response={})
        with patch.object(self.venue, "place_stop_order", side_effect=partial) as send:
            self.assertEqual(self.run_order()["status"], "EXECUTED")
            send.assert_called_once()
        plan = self.j.entries("work")[0]
        self.assertEqual(plan["stopOrder"], "42")
        raw = self.venue.protection[0]
        for change in (dict(algoId=43), dict(clientAlgoId="other"), dict(quantity=".5"),
                       dict(orderType="TAKE_PROFIT_MARKET"), dict(triggerPrice="98"), dict(side="BUY"),
                       dict(reduceOnly=False), dict(actualQty=".5"), dict(actualOrderId=12)):
            with self.subTest(change=change), self.assertRaises(ex.Refused):
                ex.placement_identity(dict(algo_id=42, client_algo_id=raw["clientAlgoId"],
                                           raw_response=dict(raw, **change)), plan, "stop")

    def test_protection_requires_exchange_trigger_basis_on_ack_and_all_reads(self):
        self.enable()
        place = self.venue.place_stop_order
        ack = place("BTCUSDT", "SELL", 1, 97, "cid")
        plan = dict(symbol="BTCUSDT", stop="97", stopQuantity="1", stopSide="SELL", stopClient="cid")
        for change in (dict(workingType="CONTRACT_PRICE"), dict(algoType="OTHER"), dict(priceProtect=True),
                       dict(working_type="CONTRACT_PRICE"), dict(type="TAKE_PROFIT_MARKET")):
            with self.subTest(change=change), self.assertRaises(ex.Refused):
                ex.placement_identity(dict(ack, raw_response=dict(ack["raw_response"], **change)), plan, "stop")
        for change in (dict(workingType="CONTRACT_PRICE"), dict(algoType="OTHER"), dict(priceProtect=True)):
            with self.subTest(change=change):
                self.assertFalse(ex.protection_terms_match(dict(ack["raw_response"], **change), plan, "stop"))

    def test_lost_ack_can_lookup_once_by_bound_client_algo_id(self):
        self.enable()
        self.venue.failure = "take_ack"
        self.req.targets[0].take_profit = 110
        with patch.object(self.venue, "get_open_algo_orders", return_value=[]):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        plan = self.j.entries("work")[0]
        self.assertNotIn("takeOrder", plan)
        row = self.venue.protection[1]
        self.venue.protection = self.venue.protection[:1]
        self.assertIsNotNone(self.j.protection_attempt(plan, "take"))
        self.venue.algo_history[str(row["algoId"])] = dict(row, algoStatus="FINISHED", actualQty="1",
                                                            actualOrderId="88")
        self.venue._request = lambda method, endpoint, args, signed: self.venue.algo_history[str(row["algoId"])] \
            if endpoint.endswith("algoOrder") and args.get("clientAlgoId") == row["clientAlgoId"] else Venue._request(self.venue, method, endpoint, args, signed)
        with patch.object(self.venue, "get_order", return_value=dict(symbol="BTCUSDT", orderId=row["algoId"],
                side="SELL", status="FILLED", executedQty="1", origQty="1", positionSide="BOTH", reduceOnly=True,
                closePosition=False)):
            self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["takeOrder"], "43")
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")

    def test_missing_attempt_cannot_guess_an_algo_by_client_or_symbol(self):
        self.enable()
        plan = dict(symbol="BTCUSDT", stop="97", stopQuantity="1", stopSide="SELL", stopClient="never")
        with self.assertRaises(ex.Refused):
            ex.recover_protection_ids(self.j, self.venue, plan, [])

    def test_after_restart_does_not_repause_or_increment_an_already_disabled_grant(self):
        self.enable()
        plan = dict(client="x", amount="100")
        with self.j.locked():
            self.j.reserve("work", "mandate", [plan])
            self.j.mark(plan, "SENDING")
            self.j.pause("already paused")
        before = self.j.grant()
        ex.after_restart(self.db, 11)
        self.assertEqual(self.j.grant(), before)
        self.assertEqual(self.j.entries("work")[0]["state"], "UNKNOWN")

    def test_journal_mark_rejects_cross_order_detail_and_scope(self):
        self.enable()
        first, second = dict(client="first", amount="1"), dict(client="second", amount="1")
        with self.j.locked():
            self.j.reserve("first", "mandate", [first])
            self.j.reserve("second", "mandate", [second])
            with self.assertRaises(ValueError):
                self.j.mark(dict(client="first", work="second"), "FILLED")
            with self.assertRaises(ValueError):
                self.j.mark(dict(client="second", work="first"), "FILLED")
            with self.assertRaises(ValueError):
                self.j.mark(dict(client="missing"), "FILLED")

    def test_mark_rejects_redirected_or_changed_source_even_in_same_work_and_millisecond(self):
        first, other = dict(client="a", amount="1"), dict(client="b", amount="1")
        with self.j.locked():
            self.j.reserve("pair", "mandate", [first, other])
            first["client"] = "b"
            with self.assertRaises(ValueError):
                self.j.mark(first, "FILLED")
            first["client"] = "a"
            self.db.execute("UPDATE orders SET detail=json_set(detail,'$.fresh',1) WHERE client='a'")
            with self.assertRaises(ValueError):
                self.j.mark(first, "FILLED")
        rows = self.j.entries("pair")
        self.assertEqual([r["state"] for r in rows], ["RESERVED", "RESERVED"])
        self.assertEqual(rows[0]["fresh"], 1)

    def test_corrupt_detail_does_not_redirect_writes_or_abort_unrelated_sweeps(self):
        self.managed_position()
        with self.j.locked():
            unrelated = dict(client="unrelated", amount="0", symbol="BTCUSDT")
            self.j.reserve("unrelated", "mandate", [unrelated])
            self.j.mark(unrelated, "CLOSED")
            self.j.finish("unrelated", "EXECUTED")
            self.db.execute("UPDATE orders SET detail=json_set(detail,'$.client','unrelated') WHERE work='work'")
            self.j.pause("paused")
        grant = self.j.grant()
        for detail in (None, "{"):
            if detail is not None:
                with self.j.locked():
                    self.db.execute("UPDATE orders SET detail=? WHERE work='work'", (detail,))
            with self.subTest(detail=detail), patch.object(self.venue, "get_open_algo_orders") as read:
                state = ex.reconcile(11)
                self.assertFalse(state["ok"])
                self.assertGreaterEqual(state["unresolved"], 1)
                self.assertEqual(self.j.entries("unrelated")[0]["state"], "CLOSED")
                self.assertEqual(self.j.grant(), grant)
                read.assert_not_called()

    def test_same_timestamp_new_evidence_survives_a_failed_read(self):
        self.managed_position()
        def concurrent_change(symbol):
            with self.j.locked():
                self.db.execute("UPDATE orders SET detail=json_set(detail,'$.newEvidence',1)")
            raise TimeoutError()
        with patch.object(self.venue, "get_open_algo_orders", side_effect=concurrent_change):
            self.assertFalse(ex.reconcile(11)["ok"])
        item = self.j.entries("work")[0]
        self.assertEqual((item["newEvidence"], item["state"]), (1, "PROTECTED"))

    def test_successful_venue_read_cannot_confirm_superseded_snapshot(self):
        self.managed_position()
        previous = self.j.grant()
        read = self.venue._request
        def concurrent_change(method, path, params, signed):
            if path.endswith("/positionRisk"):
                with self.j.locked():
                    self.db.execute("UPDATE orders SET detail=json_set(detail,'$.newEvidence',1)")
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=concurrent_change):
            result = ex.reconcile(11)
        self.assertEqual((result["ok"], result["checked"], result["unresolved"]), (False, 0, 1))
        self.assertEqual(self.j.entries("work")[0]["newEvidence"], 1)
        self.assertEqual(self.j.grant(), previous)
        self.assertTrue(ex.reconcile(11)["ok"])

    def test_reconcile_one_cannot_substitute_same_client_with_different_source(self):
        self.managed_position()
        row = dict(self.db.execute("SELECT o.*,i.mandate FROM orders o JOIN intents i USING(owner,pool,work)").fetchone())
        plan = self.j.load(row)
        for key, value in (("owner", 22), ("pool", "other"), ("work", "other"), ("state", "CLOSED"),
                           ("detail", "{}"), ("mandate", "other")):
            with self.subTest(key=key), patch.object(self.venue, "get_open_algo_orders") as lookup:
                with self.assertRaises(ex.Refused):
                    ex.reconcile_one(self.j, dict(row, **{key: value}), self.venue, plan=plan)
                lookup.assert_not_called()

    def test_corrupt_restart_intent_does_not_skip_a_different_pending_work(self):
        self.enable()
        with self.j.locked():
            for key in ("bad", "other"):
                plan = dict(client=key, amount="1", symbol="BTCUSDT")
                self.j.reserve(key, "mandate", [plan])
                self.j.mark(plan, "SENDING")
            self.db.execute("UPDATE orders SET detail=json_set(detail,'$.client','other') WHERE work='bad'")
            self.j.pause("manual")
        grant = self.j.grant()
        ex.after_restart(self.db, 11)
        self.assertEqual(self.j.previous("bad")["status"], "PENDING")
        self.assertEqual(self.j.previous("other")["status"], "TRIPPED")
        self.assertEqual(self.j.entries("other")[0]["state"], "UNKNOWN")
        self.assertEqual(self.j.grant(), grant)
        self.assertEqual([n["work"] for n in outstanding(11, [])], ["other"])

    def test_corrupt_prior_owner_or_pool_blocks_ioc_before_any_venue_write(self):
        self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        prior = self.j.entries("work")[0]
        for field, wrong in (("owner", 22), ("pool", "other"), ("work", None), ("state", None)):
            with self.subTest(field=field), self.j.locked():
                self.db.execute("UPDATE orders SET detail=? WHERE work='work'", (json.dumps(dict(prior, **{field: wrong})),))
            with (self.subTest(field=field), patch.object(self.venue, "submit_ioc") as post,
                  patch.object(self.venue, "cancel_algo_order") as cancel):
                self.assertEqual(self.run_order()["reason"], "PRIOR_ORDER_UNCONFIRMED")
                post.assert_not_called()
                cancel.assert_not_called()
                self.assertIsNone(self.j.previous("next"))

    def test_malformed_terminal_row_with_valid_client_is_counted_without_remote_access(self):
        self.enable()
        with self.j.locked():
            plan = dict(client="x", amount="0", symbol="BTCUSDT")
            self.j.reserve("other", "mandate", [plan])
            self.j.mark(plan, "CLOSED")
            self.j.finish("other", "EXECUTED")
        before = self.j.grant()
        for field, wrong in (("owner", 22), ("pool", "other"), ("work", "wrong"), ("state", "PROTECTED"),
                             ("owner", None), ("pool", None), ("work", None), ("state", None)):
            with self.j.locked():
                self.db.execute("UPDATE orders SET detail=? WHERE work='other'", (json.dumps(dict(plan, **{field: wrong})),))
            ex.client_for.reset_mock()
            with self.subTest(field=field, value=wrong):
                self.assertEqual(ex.reconcile(11), dict(ok=False, scheduled=1, checked=0, unresolved=1,
                                                        pendingFees=0, remainingProtection=0))
                ex.client_for.assert_not_called()
                self.assertEqual(self.j.grant(), before)

    def test_unknown_state_matching_its_detail_is_still_unresolved_and_blocks_dispatch(self):
        self.managed_position()
        with self.j.locked():
            self.db.execute("UPDATE orders SET state='OTHER',detail=json_set(detail,'$.state','OTHER')")
        ex.client_for.reset_mock()
        self.assertEqual(ex.reconcile(11)["unresolved"], 1)
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        self.assertEqual(self.run_order()["reason"], "PRIOR_ORDER_UNCONFIRMED")
        ex.client_for.assert_not_called()

    def test_duplicate_symbol_cannot_hide_prior_order_before_replacement(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        with self.j.locked():
            original = self.db.execute("SELECT detail FROM orders WHERE work='work'").fetchone()[0]
            self.db.execute("UPDATE orders SET detail=?", ('{"symbol":"ETHUSDT",' + original[1:],))
        with (patch.object(self.venue, "place_stop_order") as post, patch.object(self.venue, "submit_ioc") as send,
              patch.object(self.venue, "cancel_algo_order") as cancel):
            self.assertEqual(self.run_order()["reason"], "PRIOR_ORDER_UNCONFIRMED")
            self.assertIsNone(self.j.previous("next"))
            self.assertEqual(self.venue.protection, [old])
            post.assert_not_called()
            send.assert_not_called()
            cancel.assert_not_called()

    def test_ambiguous_json_never_reaches_order_lookup_or_settlement(self):
        original = self.managed_position()
        self.finish_leg(original, 88)
        self.venue.positions["BTCUSDT"] = D(0)
        source = self.db.execute("SELECT detail FROM orders WHERE work='work'").fetchone()[0]
        grant = self.j.grant()
        cases = [
            '{"client":"wrong",' + source[1:],
            '{"symbol":"ETHUSDT",' + source[1:],
            r'{"\u0063lient":"wrong",' + source[1:],
            r'{"extra":[{"price":1,"pr\u0069ce":2}],' + source[1:],
            r'{"extra":["\ud800"],' + source[1:],
            '{"extra":' + '[' * 600 + '0' + ']' * 600 + ',' + source[1:],
            source.replace('"stopQuantity": ' + json.dumps(json.loads(source)["stopQuantity"]),
                           '"stopQuantity": 1.0000000000000001'),
            source.replace('"symbol": "BTCUSDT"', '"symbol": ["BTCUSDT"]', 1),
            source.replace('"symbol": "BTCUSDT"', '"symbol": null', 1),
            source.replace('"symbol": "BTCUSDT", ', '', 1),
            *['{"extra":' + n + ',' + source[1:]
              for n in ("NaN", "Infinity", "-Infinity", "1e10000", "-1e10000", "1e-10000")],
            "{", "[1]", "null",
        ]
        for index, malformed in enumerate(cases):
            with self.j.locked():
                self.db.execute("UPDATE orders SET detail=? WHERE work='work'", (malformed,))
            ex.client_for.reset_mock()
            with self.subTest(index=index):
                with self.assertRaises(ValueError):
                    self.j.entries("work")
                result = self.linked_sweep()
                self.assertEqual((result["ok"], result["checked"], result["unresolved"]), (False, 0, 1))
                ex.client_for.assert_not_called()
                self.assertFalse(self.close_notices())
                self.assertEqual(self.j.grant(), grant)
        with self.j.locked():
            self.db.execute("UPDATE orders SET detail=? WHERE work='work'", (source,))
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("work", "STOPPED")])

    def test_escaped_symbol_field_still_selects_the_original_protection(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        with self.j.locked():
            original = self.db.execute("SELECT detail FROM orders WHERE work='work'").fetchone()[0]
            self.db.execute("UPDATE orders SET detail=?", (original.replace('"symbol"', r'"symb\u006fl"', 1),))
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertNotIn(old, self.venue.protection)
        self.assertEqual(len(self.venue.protection), 1)
        self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")

    def test_duplicate_intent_status_cannot_allow_a_new_dispatch_or_settlement(self):
        old = self.managed_position()
        self.finish_leg(old, 88)
        self.venue.positions["BTCUSDT"] = D(0)
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        with self.j.locked():
            self.db.execute("""UPDATE intents SET result='{"status":"PENDING","status":"EXECUTED"}'""")
        ex.client_for.reset_mock()
        self.assertEqual(self.run_order()["reason"], "PRIOR_ORDER_UNCONFIRMED")
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())
        ex.client_for.assert_not_called()
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")

    def test_malformed_detail_cannot_abort_independent_sweep(self):
        self.managed_position()
        with self.j.locked():
            broken = dict(client="broken", amount="0", symbol="ETHUSDT")
            self.j.reserve("other", "mandate", [broken])
            self.j.mark(broken, "CLOSED")
            self.j.finish("other", "EXECUTED")
        for malformed in ('{"client":"broken","feePending":1,"feePending":0}', "{", '{"client":"broken","x":1e999}', b"\xff"):
            with self.j.locked():
                self.db.execute("UPDATE orders SET detail=CAST(? AS TEXT) WHERE work='other'", (malformed,))
            with self.subTest(detail=malformed), patch.object(self.venue, "get_open_algo_orders",
                    wraps=self.venue.get_open_algo_orders) as read:
                result = ex.reconcile(11)
                self.assertEqual((result["ok"], result["scheduled"], result["checked"], result["unresolved"]),
                                 (False, 2, 1, 1))
                read.assert_called_once_with("BTCUSDT")
                self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        with self.j.locked():
            self.db.execute("UPDATE intents SET result=CAST(X'FF' AS TEXT) WHERE work='other'")
        result = ex.reconcile(11)
        self.assertEqual((result["ok"], result["checked"], result["unresolved"]), (False, 1, 2))

    def test_corrupt_history_blocks_reauthorization_but_never_blocks_pause(self):
        from investment import authorization as auth
        self.managed_position()
        with self.j.locked():
            self.db.execute("UPDATE orders SET detail=CAST(X'FF' AS TEXT)")
        self.assertEqual(controls(11, Control(action="pause", pool="pool")), {"paused": ["pool"]})
        paused = self.j.grant()
        with (patch.object(auth, "read_engine"), patch.object(auth, "_group", return_value={"id": "pool"}),
              patch.object(auth, "account_limits", return_value=self.account["limits"]),
              patch.object(auth, "binding", return_value=({}, "binding")),
              patch.object(auth, "permission", return_value={"canTrade": True, "oneWay": True})):
            request = Control(action="save", pool="pool", enabled=True, revision=paused["revision"], confirmed=True)
            self.assertIn("error", controls(11, request))
        self.assertEqual(self.j.grant(), paused)

    def test_invalid_json_cannot_enter_reserved_or_updated_order(self):
        with self.j.locked():
            plan = dict(client="x", amount="0", symbol="BTCUSDT")
            self.j.reserve("first", "mandate", [plan])
        for index, invalid in enumerate((float("nan"), float("inf"), {1: "x", "1": "y"})):
            with self.subTest(invalid=invalid):
                work = f"invalid-{index}"
                with self.assertRaises(ValueError), self.j.locked():
                    self.j.reserve(work, "mandate", [dict(client=work, amount="0", extra=invalid)])
                self.assertIsNone(self.j.previous(work))
                with self.assertRaises(ValueError), self.j.locked():
                    plan["extra"] = invalid
                    self.j.mark(plan, "SENDING")
                self.assertNotIn("extra", self.j.entries("first")[0])

    def test_reserved_order_cannot_be_reused_after_it_left_reserved(self):
        self.enable()
        plan = dict(client="prior", amount="1", symbol="BTCUSDT", reduce=True, before="0", params={})
        with self.j.locked():
            self.j.reserve("prior", "mandate", [plan], binding="binding")
            self.j.mark(plan, "SENDING")
        with patch.object(self.venue, "submit_ioc") as post, self.assertRaises(ValueError):
            ex.send(self.j, self.venue, plan, lambda: None, {})
        post.assert_not_called()
        self.assertEqual(self.j.entries("prior")[0]["state"], "SENDING")

    def test_corrupt_sibling_never_targets_another_order_or_allows_a_new_entry(self):
        sibling = self.recorded_sibling()
        self.venue.protection = [sibling]
        with self.j.locked():
            self.db.execute("UPDATE orders SET detail=json_set(detail,'$.client','other') WHERE work='prior'")
        with patch.object(self.venue, "cancel_algo_order") as cancel:
            self.assertNotEqual(self.run_order()["status"], "EXECUTED")
            self.assertFalse(self.venue.sent)
            cancel.assert_not_called()

    def test_local_refusal_and_unattempted_second_leg_create_no_attempt(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        with patch.object(self.venue, "place_stop_order", side_effect=ex.Refused("GRANT_CHANGED")) as send:
            self.assertEqual(self.run_order()["status"], "TRIPPED")
            send.assert_called_once()
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_attempts").fetchone()[0], 0)
        original = self.j.entries("work")[0]
        self.venue.place_stop_order("BTCUSDT", "SELL", 1, 96, original["stopClient"])
        self.venue.place_stop_order("BTCUSDT", "SELL", 1, 110, original["takeClient"], "TAKE_PROFIT_MARKET")
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertNotIn("stopOrder", self.j.entries("work")[0])
        self.assertNotIn("takeOrder", self.j.entries("work")[0])

    def test_failed_placement_cannot_recover_from_matching_open_without_attempt(self):
        self.enable()
        with patch.object(self.venue, "place_stop_order", side_effect=ValueError("local validation")):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        plan = self.j.entries("work")[0]
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_attempts").fetchone()[0], 0)
        self.venue.place_stop_order("BTCUSDT", "SELL", 1, 96, plan["stopClient"])
        with patch.object(self.venue, "place_stop_order") as post:
            self.assertFalse(ex.reconcile(11)["ok"])
            self.assertNotIn("stopOrder", self.j.entries("work")[0])
            post.assert_not_called()

    def assert_no_attempt_after_failure(self, error):
        self.enable()
        with patch.object(self.venue, "place_stop_order", side_effect=error):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_attempts").fetchone()[0], 0)
        plan = self.j.entries("work")[0]
        self.venue.place_stop_order("BTCUSDT", "SELL", 1, 96, plan["stopClient"])
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertNotIn("stopOrder", self.j.entries("work")[0])

    def test_invalid_url_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(http_errors.InvalidURL())

    def test_invalid_header_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(http_errors.InvalidHeader())

    def test_rejected_http_request_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(http_errors.HTTPError())

    def test_preflight_read_timeout_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(http_errors.ReadTimeout(
            request=Request("GET", BinanceTradingClient.MARKET_BASE_URL + "/fapi/v1/time").prepare()))

    def test_unattributed_timeout_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(TimeoutError())

    def test_wrong_protective_post_cannot_authorize_attempt_recovery(self):
        self.assert_no_attempt_after_failure(http_errors.ReadTimeout(request=Request(
            "POST", BinanceTradingClient.PORTFOLIO_BASE_URL + "/papi/v1/um/algo/order",
            data={"clientAlgoId": "other"}).prepare()))

    def test_unidentified_or_rejected_ack_cannot_authorize_attempt_recovery(self):
        self.enable()
        with patch.object(self.venue, "place_stop_order", return_value=dict(raw_response={"code": -2010})):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_attempts").fetchone()[0], 0)

    def test_recovered_id_is_not_pinned_after_attempt_or_binding_changes_during_lookup(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        self.venue.failure = "take_ack"
        with patch.object(self.venue, "get_open_algo_orders", return_value=[]):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        take = self.venue.protection.pop()
        saved = dict(self.db.execute("SELECT * FROM protection_attempts").fetchone())
        read = self.venue._request
        for field in ("terms_hash", "binding"):
            def changed(method, path, params, signed):
                if path.endswith("/algoOrder") and params.get("clientAlgoId") == take["clientAlgoId"]:
                    with self.j.locked():
                        self.db.execute("UPDATE protection_attempts SET terms_hash='changed'" if field == "terms_hash"
                                        else "UPDATE intent_bindings SET binding='changed'")
                    return take
                return read(method, path, params, signed)
            with self.subTest(field=field), patch.object(self.venue, "_request", side_effect=changed):
                self.assertFalse(ex.reconcile(11)["ok"])
                self.assertNotIn("takeOrder", self.j.entries("work")[0])
            with self.j.locked():
                self.db.execute("UPDATE protection_attempts SET terms_hash=?", (saved["terms_hash"],))
                self.db.execute("UPDATE intent_bindings SET binding='binding'")

    def test_original_attempt_does_not_transfer_if_both_account_bindings_change(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        self.venue.failure = "take_ack"
        with patch.object(self.venue, "get_open_algo_orders", return_value=[]):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        with self.j.locked():
            self.j.change(False, "other-binding", "manual")
            self.db.execute("UPDATE intent_bindings SET binding='other-binding'")
        ex.binding.return_value = ({}, "other-binding")
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertNotIn("takeOrder", self.j.entries("work")[0])

    def test_lost_ack_hidden_filled_leg_is_queried_by_attempt_once_then_by_pinned_id(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        self.venue.failure = "take_ack"
        with patch.object(self.venue, "get_open_algo_orders", return_value=[]):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        take = self.venue.protection.pop()
        self.venue.positions["BTCUSDT"] = D(0)
        original = dict(take, algoStatus="FINISHED", actualOrderId="88", actualQty="1")
        lookups = []
        request = self.venue._request
        def query(method, path, params, signed):
            if path.endswith("/algoOrder"):
                lookups.append(params)
                if "algoId" in params:
                    self.assertEqual(self.j.entries("work")[0]["takeOrder"], "43")
                return original
            if path.endswith("/userTrades") and str(params["orderId"]) == "88":
                return [dict(id=901, orderId=88, symbol="BTCUSDT", side="SELL", positionSide="BOTH", price="110",
                             realizedPnl="10", qty="1", commissionAsset="USDT", commission="0")]
            return request(method, path, params, signed)
        order = dict(orderId=88, symbol="BTCUSDT", side="SELL", positionSide="BOTH", reduceOnly=True,
                     status="FILLED", origQty="1", executedQty="1")
        with (patch.object(self.venue, "_request", side_effect=query), patch.object(self.venue, "get_order", return_value=order),
              patch.object(self.venue, "place_stop_order") as post):
            self.assertTrue(ex.reconcile(11)["ok"])
            self.assertTrue(ex.reconcile(11)["ok"])
            post.assert_not_called()
        self.assertEqual(lookups, [{"clientAlgoId": take["clientAlgoId"]}, {"algoId": "43"}])
        self.assertEqual(self.j.entries("work")[0]["state"], "TAKE_PROFIT")

    def test_replacement_refuses_bad_old_terms_before_any_new_protection_post(self):
        stop = self.managed_position()
        stop["workingType"] = "CONTRACT_PRICE"
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        with patch.object(self.venue, "place_stop_order") as post, patch.object(self.venue, "cancel_algo_order") as cancel:
            self.assertEqual(self.run_order()["status"], "TRIPPED")
            post.assert_not_called()
            cancel.assert_not_called()

    def test_missing_old_proof_prevents_replacement_post_or_retirement(self):
        old = self.managed_position()
        self.venue.protection.clear()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        self.venue.algo_history[str(old["algoId"])] = dict(old, algoStatus="EXPIRED", actualQty=".1")
        with (patch.object(self.venue, "place_stop_order") as post,
              patch.object(self.venue, "cancel_algo_order") as cancel):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
            post.assert_not_called()
            cancel.assert_not_called()
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_replacements").fetchone()[0], 0)

    def test_missing_original_id_cannot_be_retired_through_client_id_on_close(self):
        stop = self.managed_position()
        with self.j.locked():
            self.db.execute("UPDATE orders SET detail=json_remove(detail,'$.stopOrder')")
        self.venue.protection.clear()
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="close")]
        read = self.venue._request
        lookups = []
        def query(method, path, params, signed):
            if path.endswith("/algoOrder"):
                lookups.append(params)
                return dict(stop, algoStatus="CANCELED")
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=query):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertFalse(lookups)
        self.assertNotEqual(self.j.entries("work")[0]["state"], "REPLACED")

    def test_triggered_orphan_and_zero_flat_position_require_full_close_evidence(self):
        stop = self.managed_position()
        self.venue.protection.clear()
        self.venue.positions["BTCUSDT"] = D(0)
        self.venue.algo_history[str(stop["algoId"])] = dict(stop, algoStatus="FINISHED", actualOrderId="88", actualQty="1")
        with patch.object(self.venue, "get_order", return_value=dict(symbol="BTCUSDT", orderId="88", side="SELL",
                status="FILLED", executedQty="1", origQty="1", positionSide="BOTH", reduceOnly=True,
                closePosition=False)):
            with patch.object(self.venue, "_request", side_effect=TimeoutError()):
                self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")

    def test_lost_ack_pins_first_lookup_before_next_read_and_never_resubmits(self):
        self.enable()
        self.req.targets[0].take_profit = 112
        self.venue.failure = "take_ack"
        read = self.venue.get_open_algo_orders
        calls = []
        def change_after_first(symbol):
            rows = read(symbol)
            if len(rows) == 2:
                if calls:
                    rows[1]["algoId"] = 99
                calls.append(1)
            return rows
        with patch.object(self.venue, "get_open_algo_orders", side_effect=change_after_first):
            result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED")
        self.assertEqual(self.j.entries("work")[0]["takeOrder"], "43")
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.run_order(), result)
        self.assertEqual(len(self.venue.protection), 2)
        self.assertEqual(len(self.venue.sent), 1)

    def test_first_ack_survives_restart_during_second_placement(self):
        self.enable()
        self.req.targets[0].take_profit = 112
        place = self.venue.place_stop_order
        def interrupted(*args, **kwargs):
            ack = place(*args, **kwargs)
            if kwargs["order_type"] == "TAKE_PROFIT_MARKET":
                raise KeyboardInterrupt()
            return ack
        with patch.object(self.venue, "place_stop_order", side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            self.run_order()
        self.assertEqual(self.j.entries("work")[0]["stopOrder"], "42")
        self.venue.protection[0]["algoId"] = 99
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.j.entries("work")[0]["stopOrder"], "42")
        self.assertEqual(len(self.venue.protection), 2)

    def test_first_valid_lookup_during_recovery_is_durable_when_the_other_leg_is_missing(self):
        self.enable()
        self.req.targets[0].take_profit = 112
        place = self.venue.place_stop_order
        def partial(*args, **kwargs):
            place(*args, **kwargs)
            return dict(algo_id=None, client_algo_id=kwargs["client_algo_id"], raw_response={})
        with (patch.object(self.venue, "place_stop_order", side_effect=partial),
              patch.object(self.venue, "get_open_algo_orders", return_value=[])):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.venue.protection = self.venue.protection[:1]
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["stopOrder"], "42")
        self.venue.protection[0]["algoId"] = 99
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["stopOrder"], "42")

    def test_replacement_never_retires_old_protection_on_cancel_ack_alone(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, take_profit=110, exit="stop")]
        cancel = self.venue.cancel_algo_order
        def unverified_cancel(symbol, order_id):
            ack = cancel(symbol, order_id)
            del self.venue.algo_history[str(order_id)]["actualQty"]
            return ack
        with patch.object(self.venue, "cancel_algo_order", side_effect=unverified_cancel):
            result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED")
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        self.assertEqual(self.j.entries("next")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertFalse(self.j.grant()["enabled"])
        self.assertNotIn(old, self.venue.protection)
        self.assertEqual(len(self.venue.protection), 2)
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.venue.algo_history[str(old["algoId"])]["actualQty"] = "0"
        approved = self.j.grant()
        replacement = self.venue.protection.copy()
        link = dict(self.db.execute("SELECT * FROM protection_replacements").fetchone())
        self.assertEqual((link["owner"], link["pool"], link["old_work"], link["new_work"]), (11, "pool", "work", "next"))
        self.assertEqual(link["old_client"], self.j.entries("work")[0]["client"])
        self.assertEqual(link["new_client"], self.j.entries("next")[0]["client"])
        with (patch.object(self.venue, "place_stop_order") as place, patch.object(self.venue, "cancel_algo_order") as cancel,
              patch.object(self.venue, "submit_ioc") as submit):
            for orders in (replacement[:1], [replacement[0], dict(replacement[1], clientAlgoId="manual")],
                           [*replacement, replacement[0]], [dict(replacement[0], algoId=92), replacement[1]]):
                with self.subTest(orders=orders):
                    self.venue.protection = orders
                    self.assertFalse(ex.reconcile(11)["ok"])
                    self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
            self.venue.protection = replacement
            for amount in (D("-.5"), D("-1"), D(".5"), D("0")):
                with self.subTest(amount=amount):
                    self.venue.positions["BTCUSDT"] = amount
                    self.assertFalse(ex.reconcile(11)["ok"])
                    self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
            self.venue.positions["BTCUSDT"] = D("1")
            for field in ("old_work", "new_work", "new_client", "terms_hash"):
                with self.subTest(field=field):
                    with self.j.locked():
                        self.db.execute(f"UPDATE protection_replacements SET {field}='other'")
                    self.assertFalse(ex.reconcile(11)["ok"])
                    self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
                    with self.j.locked():
                        self.db.execute(f"UPDATE protection_replacements SET {field}=?", (link[field],))
            for work in ("work", "next"):
                with self.subTest(work=work):
                    with self.j.locked():
                        self.db.execute("UPDATE intent_bindings SET binding='other' WHERE work=?", (work,))
                    self.assertFalse(ex.reconcile(11)["ok"])
                    self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
                    with self.j.locked():
                        self.db.execute("UPDATE intent_bindings SET binding='binding' WHERE work=?", (work,))
            read = self.venue._request
            def changed_after_original(method, path, params, signed):
                if path.endswith("/algoOrder"):
                    self.venue.protection = replacement[:1]
                return read(method, path, params, signed)
            with patch.object(self.venue, "_request", side_effect=changed_after_original):
                self.assertFalse(ex.reconcile(11)["ok"])
                self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
            self.venue.protection = replacement
            before = len(outstanding(11, []))
            self.assertTrue(ex.reconcile(11)["ok"])
            self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")
            self.assertEqual(self.j.entries("next")[0]["state"], "REPLACEMENT")
            events = outstanding(11, [])
            self.assertGreater(len(events), before)
            self.assertTrue(ex.reconcile(11)["ok"])
            self.assertEqual(outstanding(11, []), events)
            self.assertNotIn("binding", str(events))
            self.assertNotIn(link["terms_hash"], str(events))
            self.assertEqual(dict(self.db.execute("SELECT * FROM protection_replacements").fetchone()), link)
            self.assertEqual(self.j.grant(), approved)
            self.assertEqual(self.run_order(), result)
            place.assert_not_called()
            submit.assert_not_called()
            cancel.assert_not_called()

    def test_interrupted_pair_retirement_requires_both_original_terminal_reads(self):
        self.req.targets[0].take_profit = 110
        old = self.managed_position()
        take = self.venue.protection[1]
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, take_profit=111, exit="stop")]
        read = self.venue._request
        def lost_stop_proof(method, path, params, signed):
            if path.endswith("/algoOrder") and str(params["algoId"]) == str(old["algoId"]):
                raise TimeoutError()
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=lost_stop_proof):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertEqual(len(self.venue.algo_history), 2)
        grant = self.j.grant()
        with patch.object(self.venue, "cancel_algo_order") as cancel:
            original_take = self.venue.algo_history[str(take["algoId"])]
            for change in (dict(actualQty=".1"), dict(actualOrderId=88), dict(clientAlgoId="other"), dict(algoStatus="NEW")):
                with self.subTest(change=change), patch.dict(original_take, change):
                    self.assertFalse(ex.reconcile(11)["ok"])
                    self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
            self.assertTrue(ex.reconcile(11)["ok"])
            self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")
            self.assertEqual(self.j.grant(), grant)
            cancel.assert_not_called()

    def interrupted_replacement(self, *, increase=False, pair=False):
        if pair:
            self.req.targets[0].take_profit = 110
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="increase" if increase else "protect",
                                   quantity="1.2" if increase else "1", stop=97, take_profit=111 if pair else None,
                                   exit="stop")]
        read = self.venue._request
        def delayed(method, path, params, signed):
            if path.endswith("/algoOrder") and str(params["algoId"]) == str(old["algoId"]):
                raise TimeoutError()
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=delayed):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_replacements").fetchone()[0], 1)
        self.venue.positions["BTCUSDT"] = D(0)
        return self.venue.algo_history[str(old["algoId"])], self.venue.protection[0]

    def finish_leg(self, order, actual):
        if order in self.venue.protection:
            self.venue.protection.remove(order)
        self.venue.algo_history[str(order["algoId"])] = dict(order, algoStatus="FINISHED",
                                                            actualOrderId=str(actual), actualQty=order["quantity"])

    def linked_sweep(self):
        read = self.venue._request
        def fill(symbol, order_id):
            leg = next(o for o in self.venue.algo_history.values() if str(o["actualOrderId"]) == str(order_id))
            return dict(orderId=order_id, symbol=symbol, side=leg["side"], positionSide="BOTH", reduceOnly=True,
                        status="FILLED", origQty=leg["quantity"], executedQty=leg["quantity"])
        def query(method, path, params, signed):
            self.assertEqual(method, "GET")
            if path.endswith("/userTrades") and int(params["orderId"]) >= 80:
                close = fill(params["symbol"], params["orderId"])
                return [dict(id=901, orderId=params["orderId"], symbol=params["symbol"], side=close["side"],
                             positionSide="BOTH", price="97", realizedPnl="0", qty=close["origQty"],
                             commissionAsset="USDT", commission="0")]
            return read(method, path, params, signed)
        with (patch.object(self.venue, "_request", side_effect=query), patch.object(self.venue, "get_order", side_effect=fill),
              patch.object(self.venue, "place_stop_order") as post, patch.object(self.venue, "cancel_algo_order") as cancel):
            result = ex.reconcile(11)
            post.assert_not_called()
            cancel.assert_not_called()
        return result

    def close_notices(self):
        return [(n["work"], n["result"]["status"]) for n in outstanding(11, [])
                if n["result"]["status"] in ("STOPPED", "TAKE_PROFIT")]

    def test_old_fill_survives_link_resolution_and_preserves_new_sibling(self):
        old, _ = self.interrupted_replacement()
        self.finish_leg(old, 88)
        grant = self.j.grant()
        before = len(outstanding(11, []))
        result = self.linked_sweep()
        self.assertTrue(result["ok"])
        self.assertEqual(result["remainingProtection"], 1)
        self.assertEqual(self.j.entries("work")[0]["state"], "STOPPED")
        self.assertEqual(self.j.entries("next")[0]["remainingProtection"], "stop")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("work", "STOPPED")])
        self.assertEqual(len(outstanding(11, [])), before + 1)
        self.assertEqual(self.j.grant(), grant)

    def assert_prelinked_recovery(self, failure):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        place, opened, read = self.venue.place_stop_order, self.venue.get_open_algo_orders, self.venue._request
        links = []
        def check_link(*args, **kwargs):
            links.append(self.db.execute("SELECT * FROM protection_replacements").fetchone())
            return place(*args, **kwargs)
        def interrupted_open(symbol):
            if len(self.venue.protection) == 2:
                if failure == "interrupt":
                    raise KeyboardInterrupt()
                if failure == "open":
                    raise TimeoutError()
            return opened(symbol)
        def interrupted_position(method, path, params, signed):
            if failure == "position" and len(self.venue.protection) == 2 and path.endswith("positionRisk"):
                raise TimeoutError()
            return read(method, path, params, signed)
        with (patch.object(self.venue, "place_stop_order", side_effect=check_link) as post,
              patch.object(self.venue, "get_open_algo_orders", side_effect=interrupted_open),
              patch.object(self.venue, "_request", side_effect=interrupted_position),
              patch.object(self.venue, "cancel_algo_order") as cancel):
            if failure == "interrupt":
                with self.assertRaises(KeyboardInterrupt):
                    self.run_order()
            else:
                self.assertEqual(self.run_order()["status"], "TRIPPED")
            post.assert_called_once()
            cancel.assert_not_called()
        self.assertIsNotNone(links[0])
        self.assertEqual(links[0]["new_client"], self.j.entries("next")[0]["client"])
        self.assertEqual(self.j.entries("next")[0]["stopOrder"], "43")
        self.venue.positions["BTCUSDT"] = D(0)
        self.venue.protection.remove(old)
        self.finish_leg(self.venue.protection[0], 88)
        for _ in range(2):
            result = self.linked_sweep()
            self.assertFalse(result["ok"])
            self.assertEqual(result["unresolved"], 2)
            self.assertFalse(self.close_notices())
        self.venue.algo_history[str(old["algoId"])] = dict(old, algoStatus="CANCELED")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")
        self.assertEqual(self.close_notices(), [("next", "STOPPED")])
        self.assertFalse(self.j.grant()["enabled"])

    def test_prelinked_pair_survives_interruption_after_pin(self):
        self.assert_prelinked_recovery("interrupt")

    def test_prelinked_pair_survives_failed_open_recheck(self):
        self.assert_prelinked_recovery("open")

    def test_prelinked_pair_survives_failed_position_recheck(self):
        self.assert_prelinked_recovery("position")

    def test_interrupted_link_without_second_attempt_cannot_claim_even_a_matching_fill(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97,
                                   take_profit=111, exit="stop")]
        place = self.venue.place_stop_order
        def interrupted_second(*args, **kwargs):
            ack = place(*args, **kwargs)
            if kwargs["order_type"] == "TAKE_PROFIT_MARKET":
                raise KeyboardInterrupt()
            return ack
        with patch.object(self.venue, "place_stop_order", side_effect=interrupted_second), self.assertRaises(KeyboardInterrupt):
            self.run_order()
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_replacements").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_attempts").fetchone()[0], 0)
        self.venue.positions["BTCUSDT"] = D(0)
        self.finish_leg(old, 88)
        self.finish_leg(self.venue.protection[0], 89)
        for _ in range(2):
            self.assertFalse(self.linked_sweep()["ok"])
            self.assertFalse(self.close_notices())
            self.assertNotIn("takeOrder", self.j.entries("next")[0])

    def test_attempted_new_leg_recovery_pins_to_existing_link_before_joint_retirement(self):
        old = self.managed_position()
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97,
                                   take_profit=111, exit="stop")]
        self.venue.failure = "take_ack"
        opened = self.venue.get_open_algo_orders
        def unavailable_after_take(symbol):
            if len(self.venue.protection) == 3:
                raise TimeoutError()
            return opened(symbol)
        with patch.object(self.venue, "get_open_algo_orders", side_effect=unavailable_after_take):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        before = self.db.execute("SELECT terms_hash FROM protection_replacements").fetchone()[0]
        self.assertNotIn("takeOrder", self.j.entries("next")[0])
        self.venue.protection.remove(old)
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertEqual(self.j.entries("next")[0]["takeOrder"], "44")
        self.assertNotEqual(self.db.execute("SELECT terms_hash FROM protection_replacements").fetchone()[0], before)
        self.assertNotEqual(self.j.entries("work")[0]["state"], "REPLACED")
        self.venue.algo_history[str(old["algoId"])] = dict(old, algoStatus="EXPIRED")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")
        self.assertEqual(self.j.entries("next")[0]["state"], "REPLACEMENT")
        self.assertFalse(self.close_notices())

    def test_wrong_existing_companion_cannot_be_charged_or_marked_or_release_real_fill(self):
        old, new = self.interrupted_replacement()
        self.finish_leg(new, 88)
        del old["actualQty"]
        other = dict(self.j.entries("work")[0], client="unrelated", symbol="ETHUSDT", feePending=True,
                     stopClient="unrelateds", stopOrder="101")
        with self.j.locked():
            self.db.execute("""INSERT INTO orders SELECT owner,pool,'next','unrelated',day,amount,state,?,updated
                             FROM orders WHERE work='work'""", (json.dumps(other),))
            self.db.execute("UPDATE protection_replacements SET new_client='unrelated'")
        before = [tuple(row) for row in self.db.execute("SELECT * FROM orders ORDER BY client")]
        start = len(outstanding(11, []))
        ex.client_for.reset_mock()
        for _ in range(2):
            result = self.linked_sweep()
            self.assertFalse(result["ok"])
            self.assertEqual(result["pendingFees"], 1)
            self.assertFalse(self.close_notices())
            self.assertEqual([tuple(row) for row in self.db.execute("SELECT * FROM orders ORDER BY client")], before)
            self.assertEqual(len(outstanding(11, [])), start)
        ex.client_for.assert_not_called()

    def test_wrong_retired_original_cannot_hide_link_or_release_real_fill(self):
        old, new = self.interrupted_replacement()
        self.finish_leg(new, 88)
        del old["actualQty"]
        initial = self.j.entries("work")[0]
        other = dict(initial, client="retired", symbol="ETHUSDT", product="ETHUSDT", state="REPLACED",
                     stopClient="retireds", stopOrder="101")
        with self.j.locked():
            self.db.execute("""INSERT INTO orders SELECT owner,pool,work,'retired',day,amount,'REPLACED',?,updated
                             FROM orders WHERE work='work'""", (json.dumps(other),))
            self.db.execute("UPDATE protection_replacements SET old_client='retired'")
        before = [tuple(row) for row in self.db.execute("SELECT * FROM orders ORDER BY client")]
        start = len(outstanding(11, []))
        ex.client_for.reset_mock()
        for _ in range(2):
            self.assertFalse(self.linked_sweep()["ok"])
            self.assertFalse(self.close_notices())
            self.assertEqual([tuple(row) for row in self.db.execute("SELECT * FROM orders ORDER BY client")], before)
            self.assertEqual(len(outstanding(11, [])), start)
        ex.client_for.assert_not_called()
        with self.j.locked():
            self.db.execute("UPDATE protection_replacements SET old_client=?", (initial["client"],))
        old["actualQty"] = "0"
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("next", "STOPPED")])

    def test_legitimate_sequential_retirements_remain_historical(self):
        self.managed_position()
        for number, stop in enumerate((96.5, 97, 97.5)):
            self.req.work = f"protect-{number}"
            self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=stop, exit="stop")]
            result = self.run_order()
            self.assertEqual(result["status"], "EXECUTED", result)
            current, = self.venue.protection
            self.account["orders"][0].update(order_id=str(current["algoId"]), trigger_price=current["triggerPrice"])
            self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.db.execute("SELECT count(*) FROM protection_replacements").fetchone()[0], 3)
        self.finish_leg(current, 88)
        self.venue.positions["BTCUSDT"] = D(0)
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("protect-2", "STOPPED")])
        self.assertEqual([self.j.entries(w)[0]["state"] for w in ("work", "protect-0", "protect-1", "protect-2")],
                         ["REPLACED", "REPLACEMENT_DONE", "REPLACEMENT_DONE", "STOPPED"])

    def test_linked_close_and_both_states_roll_back_when_receipt_write_fails(self):
        _, new = self.interrupted_replacement()
        self.finish_leg(new, 88)
        notify = Journal.notify
        def fail_terminal(journal, work, mandate, result):
            if result["status"] == "STOPPED":
                raise ValueError("interrupted")
            return notify(journal, work, mandate, result)
        with patch.object(Journal, "notify", fail_terminal):
            self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())
        self.assertNotEqual(self.j.entries("work")[0]["state"], "REPLACED")
        self.assertNotEqual(self.j.entries("next")[0]["state"], "STOPPED")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("next", "STOPPED")])

    def test_legacy_protection_with_known_ids_changes_only_its_order_and_one_receipt(self):
        self.req.targets[0].take_profit = 110
        old = self.managed_position()
        with self.j.locked():
            plan = self.j.entries("work")[0]
            del plan["intent_protocol"]
            self.j.mark(plan, "PROTECTION_UNKNOWN")
            self.db.execute("DELETE FROM intent_bindings WHERE work='work'")
            self.j.pause("manual")
        self.finish_leg(old, 88)
        self.venue.positions["BTCUSDT"] = D(0)
        def history():
            return [[tuple(r) for r in self.db.execute("SELECT * FROM " + table)]
                    for table in ("grants", "intent_bindings", "intents", "protection_attempts", "protection_replacements")]
        before = history()
        count = len(outstanding(11, []))
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(history(), before)
        self.assertEqual(len(outstanding(11, [])), count+1)
        self.assertEqual(self.close_notices(), [("work", "STOPPED")])
        settled = self.j.entries("work")[0]
        self.assertEqual(set(settled) - set(plan), {"stopFill", "remainingProtection"})
        self.assertEqual(settled["remainingProtection"], "take")

    def test_entry_fee_settles_once_even_if_remaining_sibling_lookup_fails(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.finish_leg(self.venue.protection[0], 88)
        self.venue.positions["BTCUSDT"] = D(0)
        fee = ex.commission
        def delayed(client, symbol, order, quantity, **kwargs):
            if str(order) != "88":
                raise TimeoutError()
            return fee(client, symbol, order, quantity, **kwargs)
        with patch.object(ex, "commission", side_effect=delayed):
            self.assertEqual(self.linked_sweep()["pendingFees"], 1)
        self.venue.protection.clear()
        start = len(outstanding(11, []))
        for _ in range(2):
            sweep = self.linked_sweep()
            self.assertFalse(sweep["ok"])
            self.assertEqual((sweep["remainingProtection"], sweep["pendingFees"]), (1, 0))
        self.assertEqual(self.close_notices(), [("work", "STOPPED")])
        self.assertEqual([n["result"]["status"] for n in outstanding(11, [])[start:]], ["RECONCILED"])

    def test_stale_position_after_original_read_blocks_link_retirement(self):
        self.interrupted_replacement()
        self.venue.positions["BTCUSDT"] = D(1)
        read = self.venue._request
        def changed(method, path, params, signed):
            if path.endswith("/algoOrder"):
                self.venue.positions["BTCUSDT"] = D(-1)
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=changed):
            self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertFalse(self.close_notices())

    def test_new_fill_waits_for_old_and_settles_only_once_after_proof_arrives(self):
        old, new = self.interrupted_replacement(pair=True)
        self.finish_leg(new, 88)
        del old["actualQty"]
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())
        old["actualQty"] = "0"
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.j.entries("next")[0]["remainingProtection"], "take")
        self.assertEqual(self.j.entries("work")[0]["state"], "REPLACED")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("next", "STOPPED")])

    def test_bad_reverse_link_cannot_release_new_fill_for_independent_settlement(self):
        old, new = self.interrupted_replacement()
        self.finish_leg(new, 88)
        del old["actualQty"]
        with self.j.locked():
            self.db.execute("UPDATE protection_replacements SET new_client='wrong'")
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())

    def test_sibling_on_each_linked_order_is_preserved_under_its_original_work(self):
        old, new = self.interrupted_replacement(pair=True)
        self.finish_leg(new, 88)
        restored = next(row for row in self.venue.algo_history.values() if row["orderType"] == "TAKE_PROFIT_MARKET")
        self.venue.protection.append(dict(restored, algoStatus="NEW"))
        result = self.linked_sweep()
        self.assertTrue(result["ok"])
        self.assertEqual(result["remainingProtection"], 2)
        self.assertEqual(self.j.entries("work")[0]["remainingProtection"], "take")
        self.assertEqual(self.j.entries("next")[0]["remainingProtection"], "take")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.close_notices(), [("next", "STOPPED")])

    def test_contradictory_two_linked_closes_never_publish_either(self):
        old, new = self.interrupted_replacement()
        self.finish_leg(old, 88)
        self.finish_leg(new, 89)
        for _ in range(2):
            self.assertFalse(self.linked_sweep()["ok"])
            self.assertFalse(self.close_notices())

    def test_smaller_old_fill_cannot_prove_larger_replacement_closed(self):
        old, _ = self.interrupted_replacement(increase=True)
        self.finish_leg(old, 88)
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())

    def test_two_untracked_open_legs_stay_unresolved_until_one_proves_zero(self):
        old, new = self.interrupted_replacement(pair=True)
        self.finish_leg(old, 88)
        self.assertFalse(self.linked_sweep()["ok"])
        self.assertFalse(self.close_notices())
        self.venue.protection.remove(new)
        self.venue.algo_history[str(new["algoId"])] = dict(new, algoStatus="EXPIRED")
        self.assertTrue(self.linked_sweep()["ok"])
        self.assertEqual(self.j.entries("next")[0]["remainingProtection"], "take")
        self.assertEqual(self.close_notices(), [("work", "STOPPED")])

    def test_valid_entry_fees_survive_ack_conflict_and_emit_one_reconciled(self):
        self.enable()
        place = self.venue.place_stop_order
        with patch.object(self.venue, "place_stop_order", side_effect=lambda *a, **kw:
                          dict(place(*a, **kw), client_algo_id="wrong")):
            self.assertEqual(self.run_order()["status"], "TRIPPED")
        grant = self.j.grant()
        start = len(outstanding(11, []))
        for _ in range(2):
            result = ex.reconcile(11)
            self.assertFalse(result["ok"])
            self.assertEqual(result["pendingFees"], 0)
        self.assertEqual(self.j.entries("work")[0]["fees"], {"USDT": "0.04"})
        self.assertEqual([n["result"]["status"] for n in outstanding(11, [])[start:]], ["RECONCILED"])
        self.assertEqual(self.j.grant(), grant)

    def test_fee_update_does_not_suppress_the_trip_on_a_subsequent_failed_read(self):
        self.enable()
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.venue.protection.clear()
        with patch("investment.live_ledger.now_ms", return_value=now_ms()+1000):
            result = ex.reconcile(11)
        self.assertFalse(result["ok"])
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertEqual(result["pendingFees"], 0)
        self.assertEqual(sum(n["result"]["status"] == "TRIPPED" for n in outstanding(11, [])), 1)

    def test_failed_fee_notice_rolls_back_before_trip_and_fee_can_settle_later(self):
        self.enable()
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        original = self.j.entries("work")[0]
        start = len(outstanding(11, []))
        notify = Journal.notify
        def fail_fee_notice(journal, work, mandate, result):
            if result["status"] == "RECONCILED":
                raise ValueError("receipt failed")
            return notify(journal, work, mandate, result)
        with patch.object(Journal, "notify", fail_fee_notice):
            sweep = ex.reconcile(11)
        self.assertFalse(sweep["ok"])
        self.assertEqual(sweep["pendingFees"], 1)
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.j.entries("work")[0], dict(original, state="PROTECTION_UNKNOWN"))
        self.assertEqual([n["result"]["status"] for n in outstanding(11, [])[start:]], ["TRIPPED"])
        paused = self.j.grant()
        self.assertTrue(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["fees"], {"USDT": "0.04"})
        self.assertEqual(self.j.grant(), paused)

    def test_rollback_restores_original_sources_and_still_rejects_later_changes(self):
        self.managed_position()
        plan = self.j.entries("work")[0]
        original = plan.copy()
        with self.assertRaises(ValueError), self.j.locked():
            plan["fees"] = {"USDT": "10"}
            self.j.mark(plan, "PROTECTION_UNKNOWN")
            self.j.mark(plan, "CLOSED")
            raise ValueError("rollback")
        self.assertEqual(plan, original)
        self.assertEqual(self.j.check(plan)["state"], "PROTECTED")
        with self.j.locked():
            self.db.execute("UPDATE orders SET detail=json_set(detail,'$.late',1)")
        with self.assertRaises(ValueError), self.j.locked():
            self.j.mark(plan, "CLOSED")
        self.assertEqual(self.j.entries("work")[0]["late"], 1)

    def test_nonflat_manual_protection_cannot_archive_a_legacy_original(self):
        old = self.managed_position()
        self.venue.protection = [dict(old, algoId=99, clientAlgoId="manual")]
        self.venue.algo_history[str(old["algoId"])] = dict(old, algoStatus="CANCELED")
        with self.j.locked():
            plan = self.j.entries("work")[0]
            del plan["intent_protocol"]
            self.j.mark(plan, "PROTECTED")
            self.db.execute("DELETE FROM intent_bindings WHERE work='work'")
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertFalse(self.j.grant()["enabled"])

    def test_old_leg_already_missing_at_replacement_cannot_hide_partial_execution(self):
        old = self.managed_position()
        self.venue.protection.clear()
        self.venue.algo_history[str(old["algoId"])] = dict(old, algoStatus="EXPIRED", actualOrderId=0, actualQty=".1")
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        with patch.object(self.venue, "cancel_algo_order") as cancel:
            self.assertEqual(self.run_order()["status"], "TRIPPED")
            cancel.assert_not_called()
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        self.assertFalse(self.j.grant()["enabled"])

    def test_second_reduce_rechecks_position_without_retiring_any_existing_protection(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol=symbol, quantity="1", position_side="BOTH", mark_price=100)
                                     for symbol in ("BTCUSDT", "ETHUSDT")]
        self.req.targets = [Target(product=symbol, intent="close", exit="exit") for symbol in ("BTCUSDT", "ETHUSDT")]
        read = self.venue._request
        def intervening_change(method, path, params, signed):
            if path.endswith("positionRisk") and params["symbol"] == "ETHUSDT" and self.venue.sent:
                return [dict(symbol="ETHUSDT", positionSide="BOTH", positionAmt="-1")]
            return read(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=intervening_change):
            result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED", result)
        self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        self.assertEqual(len(self.venue.sent), 1)

    def test_reconciliation_never_infers_safe_protection_from_absolute_size_or_order_alone(self):
        old = self.managed_position()
        self.venue.positions["BTCUSDT"] = D(-1)
        sweep = ex.reconcile(11)
        self.assertEqual(sweep, dict(ok=False, scheduled=1, checked=0, unresolved=1, pendingFees=0, remainingProtection=0))
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertFalse(self.j.grant()["enabled"])
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertEqual(self.venue.protection, [old])
        self.venue.positions["BTCUSDT"] = D(1)
        self.assertEqual(ex.reconcile(11), dict(ok=True, scheduled=1, checked=1, unresolved=0, pendingFees=0, remainingProtection=0))
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTED")
        self.assertFalse(self.j.grant()["enabled"])

    def test_closed_algo_uses_signed_query_endpoint_and_checks_both_identities_and_terms(self):
        stop = self.managed_position()
        plan = self.j.entries("work")[0]
        result = dict(stop, algoStatus="FINISHED", actualOrderId="88")
        with patch.object(self.venue, "_request", return_value=result) as read:
            self.assertEqual(ex.query_protection(self.venue, plan, "stop"), result)
            read.assert_called_once_with("GET", "/papi/v1/um/algo/algoOrder", {"algoId": plan["stopOrder"]}, signed=True)
        for change in [dict(algoId=0), dict(clientAlgoId="other"), dict(clientAlgoId=None),
                       dict(symbol="other"), dict(side="BUY"), dict(positionSide="LONG"),
                       dict(reduceOnly=False), dict(orderType="TAKE_PROFIT_MARKET"),
                       dict(triggerPrice="1"), dict(quantity="2"), dict(closePosition=True)]:
            with self.subTest(change=change), patch.object(self.venue, "_request", return_value={**result, **change}):
                with self.assertRaisesRegex(ex.Refused, "STOP_QUERY_UNKNOWN"):
                    ex.query_protection(self.venue, plan, "stop")

    def test_duplicate_or_rebound_open_leg_cannot_prove_protection_or_retirement(self):
        stop = self.managed_position()
        self.venue.algo_history[str(stop["algoId"])] = dict(stop, algoStatus="EXPIRED", actualOrderId=0, actualQty="0")
        for orders in ([stop, stop], [stop, dict(stop, algoId=99)], [dict(stop, clientAlgoId="other")],
                       [dict(stop, algoId=99)], [dict(stop, actualQty=".5")], [dict(stop, actualOrderId=88)]):
            with self.subTest(orders=orders), patch.object(self.venue, "cancel_algo_order") as cancel:
                self.venue.protection = orders
                self.assertFalse(ex.reconcile(11)["ok"])
                self.venue.positions["BTCUSDT"] = D(0)
                self.assertFalse(ex.reconcile(11)["ok"])
                self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
                cancel.assert_not_called()
                self.venue.positions["BTCUSDT"] = D(1)

    def test_disappeared_leg_needs_explicit_zero_quantity_and_order_id_even_when_flat(self):
        stop = self.managed_position()
        self.venue.protection.clear()
        self.venue.positions["BTCUSDT"] = D(0)
        del stop["actualQty"], stop["actualOrderId"]
        for terms in ({}, dict(actualOrderId=0), dict(actualQty="0"), dict(actualQty=None, actualOrderId="0"),
                      dict(actualQty="0", actualOrderId=False), dict(actualQty=".1", actualOrderId=0),
                      dict(actualQty="0", actualOrderId=0, triggerPrice="97")):
            with self.subTest(terms=terms):
                self.venue.algo_history[str(stop["algoId"])] = dict(stop, algoStatus="CANCELED", **terms)
                self.assertFalse(ex.reconcile(11)["ok"])
                self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.venue.algo_history[str(stop["algoId"])] = dict(stop, algoStatus="EXPIRED", actualOrderId="0", actualQty=0)
        self.assertTrue(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "CLOSED")
        self.assertFalse(self.j.grant()["enabled"])

    def test_untriggered_leg_can_echo_an_empty_actual_id_but_requires_explicit_zero_on_retirement(self):
        stop = self.managed_position()
        stop.update(actualOrderId="", actualQty="0.000")
        self.assertTrue(ex.reconcile(11)["ok"])
        for key in ("actualOrderId", "actualQty"):
            with self.subTest(key=key), patch.dict(stop):
                del stop[key]
                self.assertFalse(ex.reconcile(11)["ok"])
        self.assertTrue(ex.reconcile(11)["ok"])
        self.venue.protection.clear()
        self.venue.positions["BTCUSDT"] = D(0)
        for change in ({}, dict(algoStatus="EXPIRED", actualQty=None), dict(algoStatus="CANCELED", actualQty=".1"),
                       dict(algoStatus="CANCELED", actualOrderId=" "), dict(algoStatus="EXPIRED", actualOrderId=None)):
            with self.subTest(change=change):
                self.venue.algo_history[str(stop["algoId"])] = dict(stop, **change)
                self.assertFalse(ex.reconcile(11)["ok"])
        self.venue.algo_history[str(stop["algoId"])] = dict(stop, algoStatus="CANCELED")
        self.assertTrue(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["state"], "CLOSED")

    def test_finished_protection_requires_a_full_one_way_close_and_original_valid_trades(self):
        stop = self.managed_position()
        self.venue.protection.clear()
        self.venue.positions["BTCUSDT"] = D(0)
        receipt = dict(stop, algoStatus="FINISHED", actualOrderId="88", actualQty="1")
        order = dict(symbol="BTCUSDT", orderId=88, side="SELL", status="FILLED", executedQty="1",
                     origQty="1", positionSide="BOTH", reduceOnly=True)
        trade = dict(id=11, orderId=88, symbol="BTCUSDT", side="SELL", positionSide="BOTH", price="96",
                     realizedPnl="-4", qty="1", commissionAsset="USDT", commission="0")
        def check(algo=receipt, close=order, trades=None):
            self.venue.algo_history[str(stop["algoId"])] = algo
            query = self.venue._request
            def read(method, path, params, signed):
                if path.endswith("/userTrades"):
                    self.assertEqual((method, params, signed), ("GET", {"symbol": "BTCUSDT", "orderId": "88"}, True))
                    return [trade] if trades is None else trades
                return query(method, path, params, signed)
            with (patch.object(self.venue, "_request", side_effect=read),
                  patch.object(self.venue, "get_order", return_value=close)):
                return ex.reconcile(11)["ok"]
        for key in ("actualOrderId", "actualQty", "positionSide", "closePosition", "reduceOnly"):
            with self.subTest(algo=key):
                self.assertFalse(check(algo={k: v for k, v in receipt.items() if k != key}))
        for key in ("origQty", "positionSide", "reduceOnly", "executedQty", "status", "orderId"):
            with self.subTest(order=key):
                self.assertFalse(check(close={k: v for k, v in order.items() if k != key}))
        for change in (dict(status="PARTIALLY_FILLED"), dict(side="BUY"), dict(orderId=87), dict(symbol="ETHUSDT"),
                       dict(reduceOnly=False), dict(closePosition=True), dict(positionSide="SHORT"),
                       dict(origQty=".5"), dict(executedQty=".5")):
            with self.subTest(change=change):
                self.assertFalse(check(close=dict(order, **change)))
        self.assertFalse(check(dict(receipt, actualQty=".5"), dict(order, executedQty=".5"), [dict(trade, qty=".5")]))
        for change in (dict(id=None), dict(id=""), dict(id=" "), dict(id=True), dict(id=0), dict(id="abc"),
                       dict(id="1.5"), dict(id=-1), dict(commissionAsset=" "), dict(commission=None),
                       dict(commission="NaN"), dict(qty=".8"), dict(qty="1.1"), dict(side="BUY"), dict(positionSide="LONG")):
            with self.subTest(trade=change):
                self.assertFalse(check(trades=[dict(trade, **change)]))
        for key in ("id", "commission", "commissionAsset", "realizedPnl", "price", "qty", "orderId", "symbol",
                    "side", "positionSide"):
            with self.subTest(trade_missing=key):
                self.assertFalse(check(trades=[{k: v for k, v in trade.items() if k != key}]))
        self.assertFalse(check(trades=[dict(trade, qty=".5"), dict(trade, id="11", qty=".5")]))
        self.assertFalse(check(trades=[trade, dict(trade, id=12, orderId=87)]))
        self.assertFalse(check(trades=[trade, dict(trade, id=12, symbol="ETHUSDT")]))
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        self.assertTrue(check(trades=[dict(trade, qty=".4"), dict(trade, id="12", qty=".6")]))
        row = self.j.entries("work")[0]
        self.assertEqual(row["state"], "STOPPED")
        self.assertEqual(row["stopFill"]["trades"], ["11", "12"])
        self.assertEqual(row["stopFill"]["fees"], {"USDT": "0"})
        self.assertFalse(self.j.grant()["enabled"])

    def test_verified_stop_resolves_unknown_once_keeps_take_and_never_reauthorizes(self):
        self.enable()
        self.req.targets[0].take_profit = 112
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        stop = self.venue.protection.pop(0)
        self.venue.positions["BTCUSDT"] = D(0)
        with patch.object(self.venue, "_request", side_effect=TimeoutError):
            ex.reconcile(11)
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
        prior = self.j.grant()
        self.assertFalse(prior["enabled"])
        receipt = dict(stop, algoStatus="FINISHED", actualOrderId="88", actualQty="1")
        order = dict(symbol="BTCUSDT", orderId="88", side="SELL", status="FILLED", executedQty="1",
                     origQty="1", positionSide="BOTH", reduceOnly=True)
        query = self.venue._request
        def read(method, path, params, signed):
            self.assertTrue(signed)
            self.assertEqual(method, "GET")
            if path == "/papi/v1/um/algo/algoOrder":
                self.assertEqual(str(params["algoId"]), str(stop["algoId"]))
                return receipt
            if path == "/papi/v1/um/userTrades":
                return [dict(id=88, orderId=88, symbol="BTCUSDT", side="SELL", positionSide="BOTH", price="96", realizedPnl="-4",
                             qty="1", commissionAsset="USDT", commission=".04")]
            return query(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=read), patch.object(self.venue, "get_order", return_value=order):
            for change in [dict(algoStatus="NEW"), dict(actualQty=".5")]:
                original = receipt.copy()
                receipt.update(change)
                ex.reconcile(11)
                self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")
                receipt.update(original)
            sweep = ex.reconcile(11)
            self.assertTrue(sweep["ok"])
            self.assertEqual(sweep["remainingProtection"], 1)
            self.assertTrue(ex.reconcile(11)["ok"])
        events = [n["result"] for n in outstanding(11, []) if n["result"]["status"] == "STOPPED"]
        self.assertEqual(len(events), 1)
        row = self.j.entries("work")[0]
        self.assertEqual(row["state"], "STOPPED")
        self.assertEqual(row["remainingProtection"], "take")
        self.assertEqual(row["stopFill"]["fees"], {"USDT": "0.04"})
        self.assertEqual(row["stopFill"]["trades"], ["88"])
        self.assertNotIn("takeFill", row)
        self.assertEqual(self.j.grant(), prior)
        self.assertEqual(len(self.venue.sent), 1)
        self.assertEqual(len(self.venue.protection), 1)
        sibling = self.venue.protection.pop()
        del sibling["actualOrderId"], sibling["actualQty"]
        # Disappearance alone is not proof of cancellation.
        self.assertFalse(ex.reconcile(11)["ok"])
        self.assertEqual(self.j.entries("work")[0]["remainingProtection"], "take")
        for evidence in [dict(algoStatus="NEW", actualQty="0", actualOrderId=0),
                         dict(algoStatus="CANCELED", actualQty="1", actualOrderId=0),
                         dict(algoStatus="CANCELED", actualQty="0"),
                         dict(algoStatus="EXPIRED", actualOrderId=0),
                         dict(algoStatus="CANCELED", actualQty="0", actualOrderId=None),
                         dict(algoStatus="CANCELED", actualQty="0", actualOrderId="0")]:
            with patch.object(self.venue, "_request", return_value=dict(sibling, **evidence)):
                state = ex.reconcile(11)
                confirmed = evidence.get("actualOrderId") == "0"
                self.assertEqual(state["ok"], confirmed)
                self.assertEqual(state["remainingProtection"], int(not confirmed))
        self.assertNotIn("remainingProtection", self.j.entries("work")[0])

    def check_terminal_fee_order(self, *, take, fees_first):
        self.enable()
        self.req.targets[0].take_profit = 112
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertTrue(self.j.entries("work")[0]["feePending"])
        if fees_first:
            self.assertTrue(ex.reconcile(11)["ok"])
        leg = self.venue.protection.pop(int(take))
        self.venue.algo_history[str(leg["algoId"])] = dict(leg, algoStatus="FINISHED", actualOrderId=88, actualQty="1")
        order = dict(symbol="BTCUSDT", orderId=88, side="SELL", status="FILLED", executedQty="1",
                     origQty="1", positionSide="BOTH", reduceOnly=True)
        self.venue.positions["BTCUSDT"] = D(0)
        def only_close(client, symbol, order, quantity, **kwargs):
            if str(order) != "88":
                raise TimeoutError()
            return dict(fees={"USDT": "0"}, average="96", realized="-4", trades=["101"])
        start = len(outstanding(11, []))
        with (patch.object(ex, "commission", side_effect=only_close),
              patch.object(self.venue, "get_order", return_value=order)):
            self.assertEqual(ex.reconcile(11)["pendingFees"], int(not fees_first))
        terminal = "TAKE_PROFIT" if take else "STOPPED"
        self.assertEqual(self.j.entries("work")[0]["state"], terminal)
        self.assertTrue(ex.reconcile(11)["ok"])
        self.assertTrue(ex.reconcile(11)["ok"])
        self.assertNotIn("feePending", self.j.entries("work")[0])
        self.assertEqual(self.j.entries("work")[0]["state"], terminal)
        events = [n["result"]["status"] for n in outstanding(11, [])[start:]]
        self.assertEqual(events, [terminal] if fees_first else [terminal, "RECONCILED"])

    def test_stop_fee_only_update_never_replays_terminal_notice(self):
        self.check_terminal_fee_order(take=False, fees_first=False)

    def test_take_profit_fee_only_update_never_replays_terminal_notice(self):
        self.check_terminal_fee_order(take=True, fees_first=False)

    def test_fees_before_take_profit_publish_one_terminal_notice(self):
        self.check_terminal_fee_order(take=True, fees_first=True)

    def test_sweep_cannot_confirm_a_busy_pool_or_another_owner(self):
        self.managed_position()
        with ex.pool_lock(self.j.key):
            self.assertEqual(ex.reconcile(11), dict(ok=False, scheduled=1, checked=0, unresolved=0,
                                                    pendingFees=0, remainingProtection=0))
        self.assertEqual(ex.reconcile(22), dict(ok=True, scheduled=0, checked=0, unresolved=0,
                                                pendingFees=0, remainingProtection=0))

    def test_reconciliation_refuses_rebound_wallet_without_exposing_binding_in_receipts(self):
        self.enable()
        result = self.run_order()
        self.assertNotIn("binding", str(result))
        with self.j.locked():
            self.j.change(True, "new-binding")
        ex.binding.return_value = ({}, "new-binding")
        ex.client_for.reset_mock()
        ex.reconcile(11)
        ex.client_for.assert_not_called()
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(self.j.entries("work")[0]["state"], "PROTECTION_UNKNOWN")

    def test_new_open_keeps_unknown_or_manual_residual_regular_and_conditional_orders(self):
        self.enable()
        manual = dict(symbol="BTCUSDT", algoId=77, clientAlgoId="owner", reduceOnly=True)
        for source in ("regular", "conditional", "snapshot"):
            with self.subTest(source=source):
                self.req.work = source
                self.venue.regular = [manual] if source == "regular" else []
                self.venue.protection = [manual] if source == "conditional" else []
                self.account["orders"] = [dict(venue_symbol="BTCUSDT", order_scope="REGULAR",
                    order_id="77", reduce_only=True, close_position=False)] if source == "snapshot" else []
                self.assertEqual(self.run_order()["reason"], "INTENT_OPEN_RESIDUAL_ORDER")
                self.assertEqual(self.venue.regular, [manual] if source == "regular" else [])
                self.assertEqual(self.venue.protection, [manual] if source == "conditional" else [])
        self.assertFalse(self.venue.sent)

    def recorded_sibling(self):
        self.enable()
        sibling = dict(symbol="BTCUSDT", side="SELL", quantity="1", triggerPrice="96", clientAlgoId="stop-client",
                       algoId=91, algoStatus="NEW", actualOrderId="", actualQty="0",
                       positionSide="BOTH", closePosition=False, reduceOnly=True,
                       orderType="STOP_MARKET", workingType="MARK_PRICE", algoType="CONDITIONAL",
                       priceProtect=False)
        prior = dict(client="prior", amount="100", symbol="BTCUSDT", stopClient="stop-client", stopOrder="91",
                     stopSide="SELL", stop="96", stopQuantity="1", remainingProtection="stop")
        with self.j.locked():
            self.j.reserve("prior", "mandate", [prior])
            self.j.mark(prior, "TAKE_PROFIT")
            self.j.finish("prior", "EXECUTED")
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", order_id="91", order_scope="ALGO",
                                        reduce_only=True, close_position=False)]
        return sibling

    def test_sibling_cleanup_requires_both_ids_and_an_empty_reread(self):
        sibling = self.recorded_sibling()
        self.venue.protection = [dict(sibling, clientAlgoId="manual")]
        self.assertEqual(self.run_order()["reason"], "INTENT_OPEN_RESIDUAL_ORDER")
        self.assertEqual(self.venue.protection[0]["clientAlgoId"], "manual")
        self.venue.protection = [sibling]
        self.req.work = "retry"
        cancel = self.venue.cancel_algo_order
        def interleaved_order(symbol, order_id):
            cancel(symbol, order_id)
            self.venue.regular.append(dict(symbol=symbol, orderId=92, reduceOnly=True))
        with patch.object(self.venue, "cancel_algo_order", side_effect=interleaved_order):
            self.assertEqual(self.run_order()["reason"], "INTENT_OPEN_RESIDUAL_ORDER")
        self.assertFalse(self.venue.protection)
        self.assertEqual(self.venue.regular[0]["orderId"], 92)
        self.assertFalse(self.venue.sent)

    def test_new_entry_keeps_sibling_until_original_is_verified_after_cancel_or_disappearance(self):
        sibling = self.recorded_sibling()
        plan = dict(symbol="BTCUSDT", before="0", reduce=False)
        self.venue.protection = [sibling, sibling]
        with patch.object(self.venue, "cancel_algo_order") as cancel:
            with self.assertRaises(ex.Refused):
                ex.clear_flat_protection(self.j, self.venue, plan, lambda: None)
            cancel.assert_not_called()
        self.venue.protection = [sibling]
        cancel_order = self.venue.cancel_algo_order
        def cancel_then_fill(symbol, order_id):
            ack = cancel_order(symbol, order_id)
            self.venue.algo_history[str(order_id)].update(algoStatus="FINISHED", actualOrderId=82, actualQty="1")
            return ack
        with patch.object(self.venue, "cancel_algo_order", side_effect=cancel_then_fill) as cancel:
            with self.assertRaises(ex.Refused):
                ex.clear_flat_protection(self.j, self.venue, plan, lambda: None)
            cancel.assert_called_once_with("BTCUSDT", 91)
        self.assertEqual(self.j.entries("prior")[0]["remainingProtection"], "stop")
        del sibling["actualOrderId"], sibling["actualQty"]
        for evidence in (dict(actualOrderId=0), dict(actualQty="0"), dict(actualOrderId=0, actualQty=".1"),
                         dict(actualOrderId=0, actualQty="0", clientAlgoId="stale")):
            self.venue.algo_history["91"] = dict(sibling, algoStatus="CANCELED", **evidence)
            with self.subTest(evidence=evidence), self.assertRaises(ex.Refused):
                ex.clear_flat_protection(self.j, self.venue, plan, lambda: None)
            self.assertEqual(self.j.entries("prior")[0]["remainingProtection"], "stop")
        self.venue.algo_history["91"] = dict(sibling, algoStatus="EXPIRED", actualOrderId=0, actualQty="0.0")
        ex.clear_flat_protection(self.j, self.venue, plan, lambda: None)
        self.assertNotIn("remainingProtection", self.j.entries("prior")[0])
        self.assertFalse(self.venue.sent)

    def test_unverified_fees_block_any_add_in_same_pool_but_not_protection_or_close(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="ETHUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets.append(Target(product="ETHUSDT", intent="close", exit="exit"))
        ex.capital.return_value = self.account
        with patch.object(ex, "commission", side_effect=TimeoutError()):
            result = self.run_order()
        self.assertEqual((result["status"], result["reason"]), ("PARTIAL", "FILL_FEES_UNCONFIRMED"))
        self.assertEqual(result["orders"][1]["state"], "SKIPPED")
        self.account["positions"] = []
        self.req.targets.pop()
        self.req.work = "another"
        self.assertEqual(self.run_order()["reason"], "FILL_FEES_UNCONFIRMED")
        self.assertEqual([o["symbol"] for o in self.venue.sent], ["ETHUSDT"])
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets = [Target(product="BTCUSDT", intent="protect", quantity="1", stop=97, exit="stop")]
        self.req.work = "protect"
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.req.targets = [Target(product="BTCUSDT", intent="close", exit="exit")]
        self.req.work = "close"
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        ex.reconcile(11)
        self.assertNotIn("feePending", self.j.entries("work")[0])
        self.assertEqual([o["symbol"] for o in self.venue.sent], ["ETHUSDT", "BTCUSDT"])

    def test_contradictory_venue_terms_stay_unknown_until_original_order_is_verified(self):
        self.enable()
        original = self.venue.order
        with patch.object(self.venue, "order", side_effect=lambda params: dict(original(params), reduceOnly="true")):
            result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED", result)
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(result["orders"][0]["state"], "UNKNOWN")
        for fields in (dict(positionSide="LONG"), dict(reduceOnly="true"), dict(origQty="0.999"),
                       dict(type="MARKET"), dict(timeInForce="GTC"), dict(closePosition="true"),
                       dict(side="SELL"), dict(symbol="ETHUSDT")):
            with self.subTest(fields=fields):
                with patch.object(self.venue, "order", side_effect=lambda params: dict(original(params), **fields)):
                    ex.reconcile(11)
                    self.assertEqual(self.j.entries(self.req.work)[0]["state"], "UNKNOWN")
        ex.reconcile(11)
        self.assertEqual(self.j.entries(self.req.work)[0]["state"], "UNPROTECTED")
        self.assertEqual(len(self.venue.sent), 1)
        self.assertEqual(set(self.venue.lookups), {self.venue.sent[0]["newClientOrderId"]})

    def test_flat_or_signed_position_needs_consistent_product_and_one_way_evidence(self):
        row = dict(symbol="BTCUSDT", positionSide="BOTH", positionAmt="1")
        for responses in (([], [row]), ([dict(row, symbol="ETHUSDT")],), ([row, row],),
                          ([dict(row, positionSide="LONG")],), ([dict(row, positionAmt="NaN")],), (None,)):
            with self.subTest(responses=responses), patch.object(self.venue, "_request", side_effect=responses):
                with self.assertRaisesRegex(ex.Refused, "POSITION_UNCONFIRMED"):
                    ex.signed_position(self.venue, "BTCUSDT")
        with patch.object(self.venue, "_request", side_effect=[[], [dict(row, symbol="ETHUSDT")]]) as read:
            self.assertEqual(ex.signed_position(self.venue, "BTCUSDT"), 0)
            self.assertEqual([call.args[2] for call in read.call_args_list], [{"symbol": "BTCUSDT"}, {}])

    def test_read_only_notice_pages_advance_without_ack_or_reconciliation(self):
        with self.j.locked():
            for idx in range(51):
                self.j.notify(str(idx), "mandate", {"status": "EXECUTED", "orders": []})
        with patch("investment.api.reconcile", side_effect=AssertionError("scan must be read only")):
            first = live_notices(11, NoticePage())
            self.assertEqual(len(first["items"]), 50)
            self.assertTrue(first["more"])
            with self.j.locked():
                self.j.notify("urgent", "mandate", {"status": "TRIPPED", "orders": []})
            page = live_notices(11, NoticePage(after=first["items"][-1]["id"], through=first["through"]))
            self.assertEqual([r["work"] for r in page["items"]], ["50"])
            self.assertFalse(page["more"])
            current = live_notices(11, NoticePage(after=first["through"]))
            self.assertEqual([r["work"] for r in current["items"]], ["urgent"])
            self.assertEqual(live_notices(12, NoticePage())["items"], [])
            self.assertEqual(self.db.execute("SELECT sum(delivered) FROM notices").fetchone()[0], 0)
        item = current["items"][0]
        ack = {k: item[k] for k in ("id", "pool", "work", "mandate")}
        for owner, patch_ in [(12, {}), (11, {"work": "other"}), (11, {"pool": "other"}), (11, {"mandate": "other"})]:
            with self.assertRaises(ValueError):
                acknowledge_notices(owner, NoticeAck(items=[{**ack, **patch_}]))
        self.assertEqual(self.db.execute("SELECT sum(delivered) FROM notices").fetchone()[0], 0)
        for _ in range(2):
            self.assertEqual(acknowledge_notices(11, NoticeAck(items=[ack])), {"acknowledged": [ack["id"]]})
        self.assertEqual(self.db.execute("SELECT sum(delivered) FROM notices").fetchone()[0], 1)
        with self.assertRaises(ValueError):
            NoticePage(after=-1)
        with self.assertRaises(ValueError):
            NoticePage(acknowledge=[ack["id"]])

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
                                      ("stop", 105, "STOP_DIRECTION_INVALID"),
                                      ("take_profit", 90, "TAKE_PROFIT_DIRECTION_INVALID"),
                                      ("weight", "0.5", "ENTRY_MARGIN_LIMIT")):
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
        self.req.targets[0] = Target(product="BTCUSDT", intent="close", exit="exit")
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
        # A saved pooled assessment must still enforce the old aggregate and market caps.
        policy = account_policy(max_leverage=1).model_dump()
        policy["market_leverage_caps"] = {"CRYPTO": 10, "US_EQUITY": 1}
        self.account["limits"] = policy
        ex.account_limits.return_value = policy
        ex.venue_terms.return_value = (5, D(".0004"))
        self.req.snapshot["instruments"][0]["trading_terms"] = dict(
            venue_leverage=5, step_size=".001", min_qty=".001")
        self.req.targets = [Target(product="BTCUSDT", intent="open", quantity="1.001", stop=96, exit="stop")]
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
        self.assertEqual(D(row["estimated_margin_usd"]), D("1.001") * D("100") / 5)
        self.assertEqual(D(row["estimate_quantity"]), D("1.001"))
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(D(self.venue.sent[0]["quantity"]), D("1.001"))
        self.assertEqual(D(self.venue.protection[0]["quantity"]), D("1.001"))

    def test_market_and_lot_constraints_survive_at_the_venue_boundary(self):
        self.mixed_market()
        terms = self.req.snapshot["instruments"][0].pop("trading_terms")
        # Without venue leverage the estimate uses the account ceiling at the observed price.
        self.req.targets[0].stop = 95.95
        self.assertEqual(self.run_order()["reason"], "ACCOUNT_STOP_RISK_LIMIT")
        self.req.targets[0].stop = 98
        self.req.targets[0].quantity = "1.0011"
        self.assertEqual(self.run_order()["reason"], "INTENT_LOT_MISMATCH")
        self.req.targets[0].quantity = "1.001"
        self.req.targets[0].stop = None
        self.assertEqual(self.run_order()["reason"], "LOSS_BOUND_OR_EXIT_MISSING")
        self.req.targets[0].stop = 98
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
        self.mixed_market()
        for size in ({}, {"quantity": "1", "weight": 0}, {"quantity": "1e20"}, {"quantity": 1.001},
                     {"quantity": "NaN"}, {"quantity": "0.0000000000001"}, {"weight": True}):
            with self.assertRaises(ValueError):
                Target(product="BTCUSDT", exit="stop", **size)
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="-1.001", position_side="BOTH", mark_price=100)]
        self.req.targets[0] = Target(product="BTCUSDT", intent="close", quantity="0", exit="exit")
        ex.venue_terms.return_value = (11, D(".0004"))
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertTrue(self.venue.sent[0]["reduceOnly"])
        self.assertEqual(self.venue.sent[0]["side"], "BUY")

    def test_current_risk_requires_an_unambiguous_selected_account(self):
        from investment.facts import account_limits, select_account
        group = dict(venue="binance", bound=True, accounts=[
            dict(id=1, market="US_EQUITY", leverage=1), dict(id=2, market="CRYPTO", leverage=10)])
        with patch("investment.facts.configured_limits", return_value=account_policy()) as read:
            self.assertEqual(account_limits(None, group), account_policy().model_dump())
            read.assert_called_once_with(None, 2)
            group["accounts"].append(dict(id=3, market="CRYPTO", leverage=20))
            with self.assertRaisesRegex(ValueError, "RISK_ACCOUNT_AMBIGUOUS"):
                account_limits(None, group)
            selected = select_account(group, 3)
            self.assertEqual(account_limits(None, selected), account_policy().model_dump())
            read.assert_called_with(None, 3)
            group["accounts"].pop()
            with self.assertRaisesRegex(ValueError, "BINDING_CHANGED"):
                account_limits(None, selected)

    def test_account_boundary_forbids_model_overrides_except_for_reading_recorded_results(self):
        self.enable()
        target = self.req.targets[0]
        target.weight = "0.32"
        self.assertEqual(self.run_order()["reason"], "ENTRY_MARGIN_LIMIT")
        target.weight = "0.30"
        with patch.dict(self.account["limits"], stop_risk=.01):
            self.assertEqual(self.run_order()["reason"], "ACCOUNT_STOP_RISK_LIMIT")
        for bound in (0, .001, 1):
            with patch.object(target, "max_risk", bound):
                self.assertEqual(self.run_order()["reason"], "ACCOUNT_RISK_OVERRIDE_FORBIDDEN")
                with self.assertRaisesRegex(ValueError, "ACCOUNT_RISK_OVERRIDE_FORBIDDEN"):
                    ex.assess(self.req.snapshot, self.req)
        self.assertFalse(self.venue.sent)
        first = self.run_order()
        self.assertEqual(first["status"], "EXECUTED")
        with patch.object(target, "max_risk", .02):
            self.assertEqual(self.run_order(), first)
        self.assertEqual(len(self.venue.sent), 1)

    def test_price_movement_uses_the_current_quote_and_not_an_admission_band(self):
        self.enable()
        self.req.targets[0].stop = 99.9
        self.req.targets[0].take_profit = 103
        with patch.object(self.venue, "get_mark_price", return_value=102), \
             patch.object(ex, "best_price", return_value=D("102")):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(D(self.venue.sent[0]["price"]), D("102"))

    def test_account_minimums_checked_at_mark_and_limit_without_raising_leverage(self):
        self.enable()
        self.req.targets[0].stop = 99.99
        self.assertEqual(self.run_order()["reason"], "STOP_DISTANCE_TOO_SMALL")
        self.req.targets[0].stop = 99
        self.req.targets[0].take_profit = 102.01
        with patch.object(ex, "best_price", return_value=D("102")):
            self.assertEqual(self.run_order()["reason"], "TAKE_PROFIT_DISTANCE_TOO_SMALL")
        self.account["limits"]["min_leverage"] = 2
        ex.venue_terms.return_value = (1, D(".0004"))
        self.assertEqual(self.run_order()["reason"], "VENUE_LEVERAGE_LIMIT")
        self.assertFalse(self.venue.sent)

    def test_reprice_respects_effective_margin_and_stop_loss_ceiling(self):
        self.enable()
        self.req.targets[0].weight = "0.30"
        with patch.object(ex, "best_price", return_value=D("101.01")):
            self.assertEqual(self.run_order()["reason"], "ENTRY_MARGIN_LIMIT")
        self.req.targets[0].weight = "0.10"
        with patch.object(ex, "best_price", return_value=D("120")):
            self.assertEqual(self.run_order()["reason"], "ACCOUNT_STOP_RISK_LIMIT")
        self.assertFalse(self.venue.sent)

    def test_obsolete_fields_are_stripped_from_storage_and_rejected_on_new_writes(self):
        from services.trading_risk_policy import configured_limits
        from services.trading_routes import RiskSettingsWrite
        limits = account_policy()
        for key in ("min_stop_distance", "min_take_profit_distance", "position_portion_tolerance", "entry_deviation"):
            old = dict(limits.model_dump(), **{key: .1})
            with self.subTest(key=key), patch("services.trading_risk_policy.row", return_value={
                    "value": json.dumps(dict(basis="margin_return_v1", **old)), "max_leverage": 3}):
                self.assertEqual(configured_limits(None, 11), limits)
                with self.assertRaises(ValueError):
                    RiskSettingsWrite(account_id=11, basis="margin_return_v1", limits=old)

    def test_missing_or_invalid_account_limits_do_not_inherit_any_market_default(self):
        from services.trading_risk_policy import configured_limits
        valid = account_policy().model_dump()
        for missing in valid:
            partial = dict(valid)
            partial.pop(missing)
            with self.subTest(missing=missing), patch("services.trading_risk_policy.row", return_value={
                    "value": json.dumps(dict(basis="margin_return_v1", **partial)), "max_leverage": None}):
                with self.assertRaisesRegex(ValueError, "ACCOUNT_RISK_INVALID"):
                    configured_limits(None, 11, "binance", 3)
        for value in (None, "{}", "{", "null", json.dumps({**valid, "stop_risk": True})):
            with self.subTest(value=value), patch("services.trading_risk_policy.row", return_value={
                    "value": value, "max_leverage": 3}):
                with self.assertRaisesRegex(ValueError, "ACCOUNT_RISK_"):
                    configured_limits(None, 11)
        self.assertEqual(account_policy().entry_margin_cap, D("0.101"))

    def test_selected_account_is_bound_to_its_own_limits_and_original_ledger(self):
        from investment import authorization as auth
        from investment.facts import account_limits, select_account
        group = dict(id="pool", venue="binance", bound=True, accounts=[
            dict(id=1, market="US_EQUITY", leverage=1), dict(id=2, market="CRYPTO", leverage=10)])
        selected = select_account(group, 2)
        self.assertEqual(selected["id"], group["id"])
        self.assertEqual(selected["accounts"], group["accounts"])
        for invalid in (1, 3):
            with self.assertRaisesRegex(ValueError, "BINDING_CHANGED"):
                select_account(group, invalid)
        with patch("investment.facts.configured_limits", return_value=account_policy(max_leverage=10)) as configured:
            self.assertEqual(account_limits(None, selected)["max_leverage"], 10)
            configured.assert_called_once_with(None, 2)
        with patch.object(auth, "bound_wallet", return_value={}):
            version = auth.binding(None, 11, selected)[1]
            self.assertNotEqual(version, auth.binding(None, 11, group)[1])
            without_equity = dict(group, accounts=[group["accounts"][1]])
            self.assertEqual(version, auth.binding(None, 11, select_account(without_equity, 2))[1])
            self.assertNotEqual(version, auth.binding(None, 12, selected)[1])
            self.assertNotEqual(version, auth.binding(None, 11, dict(selected, id="other"))[1])
            self.assertEqual(auth.grant_group(group, {"binding": version}), selected)
        self.assertIs(auth.grant_group(group, {"binding": "legacy"}), group)

    def test_selected_grant_survives_pause_and_invalidates_on_credential_change(self):
        from investment import authorization as auth
        group = dict(id="pool", venue="binance", bound=True, accounts=[
            dict(id=1, market="US_EQUITY", leverage=1), dict(id=2, market="CRYPTO", leverage=10)])
        with (patch.object(auth, "read_engine"), patch.object(auth, "_group", return_value=group),
              patch.object(auth, "account_limits", return_value=self.account["limits"]) as limits,
              patch.object(auth, "permission", return_value={"canTrade": True, "oneWay": True}) as permission,
              patch.object(auth, "bound_wallet", return_value={}) as wallet):
            request = Control(action="save", pool="pool", enabled=True, revision=0, confirmed=True, account_id=2)
            limits.side_effect = ValueError("ACCOUNT_RISK_NOT_CONFIGURED")
            self.assertIn("error", controls(11, request))
            permission.assert_not_called()
            self.assertFalse(self.j.grant()["enabled"])
            limits.side_effect = None
            result = controls(11, request)
            self.assertTrue(result["enabled"])
            self.assertNotIn("binding", result)
            self.assertEqual(permission.call_args.args[0]["execution_account"]["id"], 2)
            self.assertEqual(auth.grant_status(None, 11, group)["account_id"], 2)
            self.assertIn("error", controls(11, request))
            controls(11, Control(action="pause"))
            paused = auth.grant_status(None, 11, group)
            self.assertFalse(paused["enabled"])
            self.assertEqual(paused["account_id"], 2)
            request.account_id = None
            request.revision = paused["revision"]
            self.assertTrue(controls(11, request)["enabled"])
            self.assertEqual(auth.grant_status(None, 11, group)["account_id"], 2)
            wallet.return_value = {"revision": 2}
            self.assertFalse(auth.grant_status(None, 11, group)["supported"])
            controls(11, Control(action="pause"))
            with patch.object(auth, "account_limits") as risk:
                with self.assertRaisesRegex(ValueError, "BINDING_CHANGED"):
                    auth.current_risk(11, self.req.snapshot)
                with patch.object(auth, "pools", return_value=[group]):
                    invalid = controls(11, Control(action="list"))["items"][0]
                    self.assertIsNone(invalid["risk"])
                    self.assertFalse(invalid["supported"])
                risk.assert_not_called()

    def test_only_verified_account_selection_skips_unrelated_market_reads(self):
        self.enable()
        self.account["execution_account_id"] = 2
        self.assertEqual(self.run_order()["reason"], "RISK_OR_BINDING_CHANGED")
        self.assertFalse(self.venue.sent)
        self.req.work = "selected"
        ex._group.return_value.update(accounts=[{"id": 2, "market": "CRYPTO"}])
        with self.j.locked():
            self.j.change(True, "um:2:binding")
        ex.binding.return_value = ({}, "um:2:binding")
        self.req.revision = self.j.grant()["revision"]
        self.req.started = now_ms()
        self.req.snapshot["scope"]["target_products"] = ["ETHUSDT"]
        self.assertEqual(self.run_order()["reason"], "TARGET_OUTSIDE_OWNER_LIST")
        self.assertFalse(self.venue.sent)
        self.req.work = "listed"
        self.req.snapshot["scope"]["target_products"] = ["BTCUSDT"]
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        ex.binance_other_exposure.assert_not_called()

    def test_legacy_limits_are_history_only(self):
        from investment.facts import account_limits
        self.enable()
        legacy = '{"perOrder":1,"perDay":1,"orders":1,"leverage":1}'
        with self.db:
            self.db.execute("UPDATE grants SET limits=?", (legacy,))
        self.assertNotIn("limits", self.j.public())
        group = dict(id="pool", bound=True, venue="binance", accounts=[dict(id=11, market="CRYPTO", leverage=1)])
        from investment import authorization as auth
        with (patch("investment.facts.configured_limits") as read,
              patch.object(auth, "read_engine"), patch.object(auth, "_group", return_value=group),
              patch.object(auth, "binding", return_value=({}, "binding")),
              patch.object(ex, "_group", return_value=group),
              patch.object(ex, "account_limits", side_effect=account_limits),
              patch.object(ex, "venue_terms", return_value=(5, D(".0004")))):
            for maximum in (3, 5):
                read.return_value = account_policy(max_leverage=maximum)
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

    def test_legacy_daily_cap_is_discarded_without_changing_account_limits(self):
        from services.trading_risk_policy import configured_limits
        for value in ("0", "0.05", "null"):
            stored = account_policy(margin_per_entry=.05, margin_total=.2).model_dump(exclude={"max_leverage"})
            stored["margin_per_day"] = json.loads(value)
            with patch("services.trading_risk_policy.row", return_value={"value": json.dumps(dict(basis="margin_return_v1", **stored)), "max_leverage": 3}):
                limits = configured_limits(None, 11, "binance", 99)
                self.assertEqual(limits, configured_limits(None, 11))
            self.assertNotIn("margin_per_day", limits.model_dump())
            self.assertEqual(limits.margin_per_entry, .05)
            self.assertEqual(limits.margin_total, .2)
            self.assertEqual(limits.max_leverage, 3)

    def test_same_day_entries_are_independent_and_retries_are_idempotent(self):
        self.enable()
        first = self.run_order()
        self.assertEqual(first["status"], "EXECUTED")
        self.assertEqual(self.run_order(), first)
        self.req.work = "exit"
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        first_target = self.req.targets[0]
        self.req.targets[0] = Target(product="BTCUSDT", intent="close", exit="exit")
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertFalse(self.venue.protection)
        self.req.work = "second"
        self.account["positions"] = []
        self.req.targets[0] = first_target
        result = self.run_order()
        self.assertEqual(result["status"], "EXECUTED", result)
        self.assertEqual(len(self.venue.sent), 3)
        self.assertEqual(self.j.usage()["count"], 3)

    def test_close_first_exactly_once_with_fees_and_stop(self):
        self.enable()
        self.account["positions"] = [dict(venue_symbol="ETHUSDT", quantity="1", position_side="BOTH", mark_price=100)]
        self.req.targets.append(Target(product="ETHUSDT", intent="close", exit="exit"))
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
        self.req.targets.append(Target(product="ETHUSDT", intent="close", exit="exit"))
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

    def assert_paused_and_alerted(self, fault):
        self.enable()
        self.venue.failure = fault
        result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED", result)
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual(outstanding(11, [])[-1]["result"]["status"], "TRIPPED")
        self.assertEqual(self.run_order(), result)
        self.assertEqual(len(self.venue.sent), 1)

    def test_stop_failure_pauses_and_alerts(self):
        self.assert_paused_and_alerted("stop")

    def test_unknown_order_pauses_and_alerts(self):
        self.assert_paused_and_alerted("unknown")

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
        with patch.object(self.req.targets[0], "weight", "0.001"):
            self.assertEqual(self.run_order()["reason"], "VENUE_LOT_OR_NOTIONAL_LIMIT")
        self.assertFalse(self.venue.sent)

    def test_pair_tracks_partial_entry_add_reduce_and_close_without_canceling_manual_orders(self):
        self.enable()
        target = self.req.targets[0]
        target.take_profit = 110
        self.venue.failure = "partial"
        self.assertEqual(self.run_order()["status"], "PARTIAL")
        self.assertEqual([D(o["quantity"]) for o in self.venue.protection], [D(".3"), D(".3")])
        manual = dict(self.venue.protection[0], clientAlgoId="manual", algoId=900)
        self.venue.protection.append(manual)
        self.venue.failure = None
        for work, before, weight, take, size in [("increase", ".3", "0.1", 115, "1"),
                                                  ("reduce", "1", "0.05", 111, ".5"),
                                                  ("close", ".5", None, None, "0")]:
            self.req.work = work
            self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity=before, position_side="BOTH", entry_price=100, mark_price=100)]
            self.account["orders"] = [dict(venue_symbol=o["symbol"], order_id=str(o["algoId"]),
                side=o["side"], order_type=o["orderType"], reduce_only=True, close_position=False,
                trigger_price=o["triggerPrice"], quantity=o["quantity"]) for o in self.venue.protection]
            target.intent, target.weight, target.take_profit = work, weight, take
            if work == "close":
                self.req.targets[0] = Target(product="BTCUSDT", intent="close", exit="exit")
            result = self.run_order()
            self.assertEqual(result["status"], "EXECUTED", result)
            self.assertEqual(self.run_order(), result)
            self.assertIn(manual, self.venue.protection)
            active = [o for o in self.venue.protection if o != manual]
            if not weight:
                self.assertFalse(active)
                break
            self.assertEqual([o["orderType"] for o in active], ["STOP_MARKET", "TAKE_PROFIT_MARKET"])
            self.assertEqual([D(o["quantity"]) for o in active], [D(size), D(size)])
            self.assertEqual(D(active[1]["triggerPrice"]), D(take))
            self.assertEqual(result["orders"][0]["takeOrder"], str(active[1]["algoId"]))
        self.assertEqual(len(self.venue.sent), 4)

    def test_take_only_change_keeps_stop_and_verifies_auto_canceled_orders(self):
        self.enable()
        self.req.targets[0].take_profit = 110
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.account["positions"] = [dict(venue_symbol="BTCUSDT", quantity="1", position_side="BOTH", entry_price=100, mark_price=100)]
        self.account["orders"] = [dict(venue_symbol="BTCUSDT", side="SELL", order_id=str(o["algoId"]),
            order_type=o["orderType"], reduce_only=True, close_position=False,
            trigger_price=o["triggerPrice"], quantity="1") for o in self.venue.protection]
        self.req.work = "profit-only"
        self.req.targets[0] = Target(product="BTCUSDT", intent="protect", quantity="1", take_profit=115, exit="profit")
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(len(self.venue.sent), 1)
        self.assertEqual([D(o["triggerPrice"]) for o in self.venue.protection], [D(96), D(115)])
        self.req.work = "exit"
        self.req.targets[0] = Target(product="BTCUSDT", intent="close", exit="exit")
        old = self.venue.protection.pop()
        query = self.venue._request
        def auto_canceled(method, path, params, signed):
            if path == "/papi/v1/um/algo/algoOrder" and str(params["algoId"]) == str(old["algoId"]):
                return dict(old, algoStatus="CANCELED", actualQty="0", actualOrderId=0)
            return query(method, path, params, signed)
        with patch.object(self.venue, "_request", side_effect=auto_canceled):
            self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertFalse(self.venue.protection)

    def test_take_ack_lost_is_queried_once_and_missing_take_never_removes_the_stop(self):
        self.enable()
        self.req.targets[0].take_profit = 112
        self.venue.failure = "take_ack"
        result = self.run_order()
        self.assertEqual(result["status"], "EXECUTED", result)
        self.assertEqual(len(self.venue.protection), 2)
        self.req.work = "missing-profit"
        self.req.targets[0].product = "ETHUSDT"
        self.venue.failure = "take"
        result = self.run_order()
        self.assertEqual(result["status"], "TRIPPED", result)
        self.assertFalse(self.j.grant()["enabled"])
        self.assertEqual([o["orderType"] for o in self.venue.get_open_algo_orders("ETHUSDT")], ["STOP_MARKET"])
        self.assertEqual(self.run_order(), result)
        self.assertEqual(len(self.venue.sent), 2)

    def test_short_take_profit_receipt_cannot_be_mistaken_for_a_stop_or_replayed(self):
        self.enable()
        target = self.req.targets[0]
        target.weight, target.stop, target.take_profit = "-0.1", 104, 92
        result = self.run_order()
        self.assertEqual(result["status"], "EXECUTED", result)
        self.assertEqual([o["side"] for o in self.venue.protection], ["BUY", "BUY"])
        take = self.venue.protection.pop()
        receipt = dict(take, actualOrderId="88", actualQty="1", algoStatus="FINISHED")
        order = dict(symbol="BTCUSDT", orderId="88", side="BUY", status="FILLED", executedQty="1",
                     origQty="1", positionSide="BOTH", reduceOnly=True)
        self.venue.positions["BTCUSDT"] = D(0)
        with (patch.object(self.venue, "_request", side_effect=[receipt, [dict(symbol="BTCUSDT", positionSide="BOTH", positionAmt="0")]]),
              patch.object(self.venue, "get_order", return_value=order),
              patch.object(ex, "commission", return_value=dict(fees={"USDT":".04"}, average="92", realized="8"))):
            ex.reconcile(11)
        ex.reconcile(11)
        events = [n["result"] for n in outstanding(11, []) if n["result"]["status"]=="TAKE_PROFIT"]
        self.assertEqual(len(events), 1)
        row = events[0]["orders"][0]
        self.assertEqual(row["takeFill"]["realized"], "8")
        self.assertNotIn("stopFill", row)
        self.assertEqual(row["remainingProtection"], "stop")
        self.assertEqual(len(self.venue.protection), 1)
        self.req.work = "next"
        self.assertEqual(self.run_order()["status"], "EXECUTED")
        self.assertEqual(len(self.venue.protection), 2)
        self.assertNotIn("remainingProtection", self.j.entries("work")[0])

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
