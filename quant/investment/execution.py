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
from services.trading_risk_policy import RiskLimits, runtime_policy
from .authorization import binding, client_for
from .facts import _group, account_limits, capital, products
from .live_ledger import Journal, business_day, client_id, database
from .risk import assess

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


def protected_stop(position, orders):
    qty = dec(position["quantity"])
    side = "SELL" if qty > 0 else "BUY"
    mark = dec(position["mark_price"])
    stops = [o for o in orders if o["venue_symbol"] == position["venue_symbol"] and o["side"] == side
             and o["order_type"] in ("STOP", "STOP_MARKET") and (o["reduce_only"] or o["close_position"])
             and o.get("trigger_price") and (mark-dec(o["trigger_price"]))*qty > 0]
    if not stops or (not any(o["close_position"] for o in stops)
                     and sum(dec(o["quantity"] or 0) for o in stops) < abs(qty)):
        return None
    return (min if qty > 0 else max)(dec(o["trigger_price"]) for o in stops)


def venue_terms(client, symbol):
    cfg = client._request("GET", "/papi/v1/um/symbolConfig", {"symbol": symbol}, signed=True)
    leverage = next((int(r["leverage"]) for r in cfg if r["symbol"] == symbol), 0)
    fee = client._request("GET", "/papi/v1/um/commissionRate", {"symbol": symbol}, signed=True)
    return leverage, dec(fee["takerCommissionRate"])


def build_orders(j, work, snapshot, report, client, *, wallet, original_equity=None):
    """Validate the whole basket before reserving the first leg. Never scale to a risk limit."""
    account = snapshot["portfolio"]
    limits = RiskLimits.model_validate(account["limits"])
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
        require(product["venue"] == "binance" and product["kind"] == "PERPETUAL"
                and product["settlement"] == "USDT" and dec(product["multiplier"]) == 1, "UNSUPPORTED_CONTRACT")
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
        if original_equity is not None and original_equity != equity and target:
            # A mark-to-market tick is harmless only when it leaves the side and venue lot unchanged.
            original = original_equity * dec(row["weight"]) / (price * rate)
            step = dec(precision["step_size"])
            require((original-previous) * (target-previous) > 0 and
                    (original-previous) // step == (target-previous) // step, "CAPITAL_CHANGED")
        leverage, fee = venue_terms(client, symbol)
        require(leverage > 0 and (not added or leverage <= policy.leverage_cap), "VENUE_LEVERAGE_LIMIT")
        require(fee >= 0, "FEE_UNAVAILABLE")
        fee = max(fee, dec(snapshot["scope"].get("feeBps") or 0)/10000)
        upper, lower = price*(1+deviation), price*(1-deviation)
        unit = upper*rate
        # Use the venue leverage for cash; the setting is an upper bound, never a request to change it.
        need = added*unit/leverage
        require(need <= equity*dec(limits.margin_per_entry), "ENTRY_MARGIN_LIMIT")
        stop = None
        old_stop = protected_stop(position, account["orders"]) if position else None
        if target:
            stop = dec(row["stop_price"]) if row["stop_price"] else old_stop
            require(stop and stop > 0, "LOSS_BOUND_OR_EXIT_MISSING")
            stop = client._round_price(stop, precision["tick_size"])
            worst, nearest = (upper, lower) if target > 0 else (lower, upper)
            require((nearest-stop)*target > 0 and abs(nearest-stop) >= nearest*dec(limits.stop_min),
                    "STOP_DIRECTION_OR_DISTANCE_INVALID")
            if row.get("take_profit") is not None:
                take = dec(row["take_profit"])
                require((take-worst)*target > 0 and abs(take-worst) >= worst*dec(limits.take_profit_min),
                        "TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID")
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
            require(abs(quantity-actual) <= quantity*dec(limits.position_portion_tolerance),
                    "POSITION_PORTION_TOLERANCE")
            require(not closing or target*previous > 0 or quantity == actual, "CANNOT_CLOSE_EXACTLY")
            amount = quantity*unit
            costs += amount*fee
            plans.append(dict(client=key, symbol=symbol, side=side, reduce=closing, amount=str(amount),
                              requested=str(quantity), params=native, mark=str(mark), reference=str(price),
                              stop=str(stop) if stop and (not closing or previous*target > 0) else None,
                              before=str(previous if closing or previous*target >= 0 else D(0)),
                              old_stop=str(old_stop) if old_stop else None, leverage=leverage))
        if target == previous and target and stop != old_stop:
            require(not old_stop or (stop-old_stop)*target > 0, "STOP_MAY_ONLY_TIGHTEN")
            plans.append(dict(client=client_id(*j.key, work, len(plans)), symbol=symbol, protection_only=True,
                              reduce=True, before=str(previous), stop=str(stop), amount="0", reference=str(price)))
    remaining = []
    for symbol, position in held.items():
        if symbol in targeted:
            continue
        stop = protected_stop(position, account["orders"])
        require(stop and symbol.endswith("USDT"), "OTHER_EXPOSURE_UNCONFIRMED")
        remaining.append(dict(symbol=symbol, quantity=position["quantity"], reference_price=position["mark_price"],
                              stop_loss=stop))
    require(plans and reservations, "NO_ADJUSTMENT")
    require(cash >= sum(r["margin"] for r in reservations)+costs, "CASH_AFTER_COSTS")
    spot = {}
    if any(not p["reduce"] for p in plans):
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


def stop_matches(row, plan):
    return (row.get("clientAlgoId") == plan["stopClient"] and row.get("algoId") and
            row.get("symbol") == plan["symbol"] and row.get("side") == plan["stopSide"] and
            row.get("algoStatus") in ("NEW", "WORKING") and row.get("reduceOnly") in (True, "true") and
            (row.get("orderType") or row.get("type")) == "STOP_MARKET" and
            dec(row.get("quantity") or 0) == dec(plan["stopQuantity"]) and
            dec(row.get("triggerPrice") or 0) == dec(plan["stop"]))


def update_protection(j, client, p, residual):
    # Establish the new stop first. Never cancel a user's manual protection.
    symbol = p["symbol"]
    previous = j.db.execute("""SELECT detail FROM orders WHERE owner=? AND pool=?
                              AND state IN ('PROTECTED','REPLACEMENT')""", j.key).fetchall()
    owned = [json.loads(row["detail"]) for row in previous]
    if residual:
        p.update(stopClient=p["client"]+"s", stopQuantity=str(abs(residual)), stopSide="SELL" if residual > 0 else "BUY")
        with j.locked():
            j.mark(p, "PROTECTING")
        try:
            client.place_stop_order(symbol, p["stopSide"], abs(residual), dec(p["stop"]),
                                    client_algo_id=p["stopClient"])
        except Exception:
            # A missing ACK is not a rejection. Verify by the original ID, never repost.
            pass
    current = client.get_open_algo_orders(symbol)
    if residual:
        match = next((row for row in current if stop_matches(row, p)), None)
        require(match, "PROTECTION_UNCONFIRMED")
        p["stopOrder"] = str(match["algoId"])
        with j.locked():
            j.mark(p, "REPLACEMENT" if p.get("protection_only") else "PROTECTED")
    for old in owned:
        if old["symbol"] != symbol or old["client"] == p["client"]:
            continue
        if any(str(o.get("algoId")) == old.get("stopOrder") and o.get("clientAlgoId") == old.get("stopClient")
               for o in current):
            client.cancel_algo_order(symbol, int(old["stopOrder"]))
            with j.locked():
                j.mark(old, "REPLACED" if not old.get("protection_only") else "REPLACEMENT_DONE")


def send(j, client, p, guard, gate):
    guard()
    if p.get("protection_only"):
        try:
            update_protection(j, client, p, dec(p["before"]))
        except Exception:
            with j.locked():
                j.mark(p, "UNPROTECTED" if not p.get("stopOrder") else "REPLACEMENT")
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
            require(p["stop"], "RESIDUAL_UNPROTECTED")
        update_protection(j, client, p, after)
    except Exception:
        with j.locked():
            j.mark(p, "UNPROTECTED" if not p.get("stopOrder") else "PROTECTED")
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
        return (p["symbol"], p.get("side"), p["reduce"], p.get("stop"), p.get("leverage"),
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
        group = _group(conn, owner, pool)
        wallet, version = binding(conn, owner, group)
        require(grant["binding"] == version, "BINDING_CHANGED")
        account = capital(conn, owner, group)
        require(account.get("status") == "AVAILABLE", "CAPITAL_UNAVAILABLE")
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
            group_now = _group(conn, owner, pool)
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
        j.reserve(request.work, request.mandate, plans)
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
             OR json_extract(o.detail,'$.feePending')=1)""", (owner,)).fetchall()
        for row in rows:
            j = Journal(db, owner, row["pool"])
            lock = pool_lock(j.key)
            if not lock.acquire(blocking=False):
                continue
            try:
                if db.execute("SELECT updated FROM orders WHERE client=?", (row["client"],)).fetchone()[0] != row["updated"]:
                    continue
                with read_engine().connect() as conn:
                    group = _group(conn, owner, row["pool"])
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
        if not open_qty:
            state, changed = "CLOSED", True
        elif p.get("stopClient"):
            found = next((o for o in client.get_open_algo_orders(symbol) if stop_matches(o, p)), None)
            if found:
                p["stopOrder"] = str(found["algoId"])
                state, changed = "PROTECTED", True
    if state in ("PROTECTED", "REPLACEMENT", "PROTECTION_UNKNOWN") and not changed:
        if any(stop_matches(o, p) for o in client.get_open_algo_orders(symbol)):
            if state == "PROTECTION_UNKNOWN":
                with j.locked():
                    j.mark(p, "REPLACEMENT" if p.get("protection_only") else "PROTECTED")
                    j.notify(row["work"], row["mandate"], dict(status="RECONCILED", orders=[p], pool=j.pool))
            return
        order = client._request("GET", "/papi/v1/um/algo/order", {"algoId": p["stopOrder"]}, signed=True)
        require(str(order.get("algoId")) == p["stopOrder"], "STOP_QUERY_UNKNOWN")
        actual = order.get("actualOrderId")
        if actual and str(actual) != "0":
            close = client.get_order(symbol, order_id=actual)
            require(close["status"] == "FILLED" and str(close["orderId"]) == str(actual), "STOP_FILL_UNKNOWN")
            p["stopFill"] = dict(order=str(actual), quantity=str(close["executedQty"]),
                                 **commission(client, symbol, actual, close["executedQty"]))
            state, changed = "STOPPED", True
        else:
            require(order.get("algoStatus") in ("CANCELED", "EXPIRED"), "STOP_QUERY_UNKNOWN")
            positions = client._request("GET", "/papi/v1/um/positionRisk", {"symbol": symbol}, signed=True)
            require(not any(dec(r["positionAmt"]) for r in positions if r["symbol"] == symbol), "MISSING_PROTECTION")
            state, changed = "CLOSED", True
    if changed:
        with j.locked():
            j.mark(p, state)
            j.notify(row["work"], row["mandate"], dict(status="STOPPED" if state=="STOPPED" else "RECONCILED",
                     orders=[p], pool=j.pool))
