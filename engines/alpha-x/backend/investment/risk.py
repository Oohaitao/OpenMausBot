"""Feasibility only. This module has no order writer."""
from decimal import Decimal as D
from time import time

from services.trading_plans.portfolio_risk import available_entry_margin, check_limits
from services.trading_risk_policy import RiskLimits, runtime_policy


def assess(snapshot, request):
    now = int(time())
    account = snapshot["portfolio"]
    scope = snapshot["scope"]
    limits = RiskLimits.model_validate(account["limits"])
    policy = runtime_policy(limits, limits.max_leverage)
    blockers = list(account.get("blockers", []))
    if account["status"] != "AVAILABLE":
        blockers.append("CAPITAL_" + account["status"])
    if account.get("balance_observed_at") and not 0 <= now - account["balance_observed_at"] <= 120:
        blockers.append("CAPITAL_STALE")
    if request.expires_at is not None and request.expires_at <= now:
        blockers.append("INTENT_EXPIRED")
    if account.get("positions"):
        blockers.append("POSITION_PROTECTION_UNVERIFIED")
    if account.get("orders"):
        blockers.append("PENDING_ORDERS_NEED_RECONCILIATION")
    equity = D(account.get("venue_reported_equity") or "0")
    available = D(account.get("venue_reported_available") or "0")
    margin = D(account.get("venue_reported_margin") or "0")
    reserve = max(equity * D(str(request.reserve)), D(str(request.reserve_usd)))
    cash = available-reserve
    room = available_entry_margin(equity=equity, cash=cash, margin_used=margin,
        entry_limit=equity * D(str(limits.margin_per_entry)), total_ratio=limits.margin_total)
    if equity <= 0 and account["status"] not in ("MISSING", "UNAVAILABLE"):
        blockers.append("EQUITY_UNAVAILABLE")
    if cash < 0:
        blockers.append("CASH_RESERVE_DEFICIT")
    report = dict(mode="OBSERVATION", snapshot_id=snapshot["id"], at=now, pool=account["pool"],
        actual_status=account["status"], actual_equity_usd=account.get("venue_reported_equity"),
        available_usd=account.get("venue_reported_available"), initial_margin_usd=account.get("venue_reported_margin"),
        reserve_usd=str(reserve) if equity>0 else None, headroom_usd=str(room) if equity>0 else None,
        reserve_fraction=request.reserve, reserve_min_usd=request.reserve_usd,
        cash_shortfall_usd=str(max(D(0), -cash)) if equity>0 else None,
        available_net_of_margin=True, adjustments=[], orders_sent=0, orders_authorized=False,
        execution="NO_SUBMISSION", actual_fill=None, realized_pnl=None, blockers=blockers)
    if not request.targets:
        report["status"] = "NO_INTENT"
        return report
    if request.expires_at is None:
        blockers.append("INTENT_EXPIRY_REQUIRED")
    products = {x["product"]["id"]: x for x in snapshot["instruments"]}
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
        result = dict(product=target.product, weight=target.weight, stop_price=target.stop,
                      max_risk_fraction=target.max_risk, exit=target.exit, quantity_delta=None)
        report["adjustments"].append(result)
        if product["venue"] != account.get("venue"):
            blockers.append("DIFFERENT_VENUE")
        if not bars or not 0 <= now - bars[-1]["close_at"] <= scope["interval"] + 120:
            blockers.append("PRICE_MISSING_OR_STALE")
            continue
        if not fx.get("quote_to_usd") or not fx.get("observed_at") or not 0 <= now - fx["observed_at"] <= 120:
            blockers.append("FX_MISSING_OR_STALE")
            continue
        if equity <= 0:
            continue
        price = D(str(bars[-1]["c"]))
        rate = D(str(fx["quote_to_usd"]))
        multiplier = D(str(product.get("multiplier") or 0))
        if product["kind"] != "PERPETUAL" or min(rate, multiplier, price) <= 0:
            blockers.append("PRODUCT_TERMS_UNCONFIRMED")
            continue
        unit = multiplier*rate
        notional = equity * D(str(target.weight))
        size = notional / (price*unit)
        held = sum((D(p["quantity"]) for p in account.get("positions", []) if p["venue_symbol"] == product["symbol"]), D(0))
        # The read endpoint has absolute remaining order sizes, not signed confirmed deltas.
        # Never subtract an unknown reservation twice.
        outstanding = any(o["venue_symbol"] == product["symbol"] for o in account.get("orders", []))
        delta = None if outstanding else size-held
        result.update(price=str(price), quote=product["currency"], estimate_quantity=str(size),
                      quantity_delta=str(delta) if delta is not None else None, actual_quantity=str(held),
                      notional_usd=str(notional), stress_down_20_usd=str(-notional*D(".2")))
        if target.weight != 0 and (not target.stop or target.max_risk is None or not target.exit.strip()):
            blockers.append("LOSS_BOUND_OR_EXIT_MISSING")
            continue
        stop = D(str(target.stop or price))
        loss = abs(price-stop)*unit*abs(size)
        proposed_margin = abs(notional)/policy.leverage_cap
        if size and ((price-stop)*size <= 0 or abs(price-stop)/price < D(str(limits.stop_min))):
            blockers.append("STOP_DIRECTION_OR_DISTANCE_INVALID")
        if loss > min(equity * D(str(target.max_risk or 0)), proposed_margin * D(str(limits.stop_risk))):
            blockers.append("AI_OR_ACCOUNT_LOSS_LIMIT")
        if proposed_margin > room:
            blockers.append("ENTRY_MARGIN_LIMIT")
        result.update(stress_at_stop_usd=str(loss), estimated_margin_usd=str(proposed_margin))
        reservations.append(dict(symbol=product["symbol"], quantity=size, reference_price=price*unit,
                                 stop_loss=stop*unit, margin=proposed_margin))
    if reservations:
        total = sum(r["margin"] for r in reservations)
        if total > cash:
            blockers.append("CASH_RESERVE_CONFLICT")
        try:
            report["limits"] = check_limits(policy, equity=equity, margin_used=margin, positions=[],
                                            reservations=reservations[:-1], proposed=reservations[-1])
        except ValueError as error:
            blockers.append(str(error))
    if scope.get("feeBps") is None or scope.get("slippageBps") is None:
        blockers.append("COSTS_INCOMPLETE")
    elif len(reservations) == len(request.targets):
        expense = sum(abs(r["quantity"]*r["reference_price"]) for r in reservations) * D(str(
            scope["feeBps"]+scope["slippageBps"])) / 10000
        report["estimated_entry_cost_usd"] = str(expense)
        if expense + sum(r["margin"] for r in reservations) > cash:
            blockers.append("CASH_AFTER_COSTS")
    report["blockers"] = list(dict.fromkeys(blockers))
    report["status"] = "RECONSIDER" if blockers else "OBSERVATION_WITHIN_LIMITS"
    report["precision"] = "ESTIMATE_ONLY"
    return report
