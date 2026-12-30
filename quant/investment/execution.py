"""Execution of already assessed, current formal mandates. No model-facing writer."""
import json
from contextlib import closing
from decimal import Decimal as D
from threading import Lock
from time import time
from urllib.parse import parse_qs

from requests.exceptions import ReadTimeout

from database.connection import read_engine
from services.evidence_hash import digest
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_plans.portfolio_risk import check_limits
from services.trading_market_capital import binance_other_exposure
from services.trading_risk_policy import runtime_policy
from .authorization import binding, client_for, grant_group
from .facts import _group, account_limits, capital, products
from .live_ledger import Journal, client_id, database, historical_result, order_detail
from .risk import (INTENT_PROTOCOL, PortfolioLimits, assess, executable_contract, intent_error, position_effect,
                   one_way_positions, protected_stop, remaining_positions)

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


def signed_position(client, symbol):
    """Use the same bound wallet as the IOC. A hedge row or wrong instrument cannot prove a net position."""
    try:
        rows = client._request("GET", "/papi/v1/um/positionRisk", {"symbol": symbol}, signed=True)
        if rows == []:
            # PAPI can omit flat symbols. Confirm absence against the complete one-way account response.
            all_rows = client._request("GET", "/papi/v1/um/positionRisk", {}, signed=True)
            require(isinstance(all_rows, list) and all(r["symbol"] and r["positionSide"] == "BOTH"
                    and isinstance(r["positionAmt"], str) and dec(r["positionAmt"]).is_finite() for r in all_rows)
                    and len({r["symbol"] for r in all_rows}) == len(all_rows), "POSITION_UNCONFIRMED")
            require(not any(r["symbol"] == symbol and dec(r["positionAmt"]) for r in all_rows),
                    "POSITION_UNCONFIRMED")
            return D(0)
        require(isinstance(rows, list) and len(rows) == 1 and rows[0]["symbol"] == symbol
                and rows[0]["positionSide"] == "BOTH" and isinstance(rows[0]["positionAmt"], str), "POSITION_UNCONFIRMED")
        return dec(rows[0]["positionAmt"])
    except Exception:
        raise Refused("POSITION_UNCONFIRMED") from None


def confirm_position(client, symbol, expected):
    require(signed_position(client, symbol) == expected, "POSITION_UNCONFIRMED")


def expected_position(plan):
    before = dec(plan["before"])
    if plan.get("protection_only"):
        return before
    require(plan["side"] in ("BUY", "SELL"), "POSITION_UNCONFIRMED")
    filled = dec(plan["quantity"])
    return before + (filled if plan["side"] == "BUY" else -filled)


def verify_protected_position(plan, actual):
    require(actual and actual == expected_position(plan) and abs(actual) == dec(plan["stopQuantity"])
            and plan["stopSide"] == ("SELL" if actual > 0 else "BUY"), "POSITION_UNCONFIRMED")


def confirm_binding(j, work, plan, binding):
    original = j.original_binding(work)
    if original is not None or plan.get("intent_protocol"):
        require(original and original == binding, "BINDING_CHANGED")


def check_open_residuals(j, symbol, orders):
    """The only removable residual is a recorded sibling. Venue confirmation still needs both IDs."""
    residuals = [o for o in orders if o["venue_symbol"] == symbol]
    if not residuals:
        return
    siblings = j.db.execute("""SELECT * FROM orders WHERE owner=? AND pool=?
        AND journal_field(detail,'symbol')=? AND journal_field(detail,'remainingProtection') IS NOT NULL""",
        (*j.key, symbol))
    owned = {p[p["remainingProtection"] + "Order"] for p in (order_detail(r) for r in siblings)}
    require(all(o.get("order_scope") == "ALGO" and str(o.get("order_id")) in owned for o in residuals),
            "INTENT_OPEN_RESIDUAL_ORDER")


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


def build_orders(j, work, snapshot, report, client, *, wallet, verified_reversals=()):
    """Validate the whole basket before reserving the first leg. Never scale to a risk limit."""
    require(report.get("intent_protocol") == INTENT_PROTOCOL, "INTENT_PROTOCOL_REQUIRED")
    account = snapshot["portfolio"]
    limits = PortfolioLimits.model_validate(account["limits"])
    policy = runtime_policy(limits, limits.max_leverage)
    equity = dec(account["venue_reported_equity"])
    margin = dec(account["venue_reported_margin"])
    cash = dec(account["venue_reported_available"]) - dec(report["reserve_usd"])
    require("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" not in account["blockers"], "PROTECTION_READ_FAILED")
    require(all(o["reduce_only"] or o["close_position"] for o in account["orders"]), "PENDING_OPEN_ORDER")
    require(one_way_positions(account), "INTENT_POSITION_AMBIGUOUS")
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
        intent = row.get("intent")
        effect = position_effect(previous, target)
        require(intent and intent == row.get("effect") and effect != "noop", "INTENT_POSITION_MISMATCH")
        if symbol in verified_reversals:
            require(intent == "reverse" and effect == "open", "INTENT_POSITION_MISMATCH")
        else:
            require(intent == effect, "INTENT_POSITION_MISMATCH")
        if effect == "open":
            check_open_residuals(j, symbol, account["orders"])
        require(row.get("stages") == (["close", "open"] if intent == "reverse" else None), "INTENT_STAGES_INVALID")
        require(row.get("target_quantity") is not None and target == dec(row["target_quantity"]), "ORDER_TERMS_CHANGED")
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
        step = dec(precision["step_size"])
        require(step > 0 and not any(q % step for q in (abs(previous), abs(target))), "INTENT_LOT_MISMATCH")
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
        coverage = protected_stop(position, account["orders"]) if position else None
        old_stop = protected_stop(position, account["orders"], tightest=True) if position else None
        if previous:
            managed = j.db.execute("""SELECT * FROM orders
                                   WHERE owner=? AND pool=? AND state IN ('PROTECTED','REPLACEMENT')
                                   AND journal_field(detail,'symbol')=?""", (*j.key, symbol)).fetchall()
            require(len(managed) <= 1, "PRIOR_ORDER_UNCONFIRMED")
            if managed:
                prior = order_detail(managed[0])
                require(not active_replacements(j, prior["client"]), "PRIOR_ORDER_UNCONFIRMED")
                confirm_binding(j, managed[0]["work"], prior, j.grant()["binding"])
                require(prior["stopSide"] == ("SELL" if previous > 0 else "BUY"), "POSITION_UNCONFIRMED")
                old_take = dec(prior["takeProfit"]) if prior.get("takeProfit") else None
                constraint = dec(prior["stop"])
                old_stop = (max if previous > 0 else min)(old_stop or constraint, constraint)
        if target:
            stop = dec(row["stop_price"]) if row["stop_price"] else old_stop
            require(stop and stop > 0, "LOSS_BOUND_OR_EXIT_MISSING")
            require(stop == client._round_price(stop, precision["tick_size"]), "INTENT_PRICE_PRECISION")
            if previous*target > 0 and old_stop:
                require((stop-old_stop)*target >= 0, "INTENT_STOP_WIDENED")
            take = row.get("take_profit")
            if take is None and previous*target > 0:
                take = old_take
            if take is not None:
                take = dec(take)
                require(take == client._round_price(take, precision["tick_size"]), "INTENT_PRICE_PRECISION")
            worst = verify_exit_prices(target, stop, take, upper, lower, limits)
            require(not added or not previous or previous*target < 0 or coverage, "POSITION_PROTECTION_UNVERIFIED")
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
            # A venue helper may normalize an IOC, but it must never change the requested lot.
            try:
                native = BinanceTradingClient.ioc_parameters(symbol, side, quantity,
                    upper if side == "BUY" else lower, precision, closing, key)
            except ValueError as exc:
                raise Refused("VENUE_LOT_OR_NOTIONAL_LIMIT") from exc
            actual = dec(native["quantity"])
            require(quantity == actual, "INTENT_LOT_MISMATCH")
            amount = quantity*unit
            costs += amount*fee
            phase = ("close" if closing else "open") if intent == "reverse" else intent
            plans.append(dict(client=key, symbol=symbol, side=side, reduce=closing, amount=str(amount),
                              intent_protocol=INTENT_PROTOCOL, intent=intent, phase=phase,
                              product=row["product"], target_quantity=row["target_quantity"],
                              requested=str(quantity), params=native, mark=str(mark), reference=str(price),
                              stop=str(stop) if stop and (not closing or previous*target > 0) else None,
                              before=str(previous if closing or previous*target >= 0 else D(0)),
                              takeProfit=str(take) if take and (not closing or previous*target > 0) else None,
                              old_stop=str(old_stop) if old_stop else None,
                              oldTakeProfit=str(old_take) if old_take else None, leverage=leverage))
        if intent == "protect":
            require(stop != coverage or take != old_take, "INTENT_PROTECTION_UNCHANGED")
            plans.append(dict(client=client_id(*j.key, work, len(plans)), symbol=symbol, protection_only=True,
                              intent_protocol=INTENT_PROTOCOL, intent=intent, phase="protect",
                              product=row["product"], target_quantity=row["target_quantity"],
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


def compatible_order(row, *, reduce, quantity, ioc=False):
    """Missing optional venue echoes are harmless. An explicit contradiction is never a fill."""
    if "positionSide" in row and row["positionSide"] != "BOTH":
        return False
    if "reduceOnly" in row and str(row["reduceOnly"]).lower() != str(reduce).lower():
        return False
    if "origQty" in row and dec(row["origQty"]) != dec(quantity):
        return False
    if ioc and (row.get("type", "LIMIT") != "LIMIT" or row.get("timeInForce", "IOC") != "IOC"
                or str(row.get("closePosition", False)).lower() != "false"):
        return False
    return True


def confirm_order(client, plan, response=None):
    def confirmed(row):
        return (row.get("orderId") and row.get("clientOrderId") == plan["client"] and
                row.get("symbol") == plan["symbol"] and row.get("side") == plan["side"] and
                row.get("status") in {"FILLED", "EXPIRED", "CANCELED", "REJECTED", "EXPIRED_IN_MATCH"} and
                row.get("executedQty") is not None)
    def consistent(row):
        return (row.get("clientOrderId", plan["client"]) == plan["client"]
                and row.get("symbol", plan["symbol"]) == plan["symbol"]
                and row.get("side", plan["side"]) == plan["side"]
                and compatible_order(row, reduce=plan["reduce"], quantity=plan["params"]["quantity"], ioc=True))
    if response:
        require(consistent(response), "ORDER_UNKNOWN")
    if not response or not confirmed(response):
        response = client.get_order(plan["symbol"], client_order_id=plan["client"])
    require(confirmed(response) and consistent(response), "ORDER_UNKNOWN")
    filled = dec(response["executedQty"])
    require(0 <= filled <= dec(plan["params"]["quantity"]), "FILL_QUANTITY_UNCONFIRMED")
    require(not filled or response["status"] != "REJECTED", "FILL_QUANTITY_UNCONFIRMED")
    require(response["status"] != "FILLED" or filled == dec(plan["params"]["quantity"]), "FILL_QUANTITY_UNCONFIRMED")
    plan.update(order=str(response["orderId"]), quantity=str(filled), average=str(response.get("avgPrice") or "0"),
                venueStatus=response["status"], filledAt=response.get("updateTime"))
    return filled


def venue_id(value):
    # Compare canonical exchange IDs only. In particular, bool is a subclass of int.
    raw = str(value)
    return type(value) in (str, int) and raw.isascii() and raw.isdecimal() and not raw.startswith("0")


def commission(client, symbol, order, quantity, *, protection_side=None):
    trades = client._request("GET", "/papi/v1/um/userTrades", {"symbol": symbol, "orderId": order}, signed=True)
    require(isinstance(trades, list) and all(isinstance(t, dict) for t in trades), "FILL_FEES_UNCONFIRMED")
    fills = [t for t in trades if str(t["orderId"]) == str(order) and t["symbol"] == symbol]
    if protection_side is not None:
        require(len(fills) == len(trades) and all(
                venue_id(t.get("id")) and t.get("side") == protection_side and t.get("positionSide") == "BOTH"
                and isinstance(t.get("commissionAsset"), str) and t["commissionAsset"].split() == [t["commissionAsset"]]
                and t.get("commission") is not None for t in fills), "FILL_FEES_UNCONFIRMED")
    require(fills and len({str(t["id"]) for t in fills}) == len(fills)
            and all(t["commissionAsset"] and dec(t["qty"]) > 0 and dec(t["price"]) > 0 for t in fills)
            and sum(dec(t["qty"]) for t in fills) == dec(quantity), "FILL_FEES_UNCONFIRMED")
    fees = {}
    for t in fills:
        currency = t["commissionAsset"]
        fees[currency] = str(dec(fees.get(currency, "0")) + dec(t["commission"]))
    return dict(fees=fees, average=str(sum(dec(t["qty"])*dec(t["price"]) for t in fills)/dec(quantity)),
                realized=str(sum(dec(t["realizedPnl"]) for t in fills)), trades=[str(t["id"]) for t in fills])


def protection_terms_match(row, plan, leg):
    profit = leg == "take"
    expected = plan.get(leg + "Order")
    kind = "TAKE_PROFIT_MARKET" if profit else "STOP_MARKET"
    return (plan.get(leg + "Client") and row.get("clientAlgoId") == plan[leg + "Client"] and venue_id(row.get("algoId")) and
            (expected is None or str(row["algoId"]) == str(expected)) and
            row.get("symbol") == plan["symbol"] and row.get("side") == plan["stopSide"] and
            row.get("positionSide") == "BOTH" and str(row.get("reduceOnly")).lower() == "true" and
            str(row.get("closePosition")).lower() == "false" and
            row.get("workingType") == "MARK_PRICE" and row.get("algoType") == "CONDITIONAL" and
            str(row.get("priceProtect")).lower() == "false" and
            row.get("orderType", row.get("type")) == kind and row.get("type", kind) == kind and
            dec(row.get("quantity") or 0) == dec(plan["stopQuantity"]) > 0 and
            dec(row.get("triggerPrice") or 0) == dec(plan["takeProfit" if profit else "stop"]) > 0)


def untriggered(order):
    # PAPI explicitly returns an empty actualOrderId for untriggered legs. Missing fields are unknown.
    return (str(order.get("actualOrderId")) in ("", "0")
            and order.get("actualQty") is not None and dec(order["actualQty"]) == 0)


def protection_matches(row, plan, leg):
    return (row.get("algoStatus") in ("NEW", "WORKING") and protection_terms_match(row, plan, leg)
            and untriggered(row))


def open_protection(current, plan, leg):
    # Either identity ties a row to the original. A stale or duplicate echo is not absence.
    expected = plan.get(leg + "Order")
    client = plan.get(leg + "Client")
    require(isinstance(current, list) and client, "PROTECTION_UNCONFIRMED")
    rows = [o for o in current if o.get("clientAlgoId") == client or
            (expected is not None and str(o.get("algoId")) == str(expected))]
    if not rows:
        return None
    require(len(rows) == 1 and protection_matches(rows[0], plan, leg)
            and sum(str(o.get("algoId")) == str(rows[0]["algoId"]) for o in current) == 1,
            "PROTECTION_UNCONFIRMED")
    return rows[0]


def protection_legs(plan):
    return ("stop", "take") if plan.get("takeProfit") else ("stop",)


def placement_identity(ack, plan, leg):
    """ACKs may omit fields. Conflicting echoes cannot be treated as timeouts."""
    if ack is None:
        return None
    require(isinstance(ack, dict), "PROTECTION_UNCONFIRMED")
    raw = ack.get("raw_response")
    require(raw is None or isinstance(raw, dict), "PROTECTION_UNCONFIRMED")
    expected = plan[leg+"Client"]
    kind = "STOP_MARKET" if leg == "stop" else "TAKE_PROFIT_MARKET"
    trigger = dec(plan["stop" if leg == "stop" else "takeProfit"])
    ids = set()
    for row in (ack, raw or {}):
        require(not any(k in row for k in ("code", "error", "errorCode")), "PROTECTION_UNCONFIRMED")
        for key in ("algo_id", "algoId"):
            if row.get(key) is not None:
                require(venue_id(row[key]), "PROTECTION_UNCONFIRMED")
                ids.add(str(row[key]))
        for key, value in (("client_algo_id", expected), ("clientAlgoId", expected), ("symbol", plan["symbol"]),
                           ("side", plan["stopSide"]), ("orderType", kind), ("type", kind), ("positionSide", "BOTH"),
                           ("working_type", "MARK_PRICE"), ("workingType", "MARK_PRICE"),
                           ("algoType", "CONDITIONAL")):
            require(row.get(key) is None or row[key] == value, "PROTECTION_UNCONFIRMED")
        require(row.get("priceProtect") is None or str(row["priceProtect"]).lower() == "false",
                "PROTECTION_UNCONFIRMED")
        for key, value in (("quantity", dec(plan["stopQuantity"])), ("triggerPrice", trigger),
                           ("trigger_price", trigger), ("actualQty", D(0))):
            require(row.get(key) is None or dec(row[key]) == value, "PROTECTION_UNCONFIRMED")
        for key, value in (("reduceOnly", "true"), ("reduce_only", "true"), ("closePosition", "false")):
            require(row.get(key) is None or str(row[key]).lower() == value, "PROTECTION_UNCONFIRMED")
        require(all(row.get(k) in (None, "NEW", "WORKING") for k in ("status", "algoStatus"))
                and (row.get("actualOrderId") is None or str(row["actualOrderId"]) in ("", "0")),
                "PROTECTION_UNCONFIRMED")
    require(len(ids) <= 1, "PROTECTION_UNCONFIRMED")
    require(ids or any(row.get(k) == expected for row in (ack, raw or {})
                       for k in ("client_algo_id", "clientAlgoId")), "PROTECTION_UNCONFIRMED")
    return next(iter(ids), None)


def submitted_protection(error, plan, leg):
    # Precision and clock reads can time out before the POST. Only accept a read timeout
    # on this exact prepared request. Never persist the request, body or signed URL.
    request = error.request
    if (error.response is not None or not request or request.method != "POST"
            or request.url != BinanceTradingClient.PORTFOLIO_BASE_URL + "/papi/v1/um/algo/order"):
        return False
    body = parse_qs(request.body, keep_blank_values=True, strict_parsing=True)
    return (body["symbol"] == [plan["symbol"]] and body["clientAlgoId"] == [plan[leg+"Client"]]
            and body["side"] == [plan["stopSide"]] and body["workingType"] == ["MARK_PRICE"]
            and body["algoType"] == ["CONDITIONAL"] and body.get("priceProtect", ["false"]) == ["false"]
            and body["type"] == ["STOP_MARKET" if leg == "stop" else "TAKE_PROFIT_MARKET"]
            and body["reduceOnly"] == ["true"] and body.get("positionSide", ["BOTH"]) == ["BOTH"]
            and body.get("closePosition", ["false"]) == ["false"]
            and len(body["quantity"]) == len(body["triggerPrice"]) == 1
            and dec(body["quantity"][0]) == dec(plan["stopQuantity"]) > 0
            and dec(body["triggerPrice"][0]) == dec(plan["stop" if leg == "stop" else "takeProfit"]) > 0)


def protection_terms_hash(plan, leg):
    return digest([plan["symbol"], plan[leg+"Client"], leg, plan["stopSide"],
                   str(plan["stopQuantity"]), str(plan["stop" if leg == "stop" else "takeProfit"]),
                   "MARK_PRICE", "CONDITIONAL", "false"])


def protection_attempt_hash(j, plan, leg, binding):
    # Bind the attempted POST to the original account as well as the exact venue terms.
    return digest([*j.key, j.source(plan)["work"], plan["client"], binding, protection_terms_hash(plan, leg)])


def pin_protection(j, plan, leg, order_id, *, binding, recovered=False, old=None):
    """Persist each identity before another venue read or placement."""
    key = leg + "Order"
    require(venue_id(order_id) and plan.get(key) is None, "PROTECTION_UNCONFIRMED")
    with j.locked():
        row = j.check(plan)
        original = order_detail(row)
        require(original.get(key) is None and protection_terms_hash(original, leg) == protection_terms_hash(plan, leg)
                and binding and j.grant()["binding"] == j.original_binding(row["work"]) == binding,
                "PROTECTION_UNCONFIRMED")
        if recovered:
            require_attempt(j, plan, leg)
        else:
            require(row["state"] == "PROTECTING", "PROTECTION_UNCONFIRMED")
        if old is not None:
            link = check_replacement(j, old, plan)
        else:
            require(not active_replacements(j, plan["client"]), "PROTECTION_UNCONFIRMED")
        plan[key] = str(order_id)
        j.mark(plan, row["state"])
        if old is not None:
            terms = replacement_terms(j, link["old_work"], old, link["new_work"], plan, pending=True)
            changed = j.db.execute("""UPDATE protection_replacements SET terms_hash=?
                          WHERE owner=? AND pool=? AND old_work=? AND old_client=? AND new_work=?
                            AND new_client=? AND terms_hash=?""",
                          (terms, *j.key, link["old_work"], old["client"], link["new_work"], plan["client"],
                           link["terms_hash"]))
            require(changed.rowcount == 1, "PROTECTION_UNCONFIRMED")


def require_attempt(j, plan, leg):
    require(j and leg in protection_legs(plan) and not plan.get("protectionAckConflict")
            and plan.get(leg+"Order") is None and plan.get("client")
            and plan.get(leg+"Client") == plan["client"] + leg[0], "STOP_QUERY_UNKNOWN")
    row = j.check(plan)
    active = j.grant()["binding"]
    require(active and j.original_binding(row["work"]) == active, "BINDING_CHANGED")
    attempt = j.protection_attempt(plan, leg)
    require(attempt and attempt["terms_hash"] == protection_attempt_hash(j, plan, leg, active), "STOP_QUERY_UNKNOWN")
    return active


def recover_protection_ids(j, client, plan, current, *, old=None):
    for leg in protection_legs(plan):
        if plan.get(leg+"Order") is None:
            active = require_attempt(j, plan, leg)
            match = open_protection(current, plan, leg) or query_protection(client, plan, leg, j=j)
            pin_protection(j, plan, leg, match["algoId"], binding=active, recovered=True, old=old)


def confirm_protection(plan, current):
    return all(venue_id(plan.get(leg+"Order")) and open_protection(current, plan, leg)
               for leg in protection_legs(plan))


def query_protection(client, plan, leg, *, j=None):
    order_id = plan.get(leg+"Order")
    client_id_value = plan.get(leg+"Client")
    if not venue_id(order_id):
        require_attempt(j, plan, leg)
    # PAPI UM uses /algo/order for POST and DELETE only. A single-order
    # lookup (including terminal orders) is GET /algo/algoOrder.
    args = {"algoId": order_id} if venue_id(order_id) else {"clientAlgoId": client_id_value}
    order = client._request("GET", "/papi/v1/um/algo/algoOrder", args, signed=True)
    require(isinstance(order, dict) and protection_terms_match(order, plan, leg), "STOP_QUERY_UNKNOWN")
    return order


def unfilled_terminal(order):
    return order.get("algoStatus") in ("CANCELED", "EXPIRED") and untriggered(order)


def replacement_terms(j, old_work, old, new_work, new, *, pending=False, historical=False):
    """Only two account-bound journal entries can establish a replacement. Exclude mutable fees and states."""
    active = j.original_binding(old_work)
    require(active and j.original_binding(new_work) == active and (historical or j.grant()["binding"] == active),
            "BINDING_CHANGED")
    require(old["symbol"] == new["symbol"] and old["client"] != new["client"]
            and old_work != new_work and not old.get("protectionAckConflict")
            and (pending or not new.get("protectionAckConflict")),
            "PROTECTION_UNCONFIRMED")
    ids = []
    for p in (old, new):
        for leg in protection_legs(p):
            order_id = p.get(leg+"Order")
            require(p.get(leg+"Client") == p["client"] + leg[0], "PROTECTION_UNCONFIRMED")
            if pending and p is new and order_id is None:
                continue
            require(venue_id(order_id) and str(order_id) not in ids, "PROTECTION_UNCONFIRMED")
            ids.append(str(order_id))
    fields = ("client", "symbol", "product", "intent_protocol", "intent", "phase", "protection_only", "order",
              "side", "before", "quantity", "stopSide", "stopQuantity", "stop", "stopClient", "stopOrder",
              "takeProfit", "takeClient", "takeOrder")
    return digest([*j.key, active, old_work, new_work, *[{k: p.get(k) for k in fields} for p in (old, new)]])


def bind_replacement(j, old, new):
    """Persist the authorized pair before the first POST. Each pin extends the same private proof."""
    source, target = j.check(old), j.check(new)
    require(j.db.in_transaction and source["state"] in ("PROTECTED", "REPLACEMENT")
            and target["state"] == "PROTECTING" and not active_replacements(j, old["client"])
            and not active_replacements(j, new["client"]), "PROTECTION_UNCONFIRMED")
    terms = replacement_terms(j, source["work"], old, target["work"], new, pending=True)
    j.db.execute("""INSERT INTO protection_replacements
                    (owner,pool,old_work,old_client,new_work,new_client,terms_hash)
                    VALUES (?,?,?,?,?,?,?)""", (*j.key, source["work"], old["client"], target["work"], new["client"], terms))


def active_replacements(j, client_id):
    # A corrupt pointer can target a real, retired row. Verify both original scopes and terms
    # before deciding a link is historical. Also match the other endpoint's symbol within the same work.
    links = j.db.execute("""SELECT r.* FROM protection_replacements r
        JOIN orders subject ON subject.owner=? AND subject.pool=? AND subject.client=?
        LEFT JOIN orders a ON a.owner=r.owner AND a.pool=r.pool AND a.client=r.old_client AND a.work=r.old_work
        LEFT JOIN orders b ON b.owner=r.owner AND b.pool=r.pool AND b.client=r.new_client AND b.work=r.new_work
        WHERE (r.old_client=subject.client OR r.new_client=subject.client
           OR (r.owner=subject.owner AND r.pool=subject.pool AND
               ((r.old_work=subject.work AND (a.client IS NULL OR
                  journal_field(b.detail,'symbol')=journal_field(subject.detail,'symbol')))
                OR (r.new_work=subject.work AND (b.client IS NULL OR
                  journal_field(a.detail,'symbol')=journal_field(subject.detail,'symbol'))))))""",
        (*j.key, client_id)).fetchall()
    active = []
    for link in links:
        require((link["owner"], link["pool"]) == j.key, "PROTECTION_UNCONFIRMED")
        old, new = [j.db.execute("""SELECT * FROM orders WHERE owner=? AND pool=? AND work=? AND client=?""",
                    (*j.key, link[k+"_work"], link[k+"_client"])).fetchone() for k in ("old", "new")]
        require(old and new, "PROTECTION_UNCONFIRMED")
        original, replacement = order_detail(old), order_detail(new)
        retired = "REPLACEMENT_DONE" if original.get("protection_only") else "REPLACED"
        historical = (old["state"] == retired
                      or (old["state"] in ("STOPPED", "TAKE_PROFIT") and new["state"] == "CLOSED"))
        terms = replacement_terms(j, old["work"], original, new["work"], replacement,
                                  pending=not historical, historical=historical)
        require(terms == link["terms_hash"], "PROTECTION_UNCONFIRMED")
        if not historical:
            active.append(link)
    return active


def check_replacement(j, old, new, *, expected=None, pending=True):
    """A pointer is not proof. Authenticate both sources before fee, error or terminal handling."""
    old_row, new_row = j.check(old), j.check(new)
    links = active_replacements(j, old["client"])
    require(len(links) == 1 and active_replacements(j, new["client"]) == links, "PROTECTION_UNCONFIRMED")
    link = links[0]
    require((expected is None or expected == link) and (link["owner"], link["pool"]) == j.key
            and old_row["work"] == link["old_work"] and new_row["work"] == link["new_work"]
            and old["client"] == link["old_client"] and new["client"] == link["new_client"]
            and replacement_terms(j, link["old_work"], old, link["new_work"], new, pending=pending) == link["terms_hash"],
            "PROTECTION_UNCONFIRMED")
    return link


def verify_replacement(j, client, old, new, link):
    """Prove both sides together. Neither side may independently claim the same close."""
    check_replacement(j, old, new, expected=link)
    symbol = new["symbol"]
    expected = expected_position(new)
    verify_protected_position(new, expected)
    current = client.get_open_algo_orders(symbol)
    recover_protection_ids(j, client, new, current, old=old)
    link = check_replacement(j, old, new, pending=False)
    actual = signed_position(client, symbol)
    retired = "REPLACEMENT_DONE" if old.get("protection_only") else "REPLACED"
    if actual:
        require(actual == expected and confirm_protection(new, current), "PROTECTION_UNCONFIRMED")
        for leg in protection_legs(old):
            require(not open_protection(current, old, leg) and unfilled_terminal(query_protection(client, old, leg)),
                    "PROTECTION_UNCONFIRMED")
        outcomes = (retired, "REPLACEMENT" if new.get("protection_only") else "PROTECTED")
    else:
        old_status = protection_outcome(client, old, current)
        new_status = protection_outcome(client, new, current)
        winners = [p for p, status in ((old, old_status), (new, new_status)) if status in ("STOPPED", "TAKE_PROFIT")]
        require(len(winners) == 1, "STOP_FILL_UNKNOWN")
        verify_protected_position(winners[0], expected)
        outcomes = (retired if old_status == "CLOSED" else old_status, new_status)
    final = client.get_open_algo_orders(symbol)
    for p in (old, new):
        for leg in protection_legs(p):
            require(bool(open_protection(current, p, leg)) == bool(open_protection(final, p, leg)),
                    "PROTECTION_UNCONFIRMED")
    confirm_position(client, symbol, actual)
    with j.locked():
        check_replacement(j, old, new, expected=link, pending=False)
        for p, state in zip((old, new), outcomes):
            if p["state"] in ("STOPPED", "TAKE_PROFIT", "CLOSED"):
                require(p["state"] == state and order_detail(j.source(p)) == p, "STOP_FILL_UNKNOWN")
        # A linked retirement has one receipt. A terminal notice belongs only to the actual close.
        for p, state in zip((old, new), outcomes):
            if p["state"] != state:
                if state in ("STOPPED", "TAKE_PROFIT") or (actual and p is old):
                    publish_transition(j, p, state)
                else:
                    j.mark(p, state)


def update_protection(j, client, p, residual, guard):
    # Keep old protection until the exchange confirms every replacement on the actual remaining size.
    symbol = p["symbol"]
    require_pool_orders(j)
    guard(closing=True)
    confirm_position(client, symbol, residual)
    previous = j.db.execute("""SELECT o.*, i.mandate FROM orders o LEFT JOIN intents i USING(owner,pool,work)
                              WHERE o.owner=? AND o.pool=? AND o.state IN ('PROTECTED','REPLACEMENT')
                              AND journal_field(o.detail,'symbol')=?""",
                            (*j.key, symbol)).fetchall()
    candidates = []
    for row in previous:
        if row["client"] == p["client"]:
            continue
        old = j.load(row)
        confirm_binding(j, row["work"], old, j.grant()["binding"])
        require(row["mandate"] and not old.get("protectionAckConflict") and all(venue_id(old.get(leg+"Order"))
                and old.get(leg+"Client") for leg in protection_legs(old)), "PROTECTION_UNCONFIRMED")
        candidates.append((row["work"], old))
    require(len(candidates) <= 1, "PROTECTION_UNCONFIRMED")
    prior = candidates[0][1] if candidates else None
    if residual:
        p.update(stopClient=p["client"]+"s", stopQuantity=str(abs(residual)), stopSide="SELL" if residual > 0 else "BUY")
        if p.get("takeProfit"):
            p["takeClient"] = p["client"]+"t"
        active = j.grant()["binding"]
        for leg in protection_legs(p):
            terms_hash = protection_attempt_hash(j, p, leg, active)
            if prior is not None:
                current = client.get_open_algo_orders(symbol)
                for old_leg in protection_legs(prior):
                    require(open_protection(current, prior, old_leg)
                            or unfilled_terminal(query_protection(client, prior, old_leg)), "PROTECTION_UNCONFIRMED")
                confirm_position(client, symbol, residual)
            with j.locked():
                row = j.check(p)
                require_pool_orders(j)
                require(active and j.grant()["binding"] == j.original_binding(row["work"]) == active,
                        "BINDING_CHANGED")
                if leg == "stop":
                    require(row["state"] == ("RESERVED" if p.get("protection_only") else "FILLED"),
                            "ORDER_SNAPSHOT_MISMATCH")
                    j.mark(p, "PROTECTING")
                    if prior is not None:
                        bind_replacement(j, prior, p)
                else:
                    require(row["state"] == "PROTECTING", "ORDER_SNAPSHOT_MISMATCH")
                    if prior is not None:
                        check_replacement(j, prior, p)
            try:
                ack = client.place_stop_order(symbol, p["stopSide"], abs(residual),
                                              dec(p["stop"] if leg == "stop" else p["takeProfit"]),
                                              order_type="STOP_MARKET" if leg == "stop" else "TAKE_PROFIT_MARKET",
                                              client_algo_id=p[leg + "Client"])
                require(ack is not None, "PROTECTION_UNCONFIRMED")
            except ReadTimeout as error:
                require(submitted_protection(error, p, leg), "PROTECTION_UNCONFIRMED")
                ack = None
            try:
                order_id = placement_identity(ack, p, leg)
            except Exception:
                p["protectionAckConflict"] = leg
                raise Refused("PROTECTION_UNCONFIRMED") from None
            recovered = order_id is None
            if recovered:
                # A missing ACK is not a rejection. Query by the original client ID, never repost.
                with j.locked():
                    require(j.grant()["binding"] == j.original_binding(j.check(p)["work"]) == active, "BINDING_CHANGED")
                    if prior is not None:
                        check_replacement(j, prior, p)
                    j.record_protection_attempt(p, leg, terms_hash)
                require_attempt(j, p, leg)
                match = open_protection(client.get_open_algo_orders(symbol), p, leg) or query_protection(client, p, leg, j=j)
                order_id = match["algoId"]
            pin_protection(j, p, leg, order_id, binding=active, recovered=recovered, old=prior)
    current = client.get_open_algo_orders(symbol)
    if residual:
        require(confirm_protection(p, current), "PROTECTION_UNCONFIRMED")
    replaced, cancel = [], []
    if candidates and residual:
        guard()
        confirm_position(client, symbol, residual)
        check_replacement(j, prior, p, pending=False)
    for row_work, old in candidates:
        for leg in reversed(protection_legs(old)):
            # Both IDs must belong to this journal. Never cancel an owner's manual order.
            if venue_id(old.get(leg+"Order")) and open_protection(current, old, leg):
                cancel.append((old, leg))
                continue
            require(unfilled_terminal(query_protection(client, old, leg)), "PROTECTION_UNCONFIRMED")
        replaced.append((row_work, old))
    for old, leg in cancel:
        guard()
        current = client.get_open_algo_orders(symbol)
        require(not residual or confirm_protection(p, current), "PROTECTION_UNCONFIRMED")
        if open_protection(current, old, leg):
            confirm_position(client, symbol, residual)
            require_pool_orders(j)
            j.check(old)
            j.check(p)
            if residual:
                check_replacement(j, old, p, pending=False)
            client.cancel_algo_order(symbol, int(old[leg+"Order"]))
        require(unfilled_terminal(query_protection(client, old, leg)), "PROTECTION_UNCONFIRMED")
    if replaced:
        final = client.get_open_algo_orders(symbol)
        require(not any(open_protection(final, old, leg) for _, old in replaced for leg in protection_legs(old)),
                "PROTECTION_UNCONFIRMED")
        require(not residual or confirm_protection(p, final), "PROTECTION_UNCONFIRMED")
    confirm_position(client, symbol, residual)
    with j.locked():
        j.check(p)
        if prior is not None and residual:
            check_replacement(j, prior, p, pending=False)
        for _, old in replaced:
            j.mark(old, "REPLACEMENT_DONE" if old.get("protection_only") else "REPLACED")
        if residual:
            j.mark(p, "REPLACEMENT" if p.get("protection_only") else "PROTECTED")


def protection_outcome(client, p, current):
    symbol = p["symbol"]
    quantity = dec(p["stopQuantity"])
    open_legs, fills = [], []
    for leg in protection_legs(p):
        require(venue_id(p.get(leg+"Order")), "STOP_QUERY_UNKNOWN")
        if open_protection(current, p, leg):
            open_legs.append(leg)
            continue
        order = query_protection(client, p, leg)
        if unfilled_terminal(order):
            continue
        actual = order.get("actualOrderId")
        require(order.get("algoStatus") == "FINISHED" and venue_id(actual)
                and order.get("actualQty") is not None and dec(order["actualQty"]) == quantity > 0, "STOP_FILL_UNKNOWN")
        close = client.get_order(symbol, order_id=actual)
        require(isinstance(close, dict) and close.get("status") == "FILLED" and str(close.get("orderId")) == str(actual)
                and close.get("symbol") == symbol and close.get("side") == p["stopSide"]
                and close.get("positionSide") == "BOTH" and str(close.get("reduceOnly")).lower() == "true"
                and str(close.get("closePosition", False)).lower() == "false"
                and close.get("origQty") is not None and close.get("executedQty") is not None
                and dec(close["origQty"]) == dec(close["executedQty"]) == quantity, "STOP_FILL_UNKNOWN")
        fills.append((leg, dict(order=str(actual), quantity=str(close["executedQty"]),
                                **commission(client, symbol, actual, quantity, protection_side=p["stopSide"]))))
    require(len(fills) <= 1 and len(open_legs) <= 1, "STOP_FILL_UNKNOWN")
    confirm_position(client, symbol, D(0))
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
    require_pool_orders(j)
    require(not j.db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
            AND journal_field(detail,'symbol')=? AND state IN ('PROTECTED','REPLACEMENT')""",
            (*j.key, plan["symbol"])).fetchone(), "PRIOR_ORDER_UNCONFIRMED")
    symbol = plan["symbol"]
    rows = j.db.execute("""SELECT * FROM orders WHERE owner=? AND pool=?
                        AND journal_field(detail,'symbol')=? AND journal_field(detail,'remainingProtection') IS NOT NULL""",
                        (*j.key, plan["symbol"])).fetchall()
    def no_regular_orders():
        regular = client._request("GET", "/papi/v1/um/openOrders", {"symbol": symbol}, signed=True)
        require(isinstance(regular, list) and not regular, "INTENT_OPEN_RESIDUAL_ORDER")

    no_regular_orders()
    current = client.get_open_algo_orders(symbol)
    siblings = []
    for row in rows:
        prior = j.load(row)
        confirm_binding(j, row["work"], prior, j.grant()["binding"])
        leg = prior["remainingProtection"]
        require(leg in protection_legs(prior) and venue_id(prior.get(leg+"Order")), "PROTECTION_UNCONFIRMED")
        siblings.append((prior, leg, row["state"]))
    require(isinstance(current, list) and all(any(protection_matches(o, prior, leg) for prior, leg, _ in siblings)
            for o in current), "INTENT_OPEN_RESIDUAL_ORDER")
    for prior, leg, _ in siblings:
        if open_protection(current, prior, leg):
            guard()
            confirm_position(client, symbol, D(0))
            require_pool_orders(j)
            j.check(prior)
            if plan.get("client"):
                j.check(plan)
            client.cancel_algo_order(symbol, int(prior[leg+"Order"]))
            current = client.get_open_algo_orders(symbol)
            require(not open_protection(current, prior, leg), "PROTECTION_UNCONFIRMED")
        require(unfilled_terminal(query_protection(client, prior, leg)), "PROTECTION_UNCONFIRMED")
    if siblings:
        no_regular_orders()
        require(client.get_open_algo_orders(symbol) == [], "INTENT_OPEN_RESIDUAL_ORDER")
        with j.locked():
            for prior, _, state in siblings:
                del prior["remainingProtection"]
                j.mark(prior, state)


def require_pool_orders(j, *, before_reservation=False):
    invalid = j.db.execute("""SELECT 1 FROM orders o LEFT JOIN intents i USING(owner,pool,work)
                   WHERE o.owner=? AND o.pool=? AND
                     (NOT valid_order_identity(o.owner,o.pool,o.work,o.client,o.state,o.detail)
                      OR i.mandate IS NULL OR i.mandate=''
                      OR journal_field(i.result,'status') IS NULL
                      OR (? AND o.state IN ('RESERVED','SENDING','UNKNOWN','UNPROTECTED',
                                            'PROTECTION_UNKNOWN','PROTECTING','FILLED'))) LIMIT 1""",
                   (*j.key, before_reservation)).fetchone()
    require(not invalid, "PRIOR_ORDER_UNCONFIRMED")


def require_reserved(j, p):
    row = j.check(p)
    require(row["state"] == "RESERVED" and order_detail(row) == p
            and j.previous(row["work"])["status"] == "PENDING", "ORDER_SNAPSHOT_MISMATCH")
    confirm_binding(j, row["work"], p, j.grant()["binding"])
    require_pool_orders(j)


def send(j, client, p, guard, gate):
    require_reserved(j, p)
    guard()
    clear_flat_protection(j, client, p, guard)
    if p.get("protection_only"):
        try:
            update_protection(j, client, p, dec(p["before"]), guard)
        except Exception:
            with j.locked():
                j.mark(p, "UNPROTECTED" if not p.get("stopOrder") else "PROTECTION_UNKNOWN")
            raise Refused("PROTECTION_UNCONFIRMED") from None
        return True
    confirm_position(client, p["symbol"], dec(p["before"]))
    guard()
    with j.locked():
        require_reserved(j, p)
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
    after = expected_position(p)
    # A pause between fill and protection may only permit reducing protection on this fill.
    gate["protecting"] = True
    try:
        if after and not p.get("stop"):
            p["stop"] = p.get("old_stop")
            p["takeProfit"] = p.get("oldTakeProfit")
            require(p["stop"], "RESIDUAL_UNPROTECTED")
        update_protection(j, client, p, after, guard)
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
    if getattr(request, "intent_protocol", None) != INTENT_PROTOCOL:
        try:
            return historical_result(owner, pool, request.work) or dict(
                status="REJECTED", reason="INTENT_PROTOCOL_REQUIRED", orders=[])
        except ValueError:
            return dict(status="REJECTED", reason="PRIOR_ORDER_UNCONFIRMED", orders=[])
    with closing(database()) as db:
        j = Journal(db, owner, pool)
        with pool_lock(j.key):
            try:
                previous = j.previous(request.work)
            except ValueError:
                return dict(status="REJECTED", reason="PRIOR_ORDER_UNCONFIRMED", orders=[], intent_protocol=INTENT_PROTOCOL)
            if previous:
                return previous
            grant = j.grant()
            if not grant["enabled"] or request.revision != grant["revision"] or request.started < grant["updated"]:
                return dict(status="OBSERVATION", orders=[], intent_protocol=INTENT_PROTOCOL)
            try:
                return dispatch(j, grant, request)
            except Exception as exc:
                reason = str(exc) if isinstance(exc, Refused) else "VENUE_CHECK_UNAVAILABLE"
                with j.locked():
                    if j.previous(request.work):
                        tripped = reason in {"ORDER_UNKNOWN", "PROTECTION_UNCONFIRMED", "POSITION_UNCONFIRMED",
                                             "INTENT_REVERSE_NOT_FLAT"} or not isinstance(exc, Refused)
                        completed = any(p.get("order") or p.get("stopOrder") for p in j.entries(request.work))
                        return j.finish(request.work, "TRIPPED" if tripped else "PARTIAL" if completed else "REJECTED", reason)
                return dict(status="REJECTED", reason=reason, orders=[], intent_protocol=INTENT_PROTOCOL)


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
    prior = snapshot["portfolio"]
    require(all(account.get(k) == prior.get(k) for k in ("pool", "venue", "position_scope", "execution_account_id", "limits")),
            "RISK_OR_BINDING_CHANGED")
    require(account.get("positions") is not None and account.get("orders") is not None, "EXPOSURE_READ_INCOMPLETE")
    require(request.intent_protocol == INTENT_PROTOCOL, "INTENT_PROTOCOL_REQUIRED")
    require(request.expires_at == report["expires_at"] and time() <= report["valid_until"], "INTENT_EXPIRED")
    require(request.reserve == report["reserve_fraction"] and request.reserve_usd == report["reserve_min_usd"],
            "ORDER_TERMS_CHANGED")
    require(not set(account.get("blockers", [])) - {"SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"},
            "EXPOSURE_READ_INCOMPLETE")
    pending = {p["product"]: p for p in plans}
    targets = {target.product: target for target in request.targets}
    require(len(targets) == len(request.targets) == len(report["adjustments"]), "INTENT_POSITION_MISMATCH")
    remaining, verified_reversals = [], set()
    for row in report["adjustments"]:
        p = pending.get(row["product"])
        if not p:
            continue
        target = targets.get(row["product"])
        require(target and target.intent == p["intent"] and not intent_error(target)
                and target.stages == row["stages"], "INTENT_POSITION_MISMATCH")
        require(target.weight == row["weight"] and (target.weight is not None or dec(target.quantity) == dec(p["target_quantity"]))
                and target.stop == row["stop_price"] and target.take_profit == row["take_profit"]
                and target.max_risk == row["max_risk_fraction"] and target.exit == row["exit"], "ORDER_TERMS_CHANGED")
        if p["intent"] == "reverse":
            symbol = p["symbol"]
            closed = [c for c in j.entries(request.work) if c.get("product") == p["product"]
                      and c.get("intent_protocol") == INTENT_PROTOCOL and c.get("intent") == "reverse"
                      and c.get("phase") == "close" and c["symbol"] == symbol]
            require(len(closed) == 1 and p["phase"] == "open" and not p["reduce"]
                    and closed[0]["state"] == "CLOSED" and closed[0].get("venueStatus") == "FILLED"
                    and closed[0].get("order") and closed[0]["reduce"]
                    and not closed[0].get("feePending") and closed[0].get("fees") is not None
                    and dec(closed[0]["quantity"]) == abs(dec(row["actual_quantity"])) == dec(closed[0]["requested"]),
                    "INTENT_REVERSE_CLOSE_UNCONFIRMED")
            require(not any(dec(pos["quantity"]) for pos in account["positions"] if pos["venue_symbol"] == symbol),
                    "INTENT_REVERSE_NOT_FLAT")
            require(not any(o["venue_symbol"] == symbol for o in account["orders"]), "INTENT_REVERSE_RESIDUAL_ORDER")
            verified_reversals.add(symbol)
        remaining.append(dict(row, actual_quantity=p["before"]))
    reserve = max(dec(account["venue_reported_equity"]) * dec(request.reserve), dec(request.reserve_usd))
    recalculated = build_orders(j, request.work, dict(snapshot, portfolio=account),
                                dict(report, adjustments=remaining, reserve_usd=str(reserve)), client, wallet=wallet,
                                verified_reversals=verified_reversals)
    def terms(p):
        return (p["symbol"], p["product"], p["intent"], p["phase"], p["target_quantity"],
                p.get("side"), p["reduce"], p.get("stop"), p.get("takeProfit"), p.get("leverage"),
                p.get("params", {}).get("quantity"), p.get("params", {}).get("price"))
    require([terms(p) for p in recalculated] == [terms(p) for p in plans], "ORDER_TERMS_CHANGED")


def dispatch(j, grant, request):
    owner, pool = j.key
    frozen = request.snapshot
    require(request.intent_protocol == INTENT_PROTOCOL, "INTENT_PROTOCOL_REQUIRED")
    require(request.mode == "formal" and not frozen.get("origin") and frozen["portfolio"]["pool"] == pool and request.targets,
            "INVALID_FORMAL_SNAPSHOT")
    require(request.expires_at and 0 <= time()-frozen["as_of"] <= 120, "INTENT_OR_SNAPSHOT_STALE")
    require(frozen["portfolio"].get("status") == "AVAILABLE" and frozen["portfolio"].get("balance_observed_at")
            and 0 <= time()-frozen["portfolio"]["balance_observed_at"] <= 120, "CAPITAL_STALE")
    require_pool_orders(j, before_reservation=True)
    gate = {"protecting": False}
    with read_engine().connect() as conn:
        group = grant_group(_group(conn, owner, pool), grant)
        wallet, version = binding(conn, owner, group)
        require(grant["binding"] == version, "BINDING_CHANGED")
        account = capital(conn, owner, group)
        require(account.get("status") == "AVAILABLE", "CAPITAL_UNAVAILABLE")
        selected = group.get("execution_account", {}).get("id")
        require(account.get("execution_account_id") == frozen["portfolio"].get("execution_account_id") == selected,
                "RISK_OR_BINDING_CHANGED")
        require(all(account.get(k) == frozen["portfolio"].get(k) for k in ("pool", "venue", "position_scope")),
                "RISK_OR_BINDING_CHANGED")
        def positions(snapshot):
            return sorted((p["venue_symbol"], p.get("position_side") or "BOTH", dec(p["quantity"]))
                          for p in snapshot["positions"])
        require(positions(account) == positions(frozen["portfolio"]), "POSITION_CHANGED")
        require(order_terms(account) == order_terms(frozen["portfolio"]), "ORDERS_CHANGED")
        require(account["limits"] == frozen["portfolio"]["limits"], "RISK_OR_BINDING_CHANGED")
        if any(t.weight is not None for t in request.targets):
            require(dec(account["venue_reported_equity"]) == dec(frozen["portfolio"]["venue_reported_equity"]),
                    "CAPITAL_CHANGED")
        instruments = products(conn)
        for i in frozen["instruments"]:
            if i["product"]["id"] in {t.product for t in request.targets}:
                native = instruments.get(i["product"]["id"])
                require(native and all(native.get(k) == i["product"].get(k)
                        for k in ("venue", "symbol", "market", "kind", "currency", "settlement", "multiplier")),
                        "INSTRUMENT_CHANGED")
    fresh = dict(frozen, portfolio=account)
    report = assess(fresh, request)
    require(not report["conflicts"] and not report["missing"],
            next(iter(report["conflicts"]+report["missing"]), "RISK_REJECTED"))
    require(report["valid_until"], "STALE_EVIDENCE")
    valid_until = min(report["valid_until"], frozen["as_of"] + 120, frozen["portfolio"]["balance_observed_at"] + 120)

    def guard(*, closing=False):
        live = j.grant()
        require(live["binding"] == version, "BINDING_CHANGED")
        if not (closing and gate["protecting"]):
            require(live["enabled"] and live["revision"] == grant["revision"], "GRANT_CHANGED")
            require(request.expires_at == report["expires_at"] and time() <= valid_until, "INTENT_EXPIRED")
        with read_engine().connect() as conn:
            group_now = grant_group(_group(conn, owner, pool), live)
            require(binding(conn, owner, group_now)[1] == version and
                    account_limits(conn, group_now) == account["limits"], "RISK_OR_BINDING_CHANGED")

    client = client_for(group, wallet, guard)
    plans = build_orders(j, request.work, fresh, report, client, wallet=wallet)
    guard()
    with j.locked():
        require(j.grant() == grant, "GRANT_CHANGED")
        require(request.expires_at == report["expires_at"] and time() <= valid_until, "INTENT_EXPIRED")
        require_pool_orders(j, before_reservation=True)
        require(plans[0]["reduce"] or not j.fees_pending(), "FILL_FEES_UNCONFIRMED")
        j.reserve(request.work, request.mandate, plans, binding=version)
    for index, plan in enumerate(plans):
        require(j.check(plan)["work"] == request.work, "ORDER_SNAPSHOT_MISMATCH")
        if index and not plan["reduce"]:
            guard()
            require(not j.fees_pending(), "INTENT_REVERSE_CLOSE_UNCONFIRMED"
                    if plan["intent"] == "reverse" else "FILL_FEES_UNCONFIRMED")
            verify_next_leg(j, request, client, fresh, report, plans[index:], group, wallet)
        if not send(j, client, plan, guard, gate):
            with j.locked():
                return j.finish(request.work, "PARTIAL", "IOC_NOT_FULLY_FILLED")
    with j.locked():
        return j.finish(request.work, "EXECUTED")


def after_restart(db, owner):
    # The owner sweep also runs for paused mandates. Read-only reconciliation never submits an order.
    pending = db.execute("""SELECT pool, work FROM intents WHERE owner=?
                         AND journal_field(result, 'status')='PENDING'""", (owner,)).fetchall()
    for row in pending:
        j = Journal(db, owner, row["pool"])
        lock = pool_lock(j.key)
        if not lock.acquire(blocking=False):
            continue
        try:
            with j.locked():
                if j.previous(row["work"])["status"] != "PENDING":
                    continue
                for p in j.entries(row["work"]):
                    if p["state"] == "SENDING":
                        j.mark(p, "UNKNOWN")
                    elif p["state"] in ("FILLED", "PROTECTING"):
                        j.mark(p, "UNPROTECTED")
                j.finish(row["work"], "TRIPPED", "INTERRUPTED_RECONCILIATION")
        except (ValueError, KeyError, TypeError, RecursionError):
            # Leave the malformed pending intent unresolved. Other work still needs reconciliation.
            continue
        finally:
            lock.release()


def publish_transition(j, plan, state):
    row = j.source(plan)
    terminal = state != row["state"] and state in ("STOPPED", "TAKE_PROFIT")
    j.mark(plan, state)
    result = dict(status=state if terminal else "RECONCILED", orders=[plan], pool=j.pool)
    if state in ("UNPROTECTED", "PROTECTION_UNKNOWN") and not terminal:
        result.update(status="TRIPPED", reason="PROTECTION_UNCONFIRMED")
    j.notify(row["work"], row["mandate"], result)


def reconcile_fees(j, plan, client, *, pair=None):
    if not plan.get("feePending"):
        return
    row = j.check(plan)
    if pair is not None:
        check_replacement(j, *pair)
    active = j.grant()["binding"]
    require(active and j.original_binding(row["work"]) == active, "BINDING_CHANGED")
    require(venue_id(plan.get("order")) and dec(plan["quantity"]) > 0, "FILL_FEES_UNCONFIRMED")
    try:
        fees = commission(client, plan["symbol"], plan["order"], plan["quantity"])
    except Exception:
        return
    # A protection failure must not roll back known fees, reissue a close or change protection state.
    with j.locked():
        if pair is not None:
            check_replacement(j, *pair)
        else:
            require(not active_replacements(j, plan["client"]), "ORDER_SNAPSHOT_MISMATCH")
        require(j.grant()["binding"] == j.original_binding(row["work"]) == active, "BINDING_CHANGED")
        plan.update(fees)
        del plan["feePending"]
        j.mark(plan, row["state"])
        j.notify(row["work"], row["mandate"], dict(status="RECONCILED", orders=[plan], pool=j.pool))


def fail_protection(j, plan, *, pair=None):
    # Use only the original source or its own successful writes, never an uncommitted close calculation.
    with j.locked():
        if pair is not None:
            check_replacement(j, *pair)
        else:
            require(not active_replacements(j, plan["client"]), "ORDER_SNAPSHOT_MISMATCH")
        row = j.check(plan)
        if row["state"] not in ("PROTECTED", "REPLACEMENT"):
            return
        original = j.load(row)
        j.mark(original, "PROTECTION_UNKNOWN")
        if j.grant()["enabled"]:
            j.pause("保护单状态无法确认")
        j.notify(row["work"], row["mandate"], dict(status="TRIPPED", reason="STOP_QUERY_UNKNOWN", orders=[original]))


def reconcile(owner):
    with closing(database()) as db:
        after_restart(db, owner)
        rows = db.execute("""SELECT o.*, i.mandate FROM orders o LEFT JOIN intents i USING(owner,pool,work)
             WHERE o.owner=? AND (o.state IN ('UNKNOWN','UNPROTECTED','PROTECTED','REPLACEMENT','PROTECTION_UNKNOWN')
             OR NOT valid_order_identity(o.owner,o.pool,o.work,o.client,o.state,o.detail)
             OR i.mandate IS NULL OR i.mandate=''
             OR journal_field(i.result,'status') IS NULL
             OR journal_field(o.detail,'feePending')=1
             OR journal_field(o.detail,'remainingProtection') IS NOT NULL)""", (owner,)).fetchall()
        scheduled = {r["client"]: r for r in rows}
        checked, visited, failed = set(), set(), set()
        for row in rows:
            if row["client"] in visited:
                continue
            j = Journal(db, owner, row["pool"])
            lock = pool_lock(j.key)
            if not lock.acquire(blocking=False):
                continue
            group_ids, plans, pair = [row["client"]], [], None
            try:
                links = active_replacements(j, row["client"])
                require(len(links) <= 1, "PROTECTION_UNCONFIRMED")
                if links:
                    link = links[0]
                    group_ids = [link["old_client"], link["new_client"]]
                    require((link["owner"], link["pool"]) == j.key and row["client"] in group_ids
                            and len(set(group_ids)) == 2 and not visited.intersection(group_ids), "PROTECTION_UNCONFIRMED")
                selected = []
                for index, key in enumerate(group_ids):
                    source = scheduled.get(key)
                    if source is None:
                        source = db.execute("""SELECT o.*, i.mandate FROM orders o JOIN intents i USING(owner,pool,work)
                                               WHERE o.owner=? AND o.pool=? AND o.client=?""", (*j.key, key)).fetchone()
                        require(source and source["state"] in ("STOPPED", "TAKE_PROFIT", "CLOSED"), "STOP_QUERY_UNKNOWN")
                    require(source["mandate"], "ORDER_SNAPSHOT_MISMATCH")
                    if links:
                        require(source["work"] == link["new_work" if index else "old_work"], "ORDER_SNAPSHOT_MISMATCH")
                    plan = j.load(source)
                    j.check(plan)
                    selected.append(plan)
                if links:
                    check_replacement(j, *selected, expected=link)
                    pair = selected
                plans = selected
                visited.update(group_ids)
                with read_engine().connect() as conn:
                    group = grant_group(_group(conn, owner, row["pool"]), j.grant())
                    wallet, version = binding(conn, owner, group)
                    require(j.grant()["binding"] == version, "BINDING_CHANGED")
                    for plan in plans:
                        confirm_binding(j, j.source(plan)["work"], plan, version)
                client = client_for(group, wallet)
                if links:
                    for plan in plans:
                        reconcile_fees(j, plan, client, pair=pair)
                    verify_replacement(j, client, plans[0], plans[1], link)
                else:
                    reconcile_one(j, row, client, plan=plans[0])
                checked.update(set(group_ids).intersection(scheduled))
            except Exception:
                failed.add(row["client"])
                failed.update(p["client"] for p in plans if p["client"] in scheduled)
                for plan in plans:
                    try:
                        fail_protection(j, plan, pair=pair)
                    except (ValueError, KeyError, TypeError):
                        # A concurrent or malformed snapshot cannot authorize a write.
                        continue
            finally:
                lock.release()
        unresolved = failed.union(r["client"] for r in db.execute("""SELECT client FROM orders
            WHERE owner=? AND state IN ('RESERVED','SENDING','FILLED','PROTECTING','UNKNOWN',
                                           'UNPROTECTED','PROTECTION_UNKNOWN')""", (owner,)))
        counts = db.execute("""SELECT
            count(*) FILTER (WHERE journal_field(detail,'feePending')=1) AS fees,
            count(*) FILTER (WHERE journal_field(detail,'remainingProtection') IS NOT NULL) AS residual,
            (SELECT count(*) FROM intents WHERE owner=? AND
             coalesce(journal_field(result,'status'),'PENDING')='PENDING') AS pending
            FROM orders WHERE owner=?""", (owner, owner)).fetchone()
        total = len(unresolved) + counts["pending"]
        return dict(ok=len(checked) == len(rows) and not total and not counts["fees"],
                    scheduled=len(rows), checked=len(checked), unresolved=total,
                    pendingFees=counts["fees"], remainingProtection=counts["residual"])


def reconcile_one(j, row, client, *, plan=None):
    p = j.load(row) if plan is None else plan
    original = j.check(p)
    require(dict(row) == original and not active_replacements(j, original["client"]), "ORDER_SNAPSHOT_MISMATCH")
    active = j.grant()["binding"]

    def check_source():
        j.check(p)
        require(j.grant()["binding"] == active and not active_replacements(j, p["client"]), "BINDING_CHANGED")
        confirm_binding(j, original["work"], p, active)

    check_source()
    reconcile_fees(j, p, client)
    state, symbol = p["state"], p["symbol"]
    require(not p.get("protectionAckConflict"), "PROTECTION_UNCONFIRMED")
    sibling = p.get("remainingProtection")
    if sibling is not None:
        require(sibling in protection_legs(p) and venue_id(p.get(sibling+"Order")), "STOP_QUERY_UNKNOWN")
        open_orders = client.get_open_algo_orders(symbol)
        if not open_protection(open_orders, p, sibling):
            require(unfilled_terminal(query_protection(client, p, sibling)), "STOP_QUERY_UNKNOWN")
            del p["remainingProtection"]
            with j.locked():
                check_source()
                j.mark(p, state)
    if state == "UNKNOWN":
        filled = confirm_order(client, p)
        state = "UNPROTECTED" if filled else "UNFILLED"
        p["feePending"] = bool(filled)
        with j.locked():
            check_source()
            publish_transition(j, p, state)
        reconcile_fees(j, p, client)
    if state == "UNPROTECTED" and not p.get("stopClient"):
        if (not signed_position(client, symbol) and not expected_position(p)
                and not any(p.get(k) for k in ("stopOrder", "takeOrder", "takeClient"))):
            state = "CLOSED"
    elif state in ("UNPROTECTED", "PROTECTED", "REPLACEMENT", "PROTECTION_UNKNOWN"):
        current = client.get_open_algo_orders(symbol)
        recover_protection_ids(j, client, p, current)
        if confirm_protection(p, current):
            verify_protected_position(p, signed_position(client, symbol))
            state = "REPLACEMENT" if p.get("protection_only") else "PROTECTED"
        else:
            state = protection_outcome(client, p, current)
    if p["state"] != state:
        with j.locked():
            check_source()
            publish_transition(j, p, state)
    else:
        # An unchanged venue state still cannot confirm a superseded journal observation.
        check_source()
