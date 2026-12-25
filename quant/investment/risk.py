"""Feasibility only. This module has no order writer."""
from decimal import Decimal as D
from time import time

from services.trading_plans.portfolio_risk import available_entry_margin, check_limits
from services.trading_risk_policy import RiskLimits, runtime_policy


_CONFLICTS = {
    "CASH_RESERVE_DEFICIT", "CASH_RESERVE_CONFLICT", "CASH_AFTER_COSTS", "ENTRY_MARGIN_LIMIT",
    "ACCOUNT_GROSS_EXPOSURE_LIMIT", "ACCOUNT_MARGIN_LIMIT", "ACCOUNT_STOP_RISK_LIMIT",
    "ACCOUNT_SYMBOL_CONCENTRATION_LIMIT", "AI_OR_ACCOUNT_LOSS_LIMIT", "STOP_DIRECTION_OR_DISTANCE_INVALID",
    "DIFFERENT_VENUE", "TARGET_OUTSIDE_OWNER_LIST", "LOSS_BOUND_OR_EXIT_MISSING",
    "TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID",
}


_OBSERVATION_WARNINGS = {
    "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED", "POSITION_PROTECTION_UNVERIFIED",
    "PENDING_ORDERS_NEED_RECONCILIATION", "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE", "COSTS_INCOMPLETE",
}


def _um_contract(product):
    return (product.get("venue") == "binance" and product.get("kind") == "PERPETUAL"
            and product.get("settlement") in {"USDT", "USDC"})


def _position_legs(account, product):
    long = short = D(0)
    for row in account["positions"]:
        if row.get("venue", account["venue"]) != product["venue"] or row["venue_symbol"] != product["symbol"]:
            continue
        amount = D(row["quantity"])
        side = row.get("position_side")
        if side == "SHORT" or (side != "LONG" and amount < 0):
            short += abs(amount)
        else:
            long += abs(amount)
    return long, short


def assess(snapshot, request):
    now = int(time())
    account = snapshot["portfolio"]
    scope = snapshot["scope"]
    limits = RiskLimits.model_validate(account["limits"])
    policy = runtime_policy(limits, limits.max_leverage)
    blockers = list(account.get("blockers", []))
    required = set(scope.get("required", []))
    absent = sorted({s for i in snapshot["instruments"] for s in i.get("missing", []) if s in required})
    if absent:
        blockers.append("REQUIRED_MISSING:" + ",".join(absent))
    products = {x["product"]["id"]: x for x in snapshot["instruments"]}
    # 核算范围仍由本人选择，警告不扩大资金覆盖范围。
    local = (getattr(request, "assessment_scope", "ACCOUNT") == "BINANCE_UM" and account.get("venue") == "binance"
             and account.get("position_scope") == "BINANCE_UM" and bool(request.targets)
             and all(_um_contract(products.get(t.product, {}).get("product", {})) for t in request.targets))
    if account["status"] != "AVAILABLE":
        blockers.append("CAPITAL_" + account["status"])
    balance_at = account.get("balance_observed_at")
    if account["status"] == "AVAILABLE" and not balance_at:
        blockers.append("CAPITAL_INCOMPLETE")
    if balance_at and not 0 <= now - balance_at <= 120:
        blockers.append("CAPITAL_STALE")
    if request.expires_at is not None and request.expires_at <= now:
        blockers.append("INTENT_EXPIRED")
    if account.get("positions"):
        blockers.append("POSITION_PROTECTION_UNVERIFIED")
    if account.get("orders"):
        blockers.append("PENDING_ORDERS_NEED_RECONCILIATION")
    if account["status"] == "AVAILABLE" and (account.get("positions") is None or account.get("orders") is None):
        blockers.append("EXPOSURE_READ_INCOMPLETE")
    # No cash verdict or headroom estimate without a complete, current balance.
    capital_known = account["status"] == "AVAILABLE" and balance_at and "CAPITAL_STALE" not in blockers and all(
        account.get("venue_reported_" + field) is not None for field in ("equity", "available", "margin"))
    if not capital_known and balance_at and account["status"] == "AVAILABLE" and "CAPITAL_STALE" not in blockers:
        blockers.append("CAPITAL_INCOMPLETE")
    equity = D(account.get("venue_reported_equity") or "0")
    available = D(account.get("venue_reported_available") or "0")
    margin = D(account.get("venue_reported_margin") or "0")
    reserve = max(equity * D(str(request.reserve)), D(str(request.reserve_usd)))
    cash = available-reserve
    room = available_entry_margin(equity=equity, cash=cash, margin_used=margin,
        entry_limit=equity * D(str(limits.margin_per_entry)), total_ratio=limits.margin_total)
    if equity <= 0 and account["status"] not in ("MISSING", "UNAVAILABLE"):
        blockers.append("EQUITY_UNAVAILABLE")
    if capital_known and cash < 0:
        blockers.append("CASH_RESERVE_DEFICIT")
    report = dict(mode="OBSERVATION", snapshot_id=snapshot["id"], at=now, pool=account["pool"],
        actual_status=account["status"], actual_equity_usd=account.get("venue_reported_equity"),
        available_usd=account.get("venue_reported_available"), initial_margin_usd=account.get("venue_reported_margin"),
        reserve_usd=str(reserve) if capital_known and equity>0 else None,
        headroom_usd=str(room) if capital_known and equity>0 else None,
        reserve_fraction=request.reserve, reserve_min_usd=request.reserve_usd,
        cash_shortfall_usd=str(max(D(0), -cash)) if capital_known and equity>0 else None,
        available_net_of_margin=True, adjustments=[], orders_sent=0, orders_authorized=False,
        execution="NO_SUBMISSION", actual_fill=None, realized_pnl=None, blockers=blockers,
        estimated_trade_cost_usd=None, estimated_entry_cost_usd=None, version="portfolio/5", risk_parameters=limits.model_dump(),
        assessment_scope="BINANCE_UM" if local else "ACCOUNT",
        valid_until=None, expires_at=request.expires_at)
    deadlines = [balance_at + 120] if capital_known else []
    if request.expires_at:
        deadlines.append(request.expires_at - 1)

    def finish():
        # 仅观察测算允许保留未覆盖项，原始缺口和未知成本仍如实展示。
        reasons = report["blockers"] = list(dict.fromkeys(blockers))
        conflicts = report["conflicts"] = [code for code in reasons if code in _CONFLICTS]
        warnings = report["warnings"] = [code for code in reasons if code in _OBSERVATION_WARNINGS]
        missing = report["missing"] = [code for code in reasons if code not in conflicts and code not in warnings]
        if not request.targets:
            report["status"] = "NO_INTENT"
        elif conflicts:
            report["status"] = "RECONSIDER"
        elif missing:
            report["status"] = "INSUFFICIENT_DATA"
        elif warnings:
            report["status"] = "OBSERVATION_WITH_WARNINGS"
        else:
            report["status"] = "OBSERVATION_WITHIN_LIMITS"
        if capital_known and (not request.targets or request.expires_at and not missing):
            report["valid_until"] = min(deadlines)
        return report

    if not request.targets:
        return finish()
    if request.expires_at is None:
        blockers.append("INTENT_EXPIRY_REQUIRED")
    cost_rate = None
    if scope.get("feeBps") is not None and scope.get("slippageBps") is not None:
        cost_rate = (D(str(scope["feeBps"])) + D(str(scope["slippageBps"]))) / 10000
    reservations = []
    used = set()
    for target in request.targets:
        if target.product not in products or target.product in used:
            raise ValueError("INVALID_OR_DUPLICATED_PRODUCT")
        used.add(target.product)
        item = products[target.product]
        product = item["product"]
        bars = item["data"].get("bars", [])
        fx = item["fx"]
        result = dict(product=target.product, weight=target.weight, stop_price=target.stop, take_profit=getattr(target, "take_profit", None),
                      max_risk_fraction=target.max_risk, exit=target.exit, quantity_delta=None,
                      actual_quantity=None, long_quantity=None, short_quantity=None, gross_quantity=None,
                      trade_side=None, turnover_usd=None, estimated_trade_cost_usd=None,
                      stress_up_20_usd=None, stress_down_20_usd=None, incremental_margin_usd=None,
                      holding_cost_usd=None, holding_cost_basis="FUNDING_SETTLEMENT_UNVERIFIED")
        report["adjustments"].append(result)
        if product["venue"] != account.get("venue"):
            blockers.append("DIFFERENT_VENUE")
            continue
        if not capital_known or account.get("positions") is None:
            continue
        long, short = _position_legs(account, product)
        held = long - short
        result.update(actual_quantity=str(held), long_quantity=str(long), short_quantity=str(short),
                      gross_quantity=str(long + short))
        if long and short:
            blockers.append("HEDGE_LEGS_NEED_RECONCILIATION")
        if (not bars or bars[-1].get("available_at") is None
                or not bars[-1]["close_at"] <= bars[-1]["available_at"] <= snapshot["as_of"]
                or not 0 <= now - bars[-1]["close_at"] <= scope["interval"] + 120):
            blockers.append("PRICE_MISSING_OR_STALE")
            continue
        if (not fx.get("quote_to_usd") or not fx.get("observed_at") or fx["observed_at"] > snapshot["as_of"]
                or not 0 <= now - fx["observed_at"] <= 120):
            blockers.append("FX_MISSING_OR_STALE")
            continue
        if equity <= 0:
            continue
        deadlines.extend((bars[-1]["close_at"] + scope["interval"] + 120, fx["observed_at"] + 120))
        price = D(str(bars[-1]["c"]))
        # A shared research bar cannot price an order on another venue.
        if bars[-1].get("source", product["venue"]) != product["venue"]:
            quote = item.get("quote") or {}
            ticker = quote.get("ticker") or {}
            if (quote.get("venue") != product["venue"] or quote.get("product") != target.product
                    or quote.get("currency") != product["currency"] or not ticker.get("last_price")
                    or not 0 < ticker.get("t", 0) <= ticker.get("available_at", 0) <= snapshot["as_of"]
                    or not 0 <= now - ticker["t"] <= 120):
                blockers.append("PRICE_MISSING_OR_STALE")
                continue
            price = D(str(ticker["last_price"]))
            deadlines.append(ticker["t"] + 120)
            result["price_source"] = quote["source"]
        rate = D(str(fx["quote_to_usd"]))
        multiplier = D(str(product.get("multiplier") or 0))
        if product["kind"] != "PERPETUAL" or min(rate, multiplier, price) <= 0:
            blockers.append("PRODUCT_TERMS_UNCONFIRMED")
            continue
        unit = multiplier*rate
        notional = equity * D(str(target.weight))
        size = notional / (price*unit)
        if scope.get("target_products") is not None and target.product not in scope["target_products"]:
            # A removed asset may still be reduced or closed, never enlarged or reversed.
            if size * held < 0 or abs(size) > abs(held):
                blockers.append("TARGET_OUTSIDE_OWNER_LIST")
        if size == 0:
            result.update(holding_cost_usd="0", holding_cost_basis="NO_TARGET_EXPOSURE")
        proposed_margin = abs(notional)/policy.leverage_cap
        result.update(price=str(price), quote=product["currency"], estimate_quantity=str(size),
                      notional_usd=str(notional), estimated_margin_usd=str(proposed_margin),
                      stress_down_20_usd=str(-notional*D(".2")), stress_up_20_usd=str(notional*D(".2")))
        # 按已成交持仓估算，不假设挂单已成交。仍须核对目标的止损和保证金。
        if account.get("orders") is None or (long and short):
            continue
        delta = size - held
        turnover = abs(delta * price * unit)
        # Never credit a future margin release. On a reversal, reserve the whole new leg.
        added = abs(size) if size * held < 0 else max(D(0), abs(size) - abs(held))
        incremental = added * price * unit / policy.leverage_cap
        if turnover and cost_rate is None:
            blockers.append("COSTS_INCOMPLETE")
        cost = D(0) if not turnover else turnover * cost_rate if cost_rate is not None else None
        result.update(quantity_delta=str(delta), trade_side="BUY" if delta > 0 else "SELL" if delta < 0 else "NONE",
                      turnover_usd=str(turnover), incremental_margin_usd=str(incremental),
                      estimated_trade_cost_usd=str(cost) if cost is not None else None)
        if added and (not target.stop or target.max_risk is None or not target.exit.strip()):
            blockers.append("LOSS_BOUND_OR_EXIT_MISSING")
            continue
        stop = D(str(target.stop or price))
        loss = abs(price-stop)*unit*abs(size)
        if size and target.stop and ((price-stop)*size <= 0 or abs(price-stop)/price < D(str(limits.stop_min))):
            blockers.append("STOP_DIRECTION_OR_DISTANCE_INVALID")
        if size and getattr(target, "take_profit", None) is not None:
            take = D(str(target.take_profit))
            if (take-price)*size <= 0 or abs(take-price)/price < D(str(limits.take_profit_min)):
                blockers.append("TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID")
        if loss > min(equity * D(str(target.max_risk if target.max_risk is not None else 1)),
                      proposed_margin * D(str(limits.stop_risk))):
            blockers.append("AI_OR_ACCOUNT_LOSS_LIMIT")
        if incremental > room:
            blockers.append("ENTRY_MARGIN_LIMIT")
        result.update(stress_at_stop_usd=str(loss))
        reservations.append(dict(symbol=product["symbol"], quantity=size, reference_price=price*unit,
                                 stop_loss=stop*unit, margin=incremental))
    if len(reservations) == len(request.targets):
        report["limits_scope"] = "TARGETS_ONLY"
        total = sum(r["margin"] for r in reservations)
        if total > cash:
            blockers.append("CASH_RESERVE_CONFLICT")
        try:
            report["limits"] = check_limits(policy, equity=equity, margin_used=margin, positions=[],
                                            reservations=reservations[:-1], proposed=reservations[-1])
        except ValueError as error:
            blockers.append(str(error))
    if all(row["estimated_trade_cost_usd"] is not None for row in report["adjustments"]):
        expense = sum(D(row["estimated_trade_cost_usd"]) for row in report["adjustments"])
        report["estimated_trade_cost_usd"] = str(expense)
        report["estimated_entry_cost_usd"] = str(expense)
        if expense + sum(D(row["incremental_margin_usd"]) for row in report["adjustments"]) > cash:
            blockers.append("CASH_AFTER_COSTS")
    report["precision"] = "ESTIMATE_ONLY"
    return finish()
