"""Feasibility only. This module has no order writer."""
from decimal import Decimal as D
from fractions import Fraction
from re import fullmatch
from time import time
from typing import Annotated

from pydantic import Field

from services.trading_plans.portfolio_risk import available_entry_margin, check_limits
from services.trading_risk_policy import RiskLimits, runtime_policy, meets_margin_floor
from services.trading_plans.position_kernel import decimal


INTENT_PROTOCOL = "position_v2"
POSITION_DECIMAL = r"^-?(?:0|[1-9][0-9]{0,11})(?:[.][0-9]{1,12})?$"


class Refused(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def dec(value):
    n = D(str(value))
    require(n.is_finite(), "NUMERIC_EVIDENCE_INVALID")
    return n


def verify_take_distance(target, take, reference, limits, leverage):
    require(reference is not None and dec(reference) > 0, "TAKE_PROFIT_REFERENCE_UNAVAILABLE")
    entry = dec(reference)
    require(meets_margin_floor((take-entry)*(1 if target>0 else -1), entry, leverage, limits.take_profit_min),
            "TAKE_PROFIT_DISTANCE_TOO_SMALL")


def verify_exit_prices(target, stop, take, reference, *, leverage, entry_limits=None):
    """Entry floors apply to new exposure only. Never prevent a tighter trailing stop."""
    require(stop > 0 and (reference-stop)*target > 0, "STOP_DIRECTION_INVALID")
    if take is not None:
        require(take > 0 and (take-reference)*target > 0, "TAKE_PROFIT_DIRECTION_INVALID")
    if entry_limits is not None:
        require(meets_margin_floor(abs(reference-stop), reference, leverage, entry_limits.stop_min),
                "STOP_DISTANCE_TOO_SMALL")
        if take is not None:
            verify_take_distance(target, take, reference, entry_limits, leverage)
    return reference


def position_effect(before: D, target: D) -> str:
    """Classify final signed quantities, never the direction of the order used to get there."""
    if not before.is_finite() or not target.is_finite():
        raise ValueError("INVALID_POSITION")
    if target == before:
        return "protect" if before else "noop"
    if not target:
        return "close"
    if not before:
        return "open"
    if (before < 0) != (target < 0):
        return "reverse"
    return "reduce" if target.copy_abs() < before.copy_abs() else "increase"


def intent_error(target):
    """Check untrusted intent fields again at assessment, even for already parsed requests."""
    intent = getattr(target, "intent", None)
    if intent not in ("open", "increase", "reduce", "close", "protect", "reverse"):
        return "INTENT_REQUIRED"
    if getattr(target, "stages", None) != (["close", "open"] if intent == "reverse" else None):
        return "INTENT_STAGES_INVALID"
    quantity, weight = target.quantity, target.weight
    for value in (quantity, weight):
        if value is not None and (not isinstance(value, str) or not fullmatch(POSITION_DECIMAL, value)):
            return "INTENT_DECIMAL_REQUIRED"
    if intent == "close":
        if weight is not None or (quantity is not None and D(quantity) != 0):
            return "INTENT_CLOSE_NONZERO"
    elif (quantity is None) == (weight is None):
        return "INTENT_ONE_SIZE_REQUIRED"
    elif intent == "protect":
        if quantity is None:
            return "INTENT_PROTECTION_QUANTITY_REQUIRED"
        if target.stop is None and target.take_profit is None:
            return "INTENT_PROTECTION_REQUIRED"
    return None


def plain_quantity(value):
    text = format(value, "f") if value else "0"
    return text.rstrip("0").rstrip(".") if "." in text else text


def record_effect(result, held, size):
    effect = position_effect(held, size)
    result.update(target_quantity=plain_quantity(size), effect=effect)
    return result["intent"] == effect


def weight_quantity(weight, equity, price, rate, multiplier, step):
    """Check exact divisibility before converting back to a bounded signed decimal."""
    if not step or decimal(step) <= 0:
        raise ValueError("INTENT_WEIGHT_STEP_REQUIRED")
    units = Fraction(weight) * Fraction(equity) / (Fraction(price) * Fraction(rate) * Fraction(multiplier))
    scaled = units * 10**12
    if scaled.denominator != 1 or abs(scaled.numerator) >= 10**24:
        raise ValueError("INTENT_WEIGHT_INEXACT")
    if (units / Fraction(decimal(step))).denominator != 1:
        raise ValueError("INTENT_LOT_MISMATCH")
    return D(scaled.numerator).scaleb(-12)


class PortfolioLimits(RiskLimits):
    market_leverage_caps: dict[str, Annotated[int, Field(strict=True, ge=1, le=100)]] = Field(default_factory=dict)

    def leverage_for(self, product):
        return self.market_leverage_caps.get(product.get("market"), self.max_leverage)


_CONFLICTS = {
    "VENUE_LEVERAGE_LIMIT", "VENUE_LOT_OR_NOTIONAL_LIMIT", "INTENT_LOT_MISMATCH",
    "CASH_RESERVE_DEFICIT", "CASH_RESERVE_CONFLICT", "CASH_AFTER_COSTS", "ENTRY_MARGIN_LIMIT",
    "ACCOUNT_GROSS_EXPOSURE_LIMIT", "ACCOUNT_MARGIN_LIMIT", "ACCOUNT_STOP_RISK_LIMIT",
    "ACCOUNT_SYMBOL_CONCENTRATION_LIMIT", "STOP_DIRECTION_INVALID",
    "DIFFERENT_VENUE", "TARGET_OUTSIDE_OWNER_LIST", "LOSS_BOUND_OR_EXIT_MISSING",
    "TAKE_PROFIT_DIRECTION_INVALID", "STOP_DISTANCE_TOO_SMALL", "TAKE_PROFIT_DISTANCE_TOO_SMALL",
}


_OBSERVATION_WARNINGS = {
    "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED", "POSITION_PROTECTION_UNVERIFIED",
    "PENDING_ORDERS_NEED_RECONCILIATION", "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE", "COSTS_INCOMPLETE",
    "OBSERVATION_ONLY_CONTRACT", "CROSS_MARKET_UNVERIFIED",
}


def _um_contract(product):
    return (product.get("venue") == "binance" and product.get("kind") == "PERPETUAL"
            and product.get("settlement") in {"USDT", "USDC"})


def executable_contract(product):
    return (_um_contract(product) and product["settlement"] == product.get("currency") == "USDT"
            and decimal(product.get("multiplier") or 0) == 1)


def protected_stop(position, orders, *, tightest=False):
    """Use the weakest full cover for risk, but never relax even a partial tighter stop."""
    qty = decimal(position["quantity"])
    side = "SELL" if qty > 0 else "BUY"
    mark = decimal(position["mark_price"]) if not tightest else None
    stops = [o for o in orders if o["venue_symbol"] == position["venue_symbol"] and o["side"] == side
             and o.get("position_side") in (None, "BOTH", position.get("position_side"))
             and o["order_type"] in ("STOP", "STOP_MARKET") and (o["reduce_only"] or o["close_position"])
             and (o["close_position"] or decimal(o.get("quantity") or 0) > 0)
             and o.get("trigger_price") and decimal(o["trigger_price"]) > 0
             and (tightest or (mark-decimal(o["trigger_price"]))*qty > 0)]
    if tightest and stops:
        return (max if qty > 0 else min)(decimal(o["trigger_price"]) for o in stops)
    if not stops or (not any(o["close_position"] for o in stops)
                     and sum(decimal(o["quantity"] or 0) for o in stops) < abs(qty)):
        return None
    result = (min if qty > 0 else max)(decimal(o["trigger_price"]) for o in stops)
    return result if result > 0 else None


def protection_error(target, held, protection, tightest, orders, symbol):
    """A protection edit must change an actual exit without relaxing the current stop."""
    if target.stop is not None and tightest and (decimal(target.stop) - tightest) * held < 0:
        return "INTENT_STOP_WIDENED"
    if target.intent != "protect":
        return None
    if not protection and target.stop is None:
        return "INTENT_PROTECTION_REQUIRED"
    if target.stop is not None and decimal(target.stop) != protection:
        return None
    if target.take_profit is not None and not any(
        row["venue_symbol"] == symbol and row.get("side") == ("SELL" if held > 0 else "BUY")
        and row.get("order_type") in ("TAKE_PROFIT", "TAKE_PROFIT_MARKET")
        and (row.get("close_position") or row.get("reduce_only") and decimal(row.get("quantity") or 0) >= abs(held))
        and decimal(row.get("trigger_price") or 0) == decimal(target.take_profit) for row in orders
    ):
        return None
    return "INTENT_PROTECTION_UNCHANGED"


def remaining_positions(account, targeted, rates, *, strict):
    """Value each untargeted leg once, using its own settlement conversion and covering stop."""
    remaining, gaps = [], []
    for position in account["positions"]:
        symbol = position["venue_symbol"]
        if symbol in targeted:
            continue
        rate = next((v for currency, v in rates.items() if symbol.endswith(currency)), None)
        if not rate or rate <= 0 or not position.get("mark_price") or decimal(position["mark_price"]) <= 0:
            gaps.append("OTHER_EXPOSURE_UNCONFIRMED")
            continue
        stop = protected_stop(position, account.get("orders") or [])
        if not stop or stop <= 0:
            gaps.append("POSITION_PROTECTION_UNVERIFIED")
            stop = None
        if strict and not symbol.endswith("USDT"):
            gaps.append("OTHER_EXPOSURE_UNCONFIRMED")
        remaining.append(dict(symbol=symbol, quantity=position["quantity"],
                              reference_price=decimal(position["mark_price"])*rate,
                              stop_loss=stop*rate if stop else None))
    return remaining, gaps


def _position_legs(account, product):
    long = short = D(0)
    for row in account["positions"]:
        if row.get("venue", account["venue"]) != product["venue"] or row["venue_symbol"] != product["symbol"]:
            continue
        amount = decimal(row["quantity"])
        side = row.get("position_side")
        if side == "SHORT" or (side != "LONG" and amount < 0):
            short += abs(amount)
        else:
            long += abs(amount)
    return long, short


def one_way_positions(account):
    """Do not net duplicate rows, foreign products or hedge-mode legs into an apparent flat position."""
    seen = set()
    for row in account.get("positions") or []:
        symbol = row.get("venue_symbol")
        if (not symbol or symbol in seen or not isinstance(row.get("quantity"), str)
                or row.get("venue", account["venue"]) != account["venue"]
                or row.get("position_side") not in (None, "BOTH")):
            return False
        seen.add(symbol)
    return all(row.get("venue_symbol") and row.get("position_side") in (None, "BOTH")
               and row.get("venue", account["venue"]) == account["venue"] for row in account.get("orders") or [])


def assess(snapshot, request):
    if any(getattr(target, "max_risk", None) is not None for target in request.targets):
        raise ValueError("ACCOUNT_RISK_OVERRIDE_FORBIDDEN")
    now = int(time())
    protocol = getattr(request, "intent_protocol", None)
    versioned = protocol == INTENT_PROTOCOL
    account = snapshot["portfolio"]
    scope = snapshot["scope"]
    limits = PortfolioLimits.model_validate(account["limits"])
    policy = runtime_policy(limits, limits.max_leverage)
    blockers = list(account.get("blockers", []))
    if not versioned and (protocol is not None or any(getattr(t, "intent", None) for t in request.targets)):
        blockers.append("INTENT_PROTOCOL_REQUIRED")
    if versioned and request.targets and not one_way_positions(account):
        blockers.append("INTENT_POSITION_AMBIGUOUS")
    required = set(scope.get("required", []))
    absent = sorted({s for i in snapshot["instruments"] for s in i.get("missing", []) if s in required})
    if absent:
        blockers.append("REQUIRED_MISSING:" + ",".join(absent))
    products = {x["product"]["id"]: x for x in snapshot["instruments"]}
    # 核算范围仍由本人选择，警告不扩大资金覆盖范围。
    selected = account.get("execution_account_id") is not None
    local = ((selected or getattr(request, "assessment_scope", "ACCOUNT") == "BINANCE_UM") and account.get("venue") == "binance"
             and account.get("position_scope") == "BINANCE_UM" and bool(request.targets)
             and all(_um_contract(products.get(t.product, {}).get("product", {})) for t in request.targets))
    if selected and request.targets:
        if not local:
            blockers.append("EXPOSURE_READ_INCOMPLETE")
        else:
            blockers = [b for b in blockers if b != "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"]
    if account["status"] != "AVAILABLE":
        blockers.append("CAPITAL_" + account["status"])
    balance_at = account.get("balance_observed_at")
    if account["status"] == "AVAILABLE" and not balance_at:
        blockers.append("CAPITAL_INCOMPLETE")
    if balance_at and not 0 <= now - balance_at <= 120:
        blockers.append("CAPITAL_STALE")
    if request.expires_at is not None and request.expires_at <= now:
        blockers.append("INTENT_EXPIRED")
    if account.get("positions") and any(not p.get("mark_price") or not protected_stop(p, account.get("orders") or [])
                                        for p in account["positions"]):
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
    equity = decimal(account.get("venue_reported_equity") or "0")
    available = decimal(account.get("venue_reported_available") or "0")
    margin = decimal(account.get("venue_reported_margin") or "0")
    reserve = max(equity * D(str(request.reserve)), D(str(request.reserve_usd)))
    cash = available-reserve
    room = available_entry_margin(equity=equity, cash=cash, margin_used=margin,
        entry_limit=equity * limits.entry_margin_cap, total_ratio=limits.total_margin_cap)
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
        estimated_trade_cost_usd=None, estimated_entry_cost_usd=None, version="portfolio/6", risk_parameters=limits.model_dump(exclude={"market_leverage_caps"}),
        market_leverage_caps=limits.market_leverage_caps,
        assessment_scope="BINANCE_UM" if local else "ACCOUNT",
        valid_until=None, expires_at=request.expires_at)
    if versioned:
        report.update(version="portfolio/7", intent_protocol=INTENT_PROTOCOL)
    deadlines = [balance_at + 120] if capital_known else []
    if request.expires_at:
        deadlines.append(request.expires_at - 1)

    def finish():
        # 仅观察测算允许保留未覆盖项，原始缺口和未知成本仍如实展示。
        reasons = report["blockers"] = list(dict.fromkeys(blockers))
        conflicts = report["conflicts"] = [code for code in reasons if code in _CONFLICTS
            or code.startswith("INTENT_") and code not in ("INTENT_EXPIRED", "INTENT_EXPIRY_REQUIRED")]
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

    if not request.targets or "INTENT_PROTOCOL_REQUIRED" in blockers or "INTENT_POSITION_AMBIGUOUS" in blockers:
        return finish()
    if request.expires_at is None:
        blockers.append("INTENT_EXPIRY_REQUIRED")
    cost_rate = None
    if scope.get("feeBps") is not None and scope.get("slippageBps") is not None:
        cost_rate = (D(str(scope["feeBps"])) + D(str(scope["slippageBps"]))) / 10000
    reservations = []
    used = set()
    targeted, rates = set(), {}
    for instrument in products.values():
        fx = instrument.get("fx") or {}
        currency = instrument["product"].get("currency")
        if (currency in ("USDT","USDC") and fx.get("quote_to_usd") and fx.get("observed_at")
                and fx["observed_at"] <= snapshot["as_of"] and 0 <= now - fx["observed_at"] <= 120):
            rates[currency] = max(rates.get(currency, D(0)), D(str(fx["quote_to_usd"])))
    for target in request.targets:
        if target.product not in products or target.product in used:
            raise ValueError("INVALID_OR_DUPLICATED_PRODUCT")
        used.add(target.product)
        item = products[target.product]
        product = item["product"]
        bars = item["data"].get("bars", [])
        fx = item["fx"]
        result = dict(product=target.product, weight=target.weight, stop_price=target.stop, take_profit=getattr(target, "take_profit", None),
                      exit=target.exit, quantity_delta=None,
                      actual_quantity=None, long_quantity=None, short_quantity=None, gross_quantity=None,
                      trade_side=None, turnover_usd=None, estimated_trade_cost_usd=None,
                      incremental_margin_usd=None,
                      holding_cost_usd=None, holding_cost_basis="FUNDING_SETTLEMENT_UNVERIFIED")
        report["adjustments"].append(result)
        if versioned:
            issue = intent_error(target)
            if issue:
                blockers.append(issue)
                continue
            result.update(intent=target.intent, stages=list(target.stages) if target.stages else None)
        result["contract_executable"] = executable_contract(product)
        if not result["contract_executable"]:
            blockers.append("OBSERVATION_ONLY_CONTRACT")
        if product["symbol"] in targeted:
            raise ValueError("DUPLICATE_SYMBOL")
        targeted.add(product["symbol"])
        if product["venue"] != account.get("venue"):
            blockers.append("DIFFERENT_VENUE")
            continue
        # A frozen signed position can still explain the intended direction.
        # Never price it or grant validity from stale capital.
        if account.get("positions") is None or (not capital_known and not
                (versioned and target.weight is None and account["status"] == "AVAILABLE")):
            continue
        long, short = _position_legs(account, product)
        held = long - short
        result.update(actual_quantity=plain_quantity(held) if versioned else str(held), long_quantity=str(long), short_quantity=str(short),
                      gross_quantity=str(long + short))
        if long and short:
            blockers.append("HEDGE_LEGS_NEED_RECONCILIATION")
        if versioned and target.weight is None:
            # A signed lot mismatch is conclusive even if pricing or protection is unavailable.
            size = D(0) if target.intent == "close" else D(target.quantity)
            if not record_effect(result, held, size):
                blockers.append("INTENT_POSITION_MISMATCH")
                continue
        if not capital_known:
            continue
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
        price = decimal(bars[-1]["c"])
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
            price = decimal(ticker["last_price"])
            deadlines.append(ticker["t"] + 120)
            result["price_source"] = quote["source"]
        rate = decimal(fx["quote_to_usd"])
        multiplier = decimal(product.get("multiplier") or 0)
        if product["kind"] != "PERPETUAL" or min(rate, multiplier, price) <= 0:
            blockers.append("PRODUCT_TERMS_UNCONFIRMED")
            continue
        unit = multiplier*rate
        quantity = getattr(target, "quantity", None)
        terms = item.get("trading_terms") or {}
        if versioned:
            if target.weight is not None:
                basis = decimal(request.snapshot["portfolio"].get("venue_reported_equity") or 0)
                if basis <= 0:
                    blockers.append("EQUITY_UNAVAILABLE")
                    continue
                try:
                    size = weight_quantity(target.weight, basis, price, rate, multiplier, terms.get("step_size"))
                except ValueError as error:
                    blockers.append(str(error))
                    continue
                result["weight_equity_usd"] = str(basis)
                if not record_effect(result, held, size):
                    blockers.append("INTENT_POSITION_MISMATCH")
                    continue
            if size and terms.get("tick_size") is not None:
                tick = decimal(terms["tick_size"])
                if tick <= 0 or any(decimal(value) % tick for value in (target.stop, target.take_profit) if value is not None):
                    blockers.append("INTENT_PRICE_PRECISION")
                    continue
            notional = size * price * unit
        elif quantity is not None:
            size = D(quantity)
            notional = size * price * unit
            result.update(target_quantity=quantity, weight=float(notional/equity))
        else:
            notional = equity * D(str(target.weight))
            size = notional / (price*unit)
        if scope.get("target_products") is not None and target.product not in scope["target_products"]:
            # A removed asset may still be reduced or closed, never enlarged or reversed.
            if size * held < 0 or abs(size) > abs(held):
                blockers.append("TARGET_OUTSIDE_OWNER_LIST")
        if size == 0:
            result.update(holding_cost_usd="0", holding_cost_basis="NO_TARGET_EXPOSURE")
        cap = limits.leverage_for(product)
        observed = terms.get("venue_leverage")
        leverage = min(cap, observed) if isinstance(observed, int) and observed > 0 else cap
        proposed_margin = abs(size)*price*unit/leverage
        result.update(market_leverage_cap=cap, venue_leverage=observed,
                      margin_basis="VENUE" if observed == leverage else "CAP_ESTIMATE")
        result.update(price=str(price), quote=product["currency"], estimate_quantity=plain_quantity(size) if versioned else str(size),
                      notional_usd=str(notional), estimated_margin_usd=str(proposed_margin))
        # 按已成交持仓估算，不假设挂单已成交。仍须核对目标的止损和保证金。
        if account.get("orders") is None or (long and short):
            continue
        delta = size - held
        turnover = abs(delta * price * unit)
        # Never credit a future margin release. On a reversal, reserve the whole new leg.
        added = abs(size) if size * held < 0 else max(D(0), abs(size) - abs(held))
        if added and (cap < limits.min_leverage or (observed is not None and
                (type(observed) is not int or not limits.min_leverage <= observed <= cap))):
            blockers.append("VENUE_LEVERAGE_LIMIT")
        if (versioned or quantity is not None) and terms.get("step_size"):
            step = decimal(terms["step_size"])
            if versioned and (step <= 0 or held % step or size % step):
                blockers.append("INTENT_LOT_MISMATCH")
            for leg in (abs(held), abs(size)) if held*size < 0 else (abs(delta),):
                if not versioned and leg and (step <= 0 or leg % step):
                    blockers.append("INTENT_LOT_MISMATCH")
                if leg and leg < decimal(terms.get("min_qty") or 0):
                    blockers.append("VENUE_LOT_OR_NOTIONAL_LIMIT")
        incremental = added * price * unit / leverage
        if turnover and cost_rate is None:
            blockers.append("COSTS_INCOMPLETE")
        cost = D(0) if not turnover else turnover * cost_rate if cost_rate is not None else None
        result.update(quantity_delta=plain_quantity(delta) if versioned else str(delta),
                      trade_side="BUY" if delta > 0 else "SELL" if delta < 0 else "NONE",
                      turnover_usd=str(turnover), incremental_margin_usd=str(incremental),
                      estimated_trade_cost_usd=str(cost) if cost is not None else None)
        if added and (not target.stop or not target.exit.strip()):
            blockers.append("LOSS_BOUND_OR_EXIT_MISSING")
            continue
        held_row = next((p for p in account["positions"] if p["venue_symbol"] == product["symbol"]), None)
        protection = protected_stop(held_row, account.get("orders") or []) if held_row and held_row.get("mark_price") else None
        if versioned and held * size > 0:
            tightest = protected_stop(held_row, account["orders"], tightest=True) if held_row else None
            issue = protection_error(target, held, protection, tightest, account["orders"], product["symbol"])
            if issue:
                blockers.append(issue)
                continue
            if protection:
                protection = tightest
        stop = D(str(target.stop)) if target.stop else protection
        fee = dec(scope.get("feeBps") or 0)/10000
        loss = (abs(price-stop)+fee*(price+stop))*unit*abs(size) if stop else None
        if size and not stop:
            blockers.append("POSITION_PROTECTION_UNVERIFIED")
        elif size:
            take = dec(target.take_profit) if getattr(target, "take_profit", None) is not None else None
            try:
                verify_exit_prices(size, stop, take, price, leverage=leverage, entry_limits=limits if added else None)
                if not added and take is not None:
                    verify_take_distance(size, take, (held_row or {}).get("entry_price"), limits, leverage)
            except Refused as error:
                blockers.append(str(error))
        if loss is not None and loss > proposed_margin * limits.stop_risk_cap:
            blockers.append("ACCOUNT_STOP_RISK_LIMIT")
        if incremental > room:
            blockers.append("ENTRY_MARGIN_LIMIT")
        result.update(stress_at_stop_usd=str(loss) if loss is not None else None)
        reservations.append(dict(symbol=product["symbol"], quantity=size, reference_price=price*unit,
                                 stop_loss=stop*unit if stop else None, margin=incremental))
    if len(reservations) == len(request.targets):
        remaining, gaps = remaining_positions(account, targeted, rates, strict=False)
        blockers.extend(gaps)
        spot = account.get("verified_spot_usd")
        report["limits_scope"] = "ACCOUNT" if spot is not None and not gaps else "BINANCE_UM_PARTIAL" if gaps else "BINANCE_UM"
        if account.get("venue") != "binance":
            report["limits_scope"] = "PARTIAL"
        report["other_positions"] = len(remaining)
        if spot is not None:
            report["cross_market_at"] = account.get("cross_market_at")
        if account.get("cross_market_gap"):
            report["cross_market_gap"] = account["cross_market_gap"]
            blockers.append("CROSS_MARKET_UNVERIFIED")
        total = sum(r["margin"] for r in reservations)
        if total > cash:
            blockers.append("CASH_RESERVE_CONFLICT")
        try:
            report["limits"] = check_limits(policy, equity=equity, margin_used=margin, positions=remaining,
                                            reservations=reservations[:-1], proposed=reservations[-1],
                                            spot_usd=spot, observation=True)
        except ValueError as error:
            blockers.append(str(error))
    if all(row["estimated_trade_cost_usd"] is not None for row in report["adjustments"]):
        expense = sum(D(row["estimated_trade_cost_usd"]) for row in report["adjustments"])
        report["estimated_trade_cost_usd"] = str(expense)
        report["estimated_entry_cost_usd"] = str(expense)
        if expense + sum(D(row["incremental_margin_usd"]) for row in report["adjustments"]) > cash:
            blockers.append("CASH_AFTER_COSTS")
    report["precision"] = "EXACT_TARGET" if versioned else "ESTIMATE_ONLY"
    return finish()
