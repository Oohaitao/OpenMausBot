"""Execution of already assessed, current formal mandates. No model-facing writer."""
import json
from contextlib import closing
from decimal import Decimal as D
from threading import Lock
from time import time

from database.connection import read_engine
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_plans.portfolio_risk import check_limits
from services.trading_market_capital import binance_other_exposure
from services.trading_risk_policy import runtime_policy
from .authorization import binding, client_for, grant_group
from .facts import _group, account_limits, capital, products
from .live_ledger import Journal, business_day, client_id, database, entry_margin
from .risk import PortfolioLimits, assess, executable_contract, protected_stop, remaining_positions

# Single Home API process. The transaction also rejects an in-flight intent after a restart.
_locks = {}


def pool_lock(key):
    return _locks.setdefault(key, Lock())


class Refused(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def dec(value):
    n = D(str(value))
    require(n.is_finite(), "NUMERIC_EVIDENCE_INVALID")
    return n



def venue_terms(client, symbol):
    cfg = client._request("GET", "/papi/v1/um/symbolConfig", {"symbol": symbol}, signed=True)
    leverage = next((int(r["leverage"]) for r in cfg if r["symbol"] == symbol), 0)
    fee = client._request("GET", "/papi/v1/um/commissionRate", {"symbol": symbol}, signed=True)
    return leverage, dec(fee["takerCommissionRate"])


def verify_exit_prices(target, stop, take, upper, lower, limits):
    worst, nearest = (upper, lower) if target > 0 else (lower, upper)
    require(stop > 0 and (nearest-stop)*target > 0 and abs(nearest-stop) >= nearest*dec(limits.stop_min),
            "STOP_DIRECTION_OR_DISTANCE_INVALID")
    if take is not None:
        require(take > 0 and (take-worst)*target > 0 and abs(take-worst) >= worst*dec(limits.take_profit_min),
                "TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID")
    return worst


def build_orders(j, work, snapshot, report, client, *, wallet, original_equity=None):
    """Validate the whole basket before reserving the first leg. Never scale to a risk limit."""
    account = snapshot["portfolio"]
    limits = PortfolioLimits.model_validate(account["limits"])
    policy = runtime_policy(limits, limits.max_leverage)
    equity = dec(account["venue_reported_equity"])
    margin = dec(account["venue_reported_margin"])
    cash = dec(account["venue_reported_available"]) - dec(report["reserve_usd"])
    require("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" not in account["blockers"], "PROTECTION_READ_FAILED")
    require(all(o["reduce_only"] or o["close_position"] for o in account["orders"]), "PENDING_OPEN_ORDER")
    require(all(p.get("position_side") in (None, "BOTH") for p in account["positions"]), "HEDGE_MODE")
    assets = {i["product"]["id"]: i for i in snapshot["instruments"]}
    held = {p["venue_symbol"]: p for p in account["positions"]}
    targeted = set()
    plans, reservations = [], []
    costs = D(0)
    usdt_usd = None
    for row in report["adjustments"]:
        item = assets[row["product"]]
        product = item["product"]
        symbol = product["symbol"]
        require(executable_contract(product), "UNSUPPORTED_CONTRACT")
        require(symbol not in targeted, "DUPLICATE_SYMBOL")
        targeted.add(symbol)
        previous = dec(row["actual_quantity"])
        target = dec(row["estimate_quantity"])
        position = held.get(symbol)
        require(previous == dec(position["quantity"] if position else 0), "POSITION_CHANGED")
        added = abs(target) if previous*target < 0 else max(D(0), abs(target)-abs(previous))
        reduction = abs(previous) if previous*target < 0 else max(D(0), abs(previous)-abs(target))
        price = dec(row["price"])
        mark = dec(client.get_mark_price(symbol))
        deviation = dec(limits.entry_deviation)
        rate = dec(item["fx"]["quote_to_usd"])
        require(rate > 0 and product["currency"] == "USDT", "FX_CHANGED")
        usdt_usd = max(usdt_usd or rate, rate)
        require(mark > 0 and abs(mark-price) <= price*deviation, "ENTRY_DEVIATION_LIMIT")
        precision = client._get_precision(symbol)
        exact = row.get("target_quantity") is not None
        if exact:
            require(target == dec(row["target_quantity"]), "ORDER_TERMS_CHANGED")
        if not exact and original_equity is not None and original_equity != equity and target:
            # A mark-to-market tick is harmless only when it leaves the side and venue lot unchanged.
            original = original_equity * dec(row["weight"]) / (price * rate)
            step = dec(precision["step_size"])
            require((original-previous) * (target-previous) > 0 and
                    (original-previous) // step == (target-previous) // step, "CAPITAL_CHANGED")
        leverage, fee = venue_terms(client, symbol)
        require(leverage > 0 and (not added or leverage <= limits.leverage_for(product)), "VENUE_LEVERAGE_LIMIT")
        if added and row.get("venue_leverage") is not None:
            require(leverage == row["venue_leverage"], "ORDER_TERMS_CHANGED")
        require(fee >= 0, "FEE_UNAVAILABLE")
        fee = max(fee, dec(snapshot["scope"].get("feeBps") or 0)/10000)
        upper, lower = price*(1+deviation), price*(1-deviation)
        unit = upper*rate
        # Use the venue leverage for cash; the setting is an upper bound, never a request to change it.
        need = added*unit/leverage
        require(need <= equity*dec(limits.margin_per_entry), "ENTRY_MARGIN_LIMIT")
        stop = take = old_take = None
        old_stop = protected_stop(position, account["orders"]) if position else None
        if previous:
            managed = j.db.execute("""SELECT json_extract(detail,'$.takeProfit') FROM orders
                                   WHERE owner=? AND pool=? AND state IN ('PROTECTED','REPLACEMENT')
                                   AND json_extract(detail,'$.symbol')=?""", (*j.key, symbol)).fetchall()
            require(len(managed) <= 1, "PRIOR_ORDER_UNCONFIRMED")
            if managed and managed[0][0]:
                old_take = dec(managed[0][0])
        if target:
            stop = dec(row["stop_price"]) if row["stop_price"] else old_stop
            require(stop and stop > 0, "LOSS_BOUND_OR_EXIT_MISSING")
            stop = client._round_price(stop, precision["tick_size"])
            take = row.get("take_profit")
            if take is None and previous*target > 0:
                take = old_take
            if take is not None:
                take = client._round_price(dec(take), precision["tick_size"])
            worst = verify_exit_prices(target, stop, take, upper, lower, limits)
            require(not added or not previous or previous*target < 0 or old_stop, "POSITION_PROTECTION_UNVERIFIED")
            loss = (abs(worst-stop)+fee*(worst+stop))*rate*abs(target)
            require(not added or row["max_risk_fraction"] is not None, "LOSS_BOUND_OR_EXIT_MISSING")
            if row["max_risk_fraction"] is not None:
                require(loss <= equity*dec(row["max_risk_fraction"]), "AI_OR_ACCOUNT_LOSS_LIMIT")
            require(loss <= abs(target)*unit/leverage*dec(limits.stop_risk), "AI_OR_ACCOUNT_LOSS_LIMIT")
        reservations.append(dict(symbol=symbol, quantity=target, reference_price=unit, margin=need,
                                 stop_loss=stop*rate if stop else None))
        legs = [(True, reduction, -previous), (False, added, target)]
        for closing, quantity, direction in legs:
            if not quantity:
                continue
            key = client_id(*j.key, work, len(plans))
            side = "BUY" if direction > 0 else "SELL"
            # Exact venue lot normalization is visible in the receipt. A larger discrepancy rejects the basket.
            try:
                native = BinanceTradingClient.ioc_parameters(symbol, side, quantity,
                    upper if side == "BUY" else lower, precision, closing, key)
            except ValueError as exc:
                raise Refused("VENUE_LOT_OR_NOTIONAL_LIMIT") from exc
            actual = dec(native["quantity"])
            require(abs(quantity-actual) <= quantity*(D(0) if exact else dec(limits.position_portion_tolerance)),
                    "POSITION_PORTION_TOLERANCE")
            require(not closing or target*previous > 0 or quantity == actual, "CANNOT_CLOSE_EXACTLY")
            amount = quantity*unit
            costs += amount*fee
            plans.append(dict(client=key, symbol=symbol, side=side, reduce=closing, amount=str(amount),
                              requested=str(quantity), params=native, mark=str(mark), reference=str(price),
                              stop=str(stop) if stop and (not closing or previous*target > 0) else None,
                              before=str(previous if closing or previous*target >= 0 else D(0)),
                              takeProfit=str(take) if take and (not closing or previous*target > 0) else None,
                              old_stop=str(old_stop) if old_stop else None,
                              oldTakeProfit=str(old_take) if old_take else None, leverage=leverage))
        if target == previous and target and (stop != old_stop or take != old_take):
            require(not old_stop or (stop-old_stop)*target >= 0, "STOP_MAY_ONLY_TIGHTEN")
            plans.append(dict(client=client_id(*j.key, work, len(plans)), symbol=symbol, protection_only=True,
                              reduce=True, before=str(previous), stop=str(stop), takeProfit=str(take) if take else None,
                              amount="0", reference=str(price)))
    remaining, gaps = remaining_positions(account, targeted, {"USDT": usdt_usd}, strict=True)
    require(not gaps, "OTHER_EXPOSURE_UNCONFIRMED")
    require(plans and reservations, "NO_ADJUSTMENT")
    require(cash >= sum(r["margin"] for r in reservations)+costs, "CASH_AFTER_COSTS")
    spot = {}
    if account.get("execution_account_id") is not None:
        require(account.get("position_scope") == "BINANCE_UM", "EXPOSURE_READ_INCOMPLETE")
    elif any(not p["reduce"] for p in plans):
        try:
            spot = binance_other_exposure(wallet, usdt_usd)
        except Exception as exc:
            # No exchange error body, signed URL or credential is persisted in a receipt.
            known = {"CROSS_MARKET_PENDING_ORDER", "COIN_M_PROTECTION_UNCONFIRMED",
                     "MARGIN_LIABILITY_UNCONFIRMED", "SPOT_VALUATION_UNAVAILABLE"}
            raise Refused(str(exc) if str(exc) in known else "CROSS_MARKET_READ_INCOMPLETE") from exc
    try:
        check_limits(policy, equity=equity, margin_used=margin, positions=remaining,
                     reservations=reservations[:-1], proposed=reservations[-1], spot_usd=spot)
    except ValueError as exc:
        raise Refused(str(exc)) from exc
    return sorted(plans, key=lambda p: not p["reduce"])


def confirm_order(client, plan, response=None):
    def confirmed(row):
        return (row.get("orderId") and row.get("clientOrderId") == plan["client"] and
                row.get("symbol") == plan["symbol"] and row.get("side") == plan["side"] and
                row.get("status") in {"FILLED", "EXPIRED", "CANCELED", "REJECTED", "EXPIRED_IN_MATCH"} and
                row.get("executedQty") is not None)
    if not response or not confirmed(response):
        response = client.get_order(plan["symbol"], client_order_id=plan["client"])
    require(confirmed(response), "ORDER_UNKNOWN")
    filled = dec(response["executedQty"])
    require(0 <= filled <= dec(plan["params"]["quantity"]), "FILL_QUANTITY_UNCONFIRMED")
    plan.update(order=str(response["orderId"]), quantity=str(filled), average=str(response.get("avgPrice") or "0"),
                venueStatus=response["status"], filledAt=response.get("updateTime"))
    return filled


def commission(client, symbol, order, quantity):
    trades = client._request("GET", "/papi/v1/um/userTrades", {"symbol": symbol, "orderId": order}, signed=True)
    fills = [t for t in trades if str(t["orderId"]) == str(order) and t["symbol"] == symbol]
    require(sum(dec(t["qty"]) for t in fills) == dec(quantity), "FILL_FEES_UNCONFIRMED")
    fees = {}
    for t in fills:
        currency = t["commissionAsset"]
        fees[currency] = str(dec(fees.get(currency, "0")) + dec(t["commission"]))
    return dict(fees=fees, average=str(sum(dec(t["qty"])*dec(t["price"]) for t in fills)/dec(quantity)),
                realized=str(sum(dec(t["realizedPnl"]) for t in fills)), trades=[str(t["id"]) for t in fills])


def protection_matches(row, plan, leg):
    profit = leg == "take"
    expected = plan.get(leg + "Order")
    return (plan.get(leg + "Client") and row.get("clientAlgoId") == plan[leg + "Client"] and row.get("algoId") and
            (not expected or str(row["algoId"]) == expected) and
            row.get("symbol") == plan["symbol"] and row.get("side") == plan["stopSide"] and
            row.get("algoStatus") in ("NEW", "WORKING") and row.get("reduceOnly") in (True, "true") and
            (row.get("orderType") or row.get("type")) == ("TAKE_PROFIT_MARKET" if profit else "STOP_MARKET") and
            dec(row.get("quantity") or 0) == dec(plan["stopQuantity"]) and
            dec(row.get("triggerPrice") or 0) == dec(plan["takeProfit" if profit else "stop"]))


def protection_legs(plan):
    return ("stop", "take") if plan.get("takeProfit") else ("stop",)


def confirm_protection(plan, current):
    for leg in protection_legs(plan):
        matches = [row for row in current if protection_matches(row, plan, leg)]
        if len(matches) != 1:
            return False
        plan[leg + "Order"] = str(matches[0]["algoId"])
    return True


def query_protection(client, plan, leg):
    order_id = plan.get(leg+"Order")
    require(order_id, "STOP_QUERY_UNKNOWN")
    order = client._request("GET", "/papi/v1/um/algo/order", {"algoId": order_id}, signed=True)
    require(str(order.get("algoId")) == order_id and order.get("clientAlgoId", plan[leg+"Client"]) == plan[leg+"Client"]
            and order.get("symbol", plan["symbol"]) == plan["symbol"], "STOP_QUERY_UNKNOWN")
    return order


def update_protection(j, client, p, residual):
    # Keep old protection until the exchange confirms every replacement on the actual remaining size.
    symbol = p["symbol"]
    previous = j.db.execute("""SELECT detail FROM orders WHERE owner=? AND pool=?
                              AND state IN ('PROTECTED','REPLACEMENT') AND json_extract(detail,'$.symbol')=?""",
                            (*j.key, symbol)).fetchall()
    if residual:
        p.update(stopClient=p["client"]+"s", stopQuantity=str(abs(residual)), stopSide="SELL" if residual > 0 else "BUY")
        if p.get("takeProfit"):
            p["takeClient"] = p["client"]+"t"
        with j.locked():
            j.mark(p, "PROTECTING")
        for leg in protection_legs(p):
            try:
                client.place_stop_order(symbol, p["stopSide"], abs(residual),
                                        dec(p["stop"] if leg == "stop" else p["takeProfit"]),
                                        order_type="STOP_MARKET" if leg == "stop" else "TAKE_PROFIT_MARKET",
                                        client_algo_id=p[leg + "Client"])
            except Exception:
                # A missing ACK is not a rejection. Query by the original ID, never repost.
                if not any(protection_matches(o, p, leg) for o in client.get_open_algo_orders(symbol)):
                    raise Refused("PROTECTION_UNCONFIRMED") from None
    current = client.get_open_algo_orders(symbol)
    if residual:
        require(confirm_protection(p, current), "PROTECTION_UNCONFIRMED")
    replaced, cancel = [], []
    for row in previous:
        old = json.loads(row["detail"])
        if old["client"] == p["client"]:
            continue
        for leg in reversed(protection_legs(old)):
            # Both IDs must belong to this journal. Never cancel an owner's manual order.
            if old.get(leg+"Order") and any(protection_matches(o, old, leg) for o in current):
                cancel.append(int(old[leg+"Order"]))
                continue
            result = query_protection(client, old, leg)
            require(result.get("algoStatus") in ("CANCELED", "EXPIRED") and
                    str(result.get("actualOrderId") or 0) == "0", "PROTECTION_UNCONFIRMED")
        replaced.append(old)
    for order_id in cancel:
        client.cancel_algo_order(symbol, order_id)
    if replaced:
        final = client.get_open_algo_orders(symbol)
        retired = {old[k+"Order"] for old in replaced for k in protection_legs(old)}
        require(not any(str(o.get("algoId")) in retired for o in final), "PROTECTION_UNCONFIRMED")
        require(not residual or confirm_protection(p, final), "PROTECTION_UNCONFIRMED")
    with j.locked():
        for old in replaced:
            j.mark(old, "REPLACEMENT_DONE" if old.get("protection_only") else "REPLACED")
        if residual:
            j.mark(p, "REPLACEMENT" if p.get("protection_only") else "PROTECTED")


def protection_outcome(client, p, current):
    symbol = p["symbol"]
    open_legs, fills = [], []
    for leg in protection_legs(p):
        if any(protection_matches(o, p, leg) for o in current):
            open_legs.append(leg)
            continue
        order = query_protection(client, p, leg)
        actual = order.get("actualOrderId")
        if not actual or str(actual) == "0":
            require(order.get("algoStatus") in ("CANCELED", "EXPIRED"), "STOP_QUERY_UNKNOWN")
            continue
        close = client.get_order(symbol, order_id=actual)
        require(close.get("status") == "FILLED" and str(close.get("orderId")) == str(actual) and
                close.get("symbol") == symbol and close.get("side") == p["stopSide"] and
                0 < dec(close["executedQty"]) <= dec(p["stopQuantity"]), "STOP_FILL_UNKNOWN")
        fills.append((leg, dict(order=str(actual), quantity=str(close["executedQty"]),
                                **commission(client, symbol, actual, close["executedQty"]))))
    require(len(fills) <= 1, "STOP_FILL_UNKNOWN")
    positions = client._request("GET", "/papi/v1/um/positionRisk", {"symbol": symbol}, signed=True)
    require(not any(dec(r["positionAmt"]) for r in positions if r["symbol"] == symbol), "MISSING_PROTECTION")
    if open_legs:
        p["remainingProtection"] = open_legs[0]
    if not fills:
        return "CLOSED"
    leg, fill = fills[0]
    p[leg+"Fill"] = fill
    return "STOPPED" if leg == "stop" else "TAKE_PROFIT"


def clear_flat_protection(j, client, plan, guard):
    # Read-only reconciliation never cancels an order. Retire a verified sibling before a new authorized entry.
    if plan["reduce"] or dec(plan["before"]):
        return
    require(not j.db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
            AND json_extract(detail,'$.symbol')=? AND state IN ('PROTECTED','REPLACEMENT')""",
            (*j.key, plan["symbol"])).fetchone(), "PRIOR_ORDER_UNCONFIRMED")
    rows = j.db.execute("""SELECT detail,state FROM orders WHERE owner=? AND pool=?
                        AND json_extract(detail,'$.symbol')=? AND json_extract(detail,'$.remainingProtection') IS NOT NULL""",
                        (*j.key, plan["symbol"])).fetchall()
    for row in rows:
        prior = json.loads(row["detail"])
        leg = prior["remainingProtection"]
        current = client.get_open_algo_orders(plan["symbol"])
        if any(str(o.get("algoId")) == prior[leg+"Order"] for o in current):
            require(any(protection_matches(o, prior, leg) for o in current), "PROTECTION_UNCONFIRMED")
            guard()
            client.cancel_algo_order(plan["symbol"], int(prior[leg+"Order"]))
            require(not any(str(o.get("algoId")) == prior[leg+"Order"] for o in client.get_open_algo_orders(plan["symbol"])),
                    "PROTECTION_UNCONFIRMED")
        del prior["remainingProtection"]
        with j.locked():
            j.mark(prior, row["state"])


def send(j, client, p, guard, gate):
    guard()
    clear_flat_protection(j, client, p, guard)
    if p.get("protection_only"):
        try:
            update_protection(j, client, p, dec(p["before"]))
        except Exception:
            with j.locked():
                j.mark(p, "UNPROTECTED" if not p.get("stopOrder") else "PROTECTION_UNKNOWN")
            raise Refused("PROTECTION_UNCONFIRMED") from None
        return True
    with j.locked():
        j.mark(p, "SENDING")
    try:
        result = client.submit_ioc(p["symbol"], p["params"])["raw_response"]
    except Refused:
        with j.locked():
            j.mark(p, "SKIPPED")
        raise
    except Exception:
        result = None
    try:
        filled = confirm_order(client, p, result)
    except Exception:
        with j.locked():
            j.mark(p, "UNKNOWN")
        raise Refused("ORDER_UNKNOWN") from None
    if filled:
        p["feePending"] = True
    with j.locked():
        j.mark(p, "FILLED" if filled else "UNFILLED")
    if not filled:
        return False
    after = dec(p["before"]) + (filled if p["side"] == "BUY" else -filled)
    # A pause between fill and protection may only permit reducing protection on this fill.
    gate["protecting"] = True
    try:
        if after and not p.get("stop"):
            p["stop"] = p.get("old_stop")
            p["takeProfit"] = p.get("oldTakeProfit")
            require(p["stop"], "RESIDUAL_UNPROTECTED")
        update_protection(j, client, p, after)
    except Exception:
        with j.locked():
            j.mark(p, "UNPROTECTED" if not p.get("stopOrder") else "PROTECTION_UNKNOWN")
        raise Refused("PROTECTION_UNCONFIRMED") from None
    finally:
        gate["protecting"] = False
    try:
        p.update(commission(client, p["symbol"], p["order"], filled))
        del p["feePending"]
    except Exception:
        pass  # Preserve the pending marker for reconciliation by exchange order ID.
    with j.locked():
        j.mark(p, "PROTECTED" if after else "CLOSED")
    return filled == dec(p["params"]["quantity"])


def execute(owner, request):
    pool = request.snapshot["scope"]["pool"]
    with closing(database()) as db:
        j = Journal(db, owner, pool)
        with pool_lock(j.key):
            previous = j.previous(request.work)
            if previous:
                return previous
            grant = j.grant()
            if not grant["enabled"] or request.revision != grant["revision"] or request.started < grant["updated"]:
                return dict(status="OBSERVATION", orders=[])
            try:
                return dispatch(j, grant, request)
            except Exception as exc:
                reason = str(exc) if isinstance(exc, Refused) else "VENUE_CHECK_UNAVAILABLE"
                with j.locked():
                    if j.previous(request.work):
                        tripped = reason in {"ORDER_UNKNOWN", "PROTECTION_UNCONFIRMED"} or not isinstance(exc, Refused)
                        completed = any(p.get("order") or p.get("stopOrder") for p in j.entries(request.work))
                        return j.finish(request.work, "TRIPPED" if tripped else "PARTIAL" if completed else "REJECTED", reason)
                return dict(status="REJECTED", reason=reason, orders=[])


def order_terms(account):
    # A later read has a new timestamp even when every open order is identical.
    return sorted(json.dumps({k: v for k, v in order.items() if k != "observed_at"}, sort_keys=True, default=str)
                  for order in account["orders"])


def verify_next_leg(j, request, client, snapshot, report, plans, group, wallet):
    """Revalue pending legs against confirmed fills. Never replace the reserved order parameters."""
    with read_engine().connect() as conn:
        account = capital(conn, j.key[0], group)
    require(account.get("status") == "AVAILABLE" and account.get("balance_observed_at")
            and 0 <= time() - account["balance_observed_at"] <= 120, "CAPITAL_UNAVAILABLE")
    require(account["limits"] == snapshot["portfolio"]["limits"], "RISK_OR_BINDING_CHANGED")
    require(account.get("positions") is not None and account.get("orders") is not None, "EXPOSURE_READ_INCOMPLETE")
    symbols = {item["product"]["id"]: item["product"]["symbol"] for item in snapshot["instruments"]}
    pending = {p["symbol"]: p for p in plans}
    remaining = [dict(row, actual_quantity=pending[symbols[row["product"]]]["before"])
                 for row in report["adjustments"] if symbols[row["product"]] in pending]
    reserve = max(dec(account["venue_reported_equity"]) * dec(request.reserve), dec(request.reserve_usd))
    recalculated = build_orders(j, request.work, dict(snapshot, portfolio=account),
                                dict(report, adjustments=remaining, reserve_usd=str(reserve)), client, wallet=wallet)
    def terms(p):
        return (p["symbol"], p.get("side"), p["reduce"], p.get("stop"), p.get("takeProfit"), p.get("leverage"),
                p.get("params", {}).get("quantity"), p.get("params", {}).get("price"))
    require([terms(p) for p in recalculated] == [terms(p) for p in plans], "ORDER_TERMS_CHANGED")


def dispatch(j, grant, request):
    owner, pool = j.key
    frozen = request.snapshot
    require(not frozen.get("origin") and frozen["portfolio"]["pool"] == pool and request.targets,
            "INVALID_FORMAL_SNAPSHOT")
    require(request.expires_at and 0 <= time()-frozen["as_of"] <= 120, "INTENT_OR_SNAPSHOT_STALE")
    gate = {"protecting": False}
    day = business_day()
    with read_engine().connect() as conn:
        group = grant_group(_group(conn, owner, pool), grant)
        wallet, version = binding(conn, owner, group)
        require(grant["binding"] == version, "BINDING_CHANGED")
        account = capital(conn, owner, group)
        require(account.get("status") == "AVAILABLE", "CAPITAL_UNAVAILABLE")
        selected = group.get("execution_account", {}).get("id")
        require(account.get("execution_account_id") == frozen["portfolio"].get("execution_account_id") == selected,
                "RISK_OR_BINDING_CHANGED")
        def positions(snapshot):
            return sorted((p["venue_symbol"], p.get("position_side") or "BOTH", dec(p["quantity"]))
                          for p in snapshot["positions"])
        require(positions(account) == positions(frozen["portfolio"]), "POSITION_CHANGED")
        require(order_terms(account) == order_terms(frozen["portfolio"]), "ORDERS_CHANGED")
        require(account["limits"] == frozen["portfolio"]["limits"], "RISK_OR_BINDING_CHANGED")
        instruments = products(conn)
        for i in frozen["instruments"]:
            if i["product"]["id"] in {t.product for t in request.targets}:
                native = instruments.get(i["product"]["id"])
                require(native and all(native.get(k) == i["product"].get(k)
                        for k in ("venue", "symbol", "market", "kind", "currency", "settlement", "multiplier")),
                        "INSTRUMENT_CHANGED")
                i["product"] = native
    daily = account["limits"].get("margin_per_day")
    if daily is not None:
        account = dict(account, entry_margin_today=str(j.entry_margin(day)))
    fresh = dict(frozen, portfolio=account)
    report = assess(fresh, request)
    require(not report["conflicts"] and not report["missing"],
            next(iter(report["conflicts"]+report["missing"]), "RISK_REJECTED"))
    require(report["valid_until"], "STALE_EVIDENCE")

    def guard(*, closing=False):
        if closing and gate["protecting"]:
            return
        live = j.grant()
        require(live["enabled"] and live["revision"] == grant["revision"], "GRANT_CHANGED")
        require(business_day() == day and time() <= report["valid_until"], "INTENT_EXPIRED")
        with read_engine().connect() as conn:
            group_now = grant_group(_group(conn, owner, pool), live)
            require(binding(conn, owner, group_now)[1] == version and
                    account_limits(conn, group_now) == account["limits"], "RISK_OR_BINDING_CHANGED")

    client = client_for(group, wallet, guard)
    plans = build_orders(j, request.work, fresh, report, client, wallet=wallet,
                         original_equity=dec(frozen["portfolio"]["venue_reported_equity"]))
    with j.locked():
        guard()
        pending = j.db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
            AND state IN ('RESERVED','SENDING','UNKNOWN','UNPROTECTED','PROTECTION_UNKNOWN','PROTECTING','FILLED') LIMIT 1""", j.key).fetchone()
        require(not pending, "PRIOR_ORDER_UNCONFIRMED")
        if daily is not None:
            added_margin = entry_margin(plans)
            if added_margin:
                require(j.entry_margin(day) + added_margin <= dec(account["venue_reported_equity"]) * dec(daily),
                        "DAILY_MARGIN_LIMIT")
        j.reserve(request.work, request.mandate, plans, day=day)
    for index, plan in enumerate(plans):
        if index and not plan["reduce"]:
            guard()
            verify_next_leg(j, request, client, fresh, report, plans[index:], group, wallet)
        if not send(j, client, plan, guard, gate):
            with j.locked():
                return j.finish(request.work, "PARTIAL", "IOC_NOT_FULLY_FILLED")
    with j.locked():
        return j.finish(request.work, "EXECUTED")


def after_restart(db, owner):
    # The owner sweep also runs for paused mandates. Read-only reconciliation never submits an order.
    pending = db.execute("""SELECT pool, work FROM intents WHERE owner=?
                         AND json_extract(result, '$.status')='PENDING'""", (owner,)).fetchall()
    for row in pending:
        j = Journal(db, owner, row["pool"])
        lock = pool_lock(j.key)
        if not lock.acquire(blocking=False):
            continue
        try:
            if j.previous(row["work"])["status"] != "PENDING":
                continue
            with j.locked():
                for p in j.entries(row["work"]):
                    if p["state"] == "SENDING":
                        j.mark(p, "UNKNOWN")
                    elif p["state"] in ("FILLED", "PROTECTING"):
                        j.mark(p, "UNPROTECTED")
                j.finish(row["work"], "TRIPPED", "INTERRUPTED_RECONCILIATION")
        finally:
            lock.release()


def reconcile(owner):
    with closing(database()) as db:
        after_restart(db, owner)
        rows = db.execute("""SELECT o.*, i.mandate FROM orders o JOIN intents i USING(owner,pool,work)
             WHERE o.owner=? AND (o.state IN ('UNKNOWN','UNPROTECTED','PROTECTED','REPLACEMENT','PROTECTION_UNKNOWN')
             OR json_extract(o.detail,'$.feePending')=1 OR json_extract(o.detail,'$.remainingProtection') IS NOT NULL)""", (owner,)).fetchall()
        for row in rows:
            j = Journal(db, owner, row["pool"])
            lock = pool_lock(j.key)
            if not lock.acquire(blocking=False):
                continue
            try:
                if db.execute("SELECT updated FROM orders WHERE client=?", (row["client"],)).fetchone()[0] != row["updated"]:
                    continue
                with read_engine().connect() as conn:
                    group = grant_group(_group(conn, owner, row["pool"]), j.grant())
                    wallet, version = binding(conn, owner, group)
                    require(j.grant()["binding"] == version, "BINDING_CHANGED")
                client = client_for(group, wallet)
                reconcile_one(j, row, client)
            except Exception:
                # No blind retry on a lost stop. Notify once, then continue querying the original order.
                if row["state"] in ("PROTECTED", "REPLACEMENT"):
                    with j.locked():
                        p = json.loads(row["detail"])
                        j.mark(p, "PROTECTION_UNKNOWN")
                        j.pause("保护单状态无法确认")
                        j.notify(row["work"], row["mandate"], dict(status="TRIPPED", reason="STOP_QUERY_UNKNOWN",
                                 orders=[p]))
            finally:
                lock.release()


def reconcile_one(j, row, client):
    p = json.loads(row["detail"])
    state = row["state"]
    symbol = p["symbol"]
    changed = False
    sibling = p.get("remainingProtection")
    if sibling and not any(str(o.get("algoId")) == p[sibling+"Order"] for o in client.get_open_algo_orders(symbol)):
        del p["remainingProtection"]
        with j.locked():
            j.mark(p, state)
    if state == "UNKNOWN":
        filled = confirm_order(client, p)
        state = "UNPROTECTED" if filled else "UNFILLED"
        p["feePending"] = bool(filled)
        changed = True
    if p.get("feePending"):
        try:
            p.update(commission(client, symbol, p["order"], p["quantity"]))
            del p["feePending"]
            changed = True
        except Exception:
            pass
    if state == "UNPROTECTED":
        # Only a confirmed exchange stop or verified absence of a residual exposure can resolve an interruption.
        positions = client._request("GET", "/papi/v1/um/positionRisk", {"symbol": symbol}, signed=True)
        open_qty = sum(abs(dec(r["positionAmt"])) for r in positions if r["symbol"] == symbol)
        if p.get("stopClient"):
            current = client.get_open_algo_orders(symbol)
            if open_qty and open_qty == dec(p["stopQuantity"]) and confirm_protection(p, current):
                state, changed = ("REPLACEMENT" if p.get("protection_only") else "PROTECTED"), True
            elif not open_qty:
                # A flat account alone cannot prove a stop or a take-profit fill.
                for leg in protection_legs(p):
                    match = next((o for o in current if protection_matches(o, p, leg)), None)
                    if match:
                        p[leg+"Order"] = str(match["algoId"])
                if all(p.get(leg+"Order") for leg in protection_legs(p)) and not confirm_protection(p, current):
                    state, changed = protection_outcome(client, p, current), True
                elif not current and not p.get("stopOrder") and not p.get("takeOrder"):
                    state, changed = "CLOSED", True
        elif not open_qty:
            state, changed = "CLOSED", True
    if state in ("PROTECTED", "REPLACEMENT", "PROTECTION_UNKNOWN") and not changed:
        current = client.get_open_algo_orders(symbol)
        if confirm_protection(p, current):
            if state == "PROTECTION_UNKNOWN":
                with j.locked():
                    j.mark(p, "REPLACEMENT" if p.get("protection_only") else "PROTECTED")
                    j.notify(row["work"], row["mandate"], dict(status="RECONCILED", orders=[p], pool=j.pool))
            return
        state, changed = protection_outcome(client, p, current), True
    if changed:
        with j.locked():
            j.mark(p, state)
            j.notify(row["work"], row["mandate"], dict(status=state if state in ("STOPPED", "TAKE_PROFIT") else "RECONCILED",
                     orders=[p], pool=j.pool))
