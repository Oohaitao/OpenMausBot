"""Owner-scoped market and account observations for the investment lead."""
import json
from datetime import datetime, timezone
from math import isclose, isfinite
from time import monotonic, time

from clickhouse_connect.driver.exceptions import ClickHouseError
from cryptography.fernet import InvalidToken
from requests.exceptions import RequestException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.equity_market import conversion_at
from services.canonical_market.repository import MarketDataRepository, MINUTE_RECEIPT, book_issue, metric_times_match
from services.canonical_market.source import get_primary_source, instrument_catalog, instrument_id
from services.evidence_hash import digest
from services.factor_reads import active_custom_factors
from services.factor_market_evidence import HistoricalMarketEvidenceService
from services.factor_registry import FACTOR_BY_NAME
from services.research_request_timeframes import TIMEFRAMES
from services.signal_workbench import signal_exchange
from services.trading_market_capital import CapitalReadError, classify_capital_error, observe_binance
from services.trading_risk_policy import configured_limits
from .research import DERIVATIVE_METRICS, observe_conditions, rule_bars, with_metrics
from .discovery import (scan, eligible_products, exposure_products, latest_news, macro_rows, macro_events,
                        pool_rows, pool_events, research_directory)
from .public_market import public_market, frozen_quote, contract_filters


def pools(connection, owner):
    # A shared connection is charged once. Never infer shared capital from
    # currency or a similar display name. Unbound ledgers are research-only.
    rows = connection.execute(text("""
        SELECT a.id, a.market_type, a.execution_mode, a.max_leverage, a.ledger_currency,
               e.id AS connection_id, e.exchange, b.canonical_identity_digest
        FROM accounts a JOIN users u ON u.id=a.user_id
        LEFT JOIN trader_exchange_bindings t ON t.account_id=a.id AND t.role='execution'
        LEFT JOIN exchange_connections e ON e.id=t.connection_id AND e.user_id=a.user_id
            AND e.environment='mainnet' AND e.is_active
        LEFT JOIN exchange_account_bindings b ON b.account_id=a.id AND b.exchange=e.exchange
            AND b.environment='mainnet' AND b.status='ACTIVE'
        WHERE a.user_id=:owner AND NOT a.is_deleted AND a.is_active='true' AND u.is_active='true'
        ORDER BY a.id, e.id
    """), {"owner": owner}).mappings().all()
    # Verification must not orphan an existing mandate or reset its daily allowance.
    # Merge aliases of one physical account into the earliest connection's pool.
    aliases = {}
    for row in rows:
        if row.canonical_identity_digest and row.connection_id is not None:
            aliases.setdefault(row.canonical_identity_digest, set()).add(row.connection_id)
    primary = {item: min(ids) for ids in aliases.values() for item in ids}
    groups = {}
    for row in rows:
        key = primary.get(row.connection_id, row.connection_id) or f"ledger-{row.id}"
        pool_id = digest([owner, row.exchange, key])[:20]
        group = groups.setdefault(pool_id, dict(id=pool_id, venue=row.exchange,
            bound=row.connection_id is not None, accounts=[], markets=[]))
        if any(a["id"] == row.id for a in group["accounts"]):
            continue
        group["accounts"].append(dict(id=row.id, market=row.market_type, mode=row.execution_mode,
            leverage=row.max_leverage, currency=row.ledger_currency))
        if row.market_type not in group["markets"]:
            group["markets"].append(row.market_type)
    return list(groups.values())


def products(connection):
    items = {}
    rows = connection.execute(text("""
        SELECT key, value, CEIL(EXTRACT(EPOCH FROM COALESCE(updated_at, created_at) AT TIME ZONE 'UTC'))::bigint
        FROM system_configs
        WHERE key IN ('binance_available_symbols', 'hyperliquid_available_symbols')
    """))
    for key, value, received_at in rows:
        venue = key.split("_")[0]
        for entry in json.loads(value):
            native = entry.get("name") or ""
            if entry.get("type", entry.get("category")) not in (None, "crypto", "CRYPTO", "perpetual") or not native:
                continue
            if venue == "binance" and not native.endswith("USDT"):
                native += "USDT"
            if venue == "hyperliquid" and (":" in native or native.startswith("@")):
                continue
            identity = instrument_id("CRYPTO", venue, "PERPETUAL", native)
            base = native.removesuffix("USDT") if venue == "binance" else native
            items[identity] = dict(id=identity, market="CRYPTO", venue=venue, symbol=native,
                base=base, received_at=received_at, settlement="USDT" if venue == "binance" else "USDC",
                kind="PERPETUAL", currency="USDT" if venue == "binance" else "USDC", multiplier=1,
                series=base)
    for row in instrument_catalog("US_EQUITY", connection=connection)["instruments"]:
        if row["data_status"] != "available":
            continue
        identity = row["instrument_id"]
        base = row["underlying_id"].rsplit("/", 1)[-1] if row["underlying_id"] else None
        metadata = row.get("venue_metadata") or {}
        items[identity] = dict(id=identity, market="US_EQUITY", venue=row["venue"], base=base,
            settlement=metadata.get("marginAsset") if isinstance(metadata, dict) else None,
            symbol=row["venue_symbol"], kind=row["instrument_type"], currency=row["quote_currency"],
            multiplier=row["contract_multiplier"], series=identity, underlying=row["underlying_id"],
            effective_at=row["effective_at"], received_at=row["received_at"],
            execution_status=row["execution_status"])
    return items


def catalog(owner):
    from services.collection_jobs import configured_symbols
    with read_engine().connect() as conn:
        groups, instruments = pools(conn, owner), list(products(conn).values())
        try:
            with conn.begin_nested():
                symbols = configured_symbols(conn, get_primary_source())
            selected = [p["id"] for p in instruments if p["market"] == "CRYPTO"
                        and p["series"] in symbols]
        except (SQLAlchemyError, ValueError):
            selected = None
        return {"pools": groups, "products": instruments, "collection_products": selected}


def select_account(group, account_id):
    if account_id is None:
        return group
    selected = next((a for a in group["accounts"] if a["id"] == account_id and a.get("market") == "CRYPTO"), None)
    if not selected or group.get("venue") != "binance" or not group.get("bound"):
        raise ValueError("BINDING_CHANGED")
    # The original member IDs identify historical memory, daily usage and outstanding orders.
    return dict(group, execution_account=selected)


def risk_account(group):
    """Keep the pool's ledger identity without combining unrelated account limits."""
    members = group["accounts"]
    if "execution_account" in group:
        selected = group["execution_account"]
        if selected not in members or selected.get("market") != "CRYPTO":
            raise ValueError("BINDING_CHANGED")
        return selected
    # Older grants can identify only a pool. Never select a member by row order.
    candidates = members if len(members) == 1 else [a for a in members if a.get("market") == "CRYPTO"]
    if len(candidates) != 1:
        raise ValueError("RISK_ACCOUNT_AMBIGUOUS")
    return candidates[0]


def account_limits(connection, group):
    return configured_limits(connection, risk_account(group)["id"]).model_dump()


def bound_wallet(connection, owner, group):
    account = risk_account(group)
    credentials = connection.execute(text("""
        SELECT e.credential_encrypted FROM trader_exchange_bindings b
        JOIN exchange_connections e ON e.id=b.connection_id
        WHERE b.account_id=:id AND b.role='execution' AND e.user_id=:owner
        AND e.environment='mainnet' AND e.exchange='binance' AND e.is_active
    """), {"id": account["id"], "owner": owner}).scalar_one_or_none()
    data = json.loads(credentials)
    return {"api_key_encrypted": data["api_key"], "secret_key_encrypted": data["secret_key"]}


CAPITAL_FRESHNESS_MAX_AGE_SEC = 120
# Diagnostic-only last valid timestamps per pool; never replayed as current balance/exposure.
_LAST_VALID_CAPITAL: dict[str, dict] = {}


def _pool_market_coverage(pool_markets, observation, *, reason=None):
    coverage = {}
    market_cov = (observation or {}).get("market_coverage") if isinstance(observation, dict) else None
    blockers = set((observation or {}).get("blockers") or [])
    for market in pool_markets:
        if observation is None:
            coverage[market] = dict(
                status="UNCOVERED",
                observed_scopes=[],
                missing_scopes=[market],
                coverage_complete=False,
                reason=reason or "CAPITAL_READ_FAILED",
            )
            continue
        if market == "CRYPTO":
            observed_scopes = ["BINANCE_PORTFOLIO_MARGIN_ACCOUNT", "BINANCE_UM_POSITIONS", "BINANCE_UM_REGULAR_ORDERS"]
            missing_scopes = ["BINANCE_SPOT", "BINANCE_COIN_M", "BINANCE_CROSS_MARGIN"]
            if "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" in blockers:
                missing_scopes.append("BINANCE_UM_ALGO_ORDERS")
            else:
                observed_scopes.append("BINANCE_UM_ALGO_ORDERS")
            if isinstance(market_cov, dict) and market_cov.get("binance_spot", {}).get("status") == "AVAILABLE":
                observed_scopes.append("BINANCE_SPOT")
                missing_scopes = [s for s in missing_scopes if s != "BINANCE_SPOT"]
            if isinstance(market_cov, dict) and market_cov.get("binance_coin_m", {}).get("status") == "AVAILABLE":
                observed_scopes.append("BINANCE_COIN_M")
                missing_scopes = [s for s in missing_scopes if s != "BINANCE_COIN_M"]
            if isinstance(market_cov, dict) and market_cov.get("binance_cross_margin", {}).get("status") == "AVAILABLE":
                observed_scopes.append("BINANCE_CROSS_MARGIN")
                missing_scopes = [s for s in missing_scopes if s != "BINANCE_CROSS_MARGIN"]
            complete = (
                observation.get("coverage_complete") is True
                and not missing_scopes
                and "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED" not in blockers
                and "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" not in blockers
            )
            coverage[market] = dict(
                status="COMPLETE" if complete else "PARTIAL",
                observed_scopes=observed_scopes,
                missing_scopes=missing_scopes,
                coverage_complete=complete,
            )
        else:
            coverage[market] = dict(
                status="UNCOVERED",
                observed_scopes=[],
                missing_scopes=[f"{market}_EXPOSURE"],
                coverage_complete=False,
                reason="MARKET_NOT_COVERED_BY_BINANCE_UM_READ",
            )
    return coverage


def capital(connection, owner, group, *, leverage_symbols=()):
    started = monotonic()
    checked_at = int(time())
    pool_markets = list(group.get("markets") or [])
    last_valid_at = _LAST_VALID_CAPITAL.get(group["id"], {}).get("balance_observed_at")
    policy = account_limits(connection, group)
    base = dict(pool=group["id"], accounts=group["accounts"], limits=policy, orders_authorized=False,
                venue=group["venue"], available_net_of_margin=True,
                checked_at=checked_at, time_unit="UTC_SECONDS",
                freshness_ttl_sec=CAPITAL_FRESHNESS_MAX_AGE_SEC,
                pool_markets=pool_markets, last_valid_at=last_valid_at)
    if "execution_account" in group:
        base["execution_account_id"] = group["execution_account"]["id"]
    if not group["bound"] or group["venue"] != "binance":
        elapsed_ms = round((monotonic() - started) * 1000.0, 1)
        return dict(
            base,
            status="MISSING",
            blockers=["NO_SUPPORTED_READ_CONNECTION"],
            coverage_complete=False,
            coverage_status="UNAVAILABLE",
            freshness="UNAVAILABLE",
            observed_markets=[],
            unobserved_markets=pool_markets,
            pool_market_coverage=_pool_market_coverage(pool_markets, None, reason="NO_SUPPORTED_READ_CONNECTION"),
            read_error=dict(category="UNSUPPORTED_OR_UNBOUND", retryable=False, stage="binding",
                            http_status=None, venue_code=None),
            read_diagnostics=dict(elapsed_ms=elapsed_ms, attempts=0, retries=0, time_unit="UTC_SECONDS"),
        )
    try:
        wallet = bound_wallet(connection, owner, group)
        observation = observe_binance(wallet, leverage_symbols=leverage_symbols) if leverage_symbols else observe_binance(wallet)
    except (CapitalReadError, RequestException, InvalidToken, ValueError, KeyError, TypeError, OSError) as exc:
        elapsed_ms = round((monotonic() - started) * 1000.0, 1)
        if isinstance(exc, CapitalReadError):
            read_error = exc.to_dict()
            attempts = exc.attempts
            retries = max(0, exc.attempts - 1)
            stage = exc.stage
        else:
            read_error = classify_capital_error(exc, stage="observe_binance")
            attempts = 1
            retries = 0
            stage = read_error.get("stage")
        return dict(
            base,
            status="UNAVAILABLE",
            blockers=["CAPITAL_READ_FAILED"],
            coverage_complete=False,
            coverage_status="UNAVAILABLE",
            freshness="UNAVAILABLE",
            observed_markets=[],
            unobserved_markets=pool_markets,
            pool_market_coverage=_pool_market_coverage(pool_markets, None, reason="CAPITAL_READ_FAILED"),
            read_error=read_error,
            read_diagnostics=dict(elapsed_ms=elapsed_ms, attempts=attempts, retries=retries,
                                  stage=stage, budget_exhausted=bool(getattr(exc, "budget_exhausted", False)),
                                  rejected_after_budget=bool(getattr(exc, "rejected_after_budget", False)),
                                  blocking_elapsed_ms=getattr(exc, "blocking_elapsed_ms", None),
                                  time_unit="UTC_SECONDS"),
        )
    now = int(time())
    at = observation.get("balance_observed_at")
    received = observation.get("balance_received_at")
    age_sec = (now - at) if at is not None else None
    valid_until = (at + CAPITAL_FRESHNESS_MAX_AGE_SEC) if at is not None else None
    read_error = None
    if not at:
        status = "STALE"
        freshness = "MISSING_TIMESTAMP"
        read_error = dict(category="DECODE", retryable=False, stage="freshness", http_status=None, venue_code=None)
    elif now - at < 0 or (received is not None and (at > received or received > now)):
        status = "STALE"
        freshness = "FUTURE_TIMESTAMP"
        read_error = dict(category="STALE", retryable=True, stage="freshness", http_status=None, venue_code=None)
    elif now - at > CAPITAL_FRESHNESS_MAX_AGE_SEC:
        status = "STALE"
        freshness = "STALE"
        read_error = dict(category="STALE", retryable=True, stage="freshness", http_status=None, venue_code=None)
    elif observation.get("account_status") != "NORMAL":
        status = "RESTRICTED"
        freshness = "FRESH"
    elif any(observation.get("venue_reported_" + key) is None for key in ("available", "equity", "margin")):
        status = "INCOMPLETE"
        freshness = "FRESH"
    else:
        status = "AVAILABLE"
        freshness = "FRESH"

    pool_cov = _pool_market_coverage(pool_markets, observation)
    uncovered_markets = [m for m, info in pool_cov.items() if info["status"] != "COMPLETE"]
    blockers = list(observation.get("blockers") or [])
    coverage_complete = bool(
        observation.get("coverage_complete") is True
        and status == "AVAILABLE"
        and not uncovered_markets
        and "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED" not in blockers
        and "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" not in blockers
    )
    if status == "STALE":
        coverage_status = "STALE"
    elif coverage_complete:
        coverage_status = "COMPLETE"
    else:
        coverage_status = "PARTIAL"

    if status == "AVAILABLE":
        _LAST_VALID_CAPITAL[group["id"]] = dict(
            balance_observed_at=at,
            balance_received_at=received,
            checked_at=now,
        )
        last_valid_at = at

    merged_unobserved = list(observation.get("unobserved_markets") or [])
    for market in uncovered_markets:
        if market != "CRYPTO" and market not in merged_unobserved:
            merged_unobserved.append(market)

    result = {
        **base,
        **observation,
        "status": status,
        "checked_at": now,
        "age_sec": age_sec,
        "valid_until": valid_until,
        "freshness": freshness,
        "coverage_complete": coverage_complete,
        "coverage_status": coverage_status,
        "pool_market_coverage": pool_cov,
        "unobserved_markets": merged_unobserved,
        "last_valid_at": last_valid_at,
    }
    if read_error is not None:
        result["read_error"] = read_error
    if "read_diagnostics" not in result:
        result["read_diagnostics"] = dict(
            elapsed_ms=round((monotonic() - started) * 1000.0, 1),
            attempts=1,
            retries=0,
            time_unit="UTC_SECONDS",
        )
    return result


def _series(product):
    equity = product["market"] == "US_EQUITY"
    return (("equity_market.", "instrument_id={series:String}", "received_at") if equity
            else ("", "symbol={series:String}", "ingested_at"))


PERIODS = {seconds: name for name, seconds in TIMEFRAMES.items()}


def verified_observations(name, rows, cutoff, issues):
    result = []
    for row in rows:
        observed, received = row.pop("observed_ms"), row.pop("received_ms")
        if name == "book":
            issue = book_issue(row.pop("minute_ms"), observed, received, row["sample_count"])
        else:
            issue = None if metric_times_match(observed, received) else "METRICS_CLOCK_UNVERIFIED"
            row["available_at"] = (max(observed, received) + 999) // 1000
        if issue or max(observed, received) > cutoff * 1000:
            if issues is not None:
                issues[name] = issue or "NO_VERSION_VISIBLE_AT_CUTOFF"
            continue
        result.append(row)
    return result


def market_data(product, seconds, count, as_of, groups, *, history=False, received_through=None, issues=None):
    prefix, scope, received = _series(product)
    client = get_clickhouse_client()
    params = dict(venue=product["venue"], series=product["series"], period=seconds,
                  start=(as_of // seconds - count) * seconds, end=as_of, received_through=received_through or as_of)

    def query(table, fields, tail, condition):
        return list(client.query(f"""
            SELECT {fields} FROM (
                SELECT * FROM {prefix}{table} FINAL
                WHERE {scope} AND ts>=fromUnixTimestamp({{start:Int64}})
                    AND ts<fromUnixTimestamp({{end:Int64}}) AND {received}<=fromUnixTimestamp({{received_through:Int64}})
                    {"AND observed_at<=fromUnixTimestamp({end:Int64})" if prefix else ""}
                    {"ORDER BY ts, received_at DESC, version DESC LIMIT 1 BY ts" if prefix and table == "market_klines_1m" else ""}
            ) WHERE 1 {condition} {tail}
        """, parameters=params).named_results())

    data = {}
    if "bars" in groups:
        session = "argMax(session_status,ts)" if prefix else "'CONTINUOUS'"
        closed = "modulo(toUnixTimestamp(ts),60)=0" if prefix else MINUTE_RECEIPT
        rows = query("market_klines_1m", f"""
            intDiv(toUnixTimestamp(ts),{{period:UInt32}})*{{period:UInt32}} AS t,
            argMin(open,ts) AS o, max(high) AS h, min(low) AS l, argMax(close,ts) AS c,
            if(count(volume)=count(),sum(volume),NULL) AS v,
            if(count(quote_volume)=count(),sum(quote_volume),NULL) AS q, count() AS minutes,
            max(intDiv(toUnixTimestamp64Milli({received})+999,1000)) AS available_at, {session} AS session,
            {"[ {venue:String} ] AS sources, {venue:String} AS source" if prefix else "groupUniqArray(source) AS sources, argMax(source,ts) AS close_source"}
        """, "GROUP BY t HAVING minutes*60={period:UInt32} ORDER BY t",
        "AND is_closed=1 AND " + closed + " AND toUnixTimestamp(ts)+60<={end:Int64}")
        for row in rows:
            row["source"] = row.pop("close_source", product["venue"])
            row["sources"] = sorted(row["sources"])
            if not prefix:
                row["quote_unit"] = "USDT" if row["source"] == "binance" else "USD"
        data["bars"] = [dict(row, close_at=row["t"]+seconds,
                             available_at=max(row["available_at"], row["t"]+seconds))
                        for row in rows if row["t"]+seconds <= as_of]
        if not prefix and rows and ("flow" in groups or not received_through):
            # Only match complete minute sets in the same source and base unit.
            # A missing flow source must not discard the independent OHLCV.
            try:
                flows = query("market_flow_1m", """
                    intDiv(toUnixTimestamp(ts),{period:UInt32})*{period:UInt32} AS t,
                    groupUniqArray(source) AS origins,
                    sum(taker_buy_volume) AS buy, sum(taker_sell_volume) AS sell,
                    max(intDiv(toUnixTimestamp64Milli(ingested_at)+999,1000)) AS flow_time,
                    countIf(isFinite(taker_buy_volume) AND isFinite(taker_sell_volume)
                        AND taker_buy_volume>=0 AND taker_sell_volume>=0) AS valid
                """, "GROUP BY t HAVING count()=valid AND valid*60={period:UInt32}",
                   "AND " + MINUTE_RECEIPT + " AND toUnixTimestamp(ts)+60<={end:Int64}")
                by_time = {f["t"]: f for f in flows}
                for bar in data["bars"]:
                    f = by_time.get(bar["t"])
                    if not f or f["origins"] != [bar["source"]] or bar["sources"] != f["origins"]:
                        continue
                    total = f["buy"] + f["sell"]
                    if not total > 0 or not bar["v"] or not isclose(total, bar["v"], rel_tol=1e-7):
                        continue
                    bar.update(taker_buy_volume=f["buy"], taker_sell_volume=f["sell"], taker_buy_ratio=f["buy"]/total,
                               flow_available_at=max(f["flow_time"], bar["available_at"]))
            except (ClickHouseError, OSError, TimeoutError):
                if "flow" in groups:
                    raise
    for name, table, fields in [
        ("book", "market_orderbook_1m", "best_bid_avg, best_ask_avg, spread_avg, imbalance_avg, sample_count"),
        ("derivatives", "market_asset_metrics", "open_interest, funding_rate, mark_price, oracle_price"),
    ]:
        if name not in groups:
            continue
        # ts is the minute bucket, not the instant the book was observed.
        observed = "observed_at" if prefix else ("last_observed_at" if name == "book" else "ts")
        verify_book = name == "book" and not prefix
        # Verify the latest received bucket before rounding. Filtering an invalid
        # observation in WHERE would silently return the previous minute instead.
        clock = (f", toUnixTimestamp64Milli({observed}) AS observed_ms,"
                 " toUnixTimestamp64Milli(ingested_at) AS received_ms") if not prefix else ""
        if verify_book:
            clock += ", toUnixTimestamp64Milli(ts) AS minute_ms"
        tail = "ORDER BY ts DESC LIMIT 1"
        if history and name == "derivatives":
            tail = f"ORDER BY ts DESC LIMIT 1 BY intDiv(toUnixTimestamp({observed}),{{period:UInt32}})"
        data[name] = query(table, f"""
            toUnixTimestamp({observed}) AS t, intDiv(toUnixTimestamp64Milli({received})+999,1000) AS available_at, {fields},
            {"{venue:String} AS source" if prefix else "source"}{clock}
        """, tail, "" if verify_book else f"AND {observed}<=fromUnixTimestamp({{end:Int64}})")
        if not prefix:
            cutoff = as_of if verify_book else params["received_through"]
            data[name] = verified_observations(name, data[name], cutoff, issues)
        data[name].reverse()
    return data


def factor_matches(row, width, reconstructed):
    return (row["written_ms"] >= (row["timestamp"] + width) * 1000 and reconstructed is not None
            and isfinite(reconstructed) and isclose(row["value"], reconstructed, rel_tol=1e-9, abs_tol=1e-12))


def verified_factors(rows, symbol, period, issues, *, rejected=None):
    """Recheck retained microstructure inputs without replacing an original online value."""
    width = TIMEFRAMES[period]
    groups = {}
    excluded = set()
    for row in rows:
        if row["written_ms"] < (row["timestamp"] + width)*1000:
            excluded.add(row["id"])
            if rejected is not None:
                rejected[(row["timestamp"] + width, row["factor_name"])] = ["early_write"]
        elif FACTOR_BY_NAME.get(row["factor_name"], {}).get("compute_type") == "microstructure":
            groups.setdefault(row["factor_name"], []).append(row)
    evidence = None
    for name, group in groups.items():
        missing = "input_unverified"
        try:
            if evidence is None:
                evidence = HistoricalMarketEvidenceService(MarketDataRepository(group[0]["source"]), rejected=rejected)
            bars = [dict(timestamp=r["timestamp"], source=r["source"], observed_by_ms=r["written_ms"]) for r in group]
            points = dict(evidence.series(name, symbol, period, bars)[0])
        except (ClickHouseError, OSError, TimeoutError):
            points = {}
            missing = "read_failed"
        for r in group:
            close = r["timestamp"] + width
            if not factor_matches(r, width, points.get(close)):
                excluded.add(r["id"])
                if rejected is not None:
                    rejected.setdefault((close, name), ["value_mismatch" if close in points else missing])
    if excluded and issues is not None:
        issues["factors"] = "FACTOR_INPUT_UNVERIFIED"
    for r in rows:
        r.pop("written_ms")
    return [r for r in rows if r["id"] not in excluded]


def current_factors(conn, product, seconds, as_of, *, name=None, lookback=1, recent=(), issues=None):
    # Online values are distinct from retrospective historical_value, even when
    # the two are stored on the same row. Do not silently fall back to older bars.
    if product["market"] != "CRYPTO":
        return []
    period = PERIODS[seconds]
    closed = as_of // seconds * seconds
    names = list(FACTOR_BY_NAME) + [row.name for row in active_custom_factors(conn)]
    if name is not None:
        if name not in names:
            return []
        names = [name]
    rows = conn.execute(text("""
        SELECT DISTINCT ON (timestamp, factor_name) id, factor_name, factor_category, value, timestamp, exchange AS source,
               FLOOR(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC')*1000)::bigint AS written_ms,
               CEIL(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC'))::bigint AS available_at
        FROM factor_values
        WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period
          AND factor_name=ANY(:names) AND timestamp>=:opened AND timestamp<:closed AND value IS NOT NULL
          AND (timestamp>=:normal_start OR factor_name=ANY(:recent))
          AND created_at <= to_timestamp(:cutoff) AT TIME ZONE 'UTC'
        ORDER BY timestamp, factor_name, created_at DESC, id DESC
    """), dict(symbol=product["series"], period=period, names=names,
               opened=closed-max(lookback, 5 if recent else 1)*seconds, normal_start=closed-lookback*seconds,
               recent=list(recent), closed=closed, cutoff=as_of)).mappings()
    online = [dict(r, period=period, symbol=product["series"],
                   unit=FACTOR_BY_NAME.get(r["factor_name"], {}).get("unit", ""),
                   close_at=r["timestamp"]+seconds, availability_basis="OBSERVED_DATABASE_WRITE")
              for r in rows if isfinite(r["value"])]
    return verified_factors(online, product["series"], period, issues)


def references(conn, product, groups, as_of, seconds, start, *, historical=False, recent=(), issues=None):
    evidence = {}
    args = dict(utc=datetime.fromtimestamp(as_of, timezone.utc).replace(tzinfo=None),
                start=datetime.fromtimestamp(start, timezone.utc).replace(tzinfo=None))

    def rows(query):
        return [dict(r) for r in conn.execute(text(query), args).mappings()]

    if "news" in groups:
        # Match an exact tag or ticker. For example, SOL must not match "solution".
        ticker = (product.get("base") or product["symbol"]).upper()
        args.update(tag=json.dumps(ticker), ticker=ticker)
        args["use_tags"] = not historical
        evidence["news"] = rows("""
            SELECT id, title, source_domain, source_url, floor(extract(epoch FROM published_at))::bigint AS t,
                   ceil(extract(epoch FROM greatest(published_at,fetched_at,created_at)))::bigint AS available_at
            FROM news_articles
            WHERE fetched_at<=:utc AND published_at BETWEEN :start AND :utc
              AND (created_at IS NULL OR created_at<=:utc)
              AND ((:use_tags AND position(:tag IN symbols)>0) OR :ticker=ANY(regexp_split_to_array(upper(title),'[^A-Z0-9]+')))
            ORDER BY published_at DESC,id DESC LIMIT 5
        """)
    if "factors" in groups:
        evidence["factors"] = current_factors(conn, product, seconds, as_of, recent=recent, issues=issues)
    if "strategies" in groups:
        # Research methods are tools. They are not evidence of a live strategy.
        evidence["strategies"] = []
    if "signals" in groups and not historical:
        args.update(venue=signal_exchange(product["venue"], product["market"]), at=as_of,
                    symbol=product["series"] if product["market"] == "CRYPTO" else product["symbol"].upper())
        evidence["signals"] = rows("""
            SELECT l.id,l.signal_id,l.pool_id,
                   CASE WHEN jsonb_typeof(l.trigger_value::jsonb)='object' THEN l.trigger_value::jsonb - 'evaluation'
                        ELSE l.trigger_value::jsonb END AS trigger_value,extract(epoch FROM l.triggered_at)::bigint AS t,
                   COALESCE((l.trigger_value::jsonb->>'recorded_at')::bigint,:at) AS available_at,
                   CASE WHEN l.trigger_value::jsonb->>'recorded_at' IS NULL THEN 'OBSERVED_ON_READ'
                        ELSE 'SIGNAL_LOG' END AS availability_basis,
                   coalesce(l.trigger_value::jsonb->>'pool_name',l.trigger_value::jsonb->>'signal_name',s.signal_name,p.pool_name) AS signal_name
            FROM signal_trigger_logs l
            LEFT JOIN signal_definitions s ON s.id=l.signal_id
            LEFT JOIN signal_pools p ON p.id=l.pool_id AND p.source_type='market_signals'
            WHERE coalesce(s.exchange,p.exchange)=:venue AND l.symbol=:symbol
              AND l.triggered_at BETWEEN :start AND :utc
              AND COALESCE((l.trigger_value::jsonb->>'recorded_at')::bigint,:at)<=:at
            ORDER BY l.triggered_at DESC,l.pool_id NULLS LAST,l.id DESC LIMIT 8
        """)
    return evidence


def clean(value):
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean(v) for v in value]
    if isinstance(value, float) and not isfinite(value):
        return None
    return value


def _group(conn, owner, pool):
    group = next((p for p in pools(conn, owner) if p["id"] == pool), None)
    if not group:
        raise ValueError("POOL_NOT_FOUND")
    return group


def _available_product(product, cutoff):
    return (product.get("received_at") is not None and product["received_at"] <= cutoff
            and (product.get("effective_at") or 0) <= cutoff)


def signal_events(owner, request):
    """No account refresh, exchange requests or model calls while the signal stream is quiet."""
    through = int(time())
    start = datetime.fromtimestamp(max(request.since, through - 180), timezone.utc).replace(tzinfo=None)
    utc = datetime.fromtimestamp(through, timezone.utc).replace(tzinfo=None)
    with read_engine().connect() as conn:
        # 按发布位置只取新版本。情报源故障不阻断盘中信号，常规巡查仍独立补查。
        releases = []
        if request.macro_after is not None:
            try:
                releases = macro_rows(conn, owner, max(request.since, request.macro_after), through)
            except SQLAlchemyError:
                conn.rollback()
        rows = pool_rows(conn, start, utc, request.cursor) if request.signals else []
        if not rows and not releases:
            return dict(cursor=request.cursor, events=[], as_of=through)
        group = _group(conn, owner, request.pool)
        fixed, assets = set(request.products), set(request.trade_list)
        catalog = products(conn)
        allowed = {key: p for key, p in catalog.items() if p["market"] in group["markets"]
                   and (not fixed or key in fixed)
                   and (not assets or key in assets or p.get("base") and p["market"] + "/" + p["base"].upper() in assets)}
        eligible = research_directory(allowed, group.get("venue"))
        events = pool_events(eligible, rows, through)
        result = dict(cursor=rows[-1]["id"] if rows else request.cursor, events=events, as_of=through)
        if releases:
            # 已有持仓和在途只扩展情报核对范围，不扩大本人名单或新增敞口范围。
            eligible.update({k: catalog[k] for k in request.held_products
                             if k in catalog and catalog[k]["market"] in group["markets"]})
            events.extend(macro_events(releases, eligible, through))
            result["macro_at"] = releases[-1]["available_at"]
        return result


def discover(owner, request, *, grant_reader=None):
    now = int(time())
    cutoff = request.as_of or now
    if cutoff > now or request.after > cutoff:
        raise ValueError("INVALID_DISCOVERY_WINDOW")
    with read_engine().connect() as conn:
        group = _group(conn, owner, request.context.pool)
        catalog_items = products(conn)
        historical = request.as_of is not None
        if historical:
            catalog_items = {k: p for k, p in catalog_items.items() if _available_product(p, cutoff)}
        eligible = eligible_products(catalog_items, group, request.context)
        public = public_market(eligible, request.context.include, request.as_of)
        # Browsing and historical pages never refresh the live account.
        portfolio = None
        if request.probe and not historical:
            try:
                with conn.begin_nested():
                    grant = grant_reader(conn, owner, group) if grant_reader else {}
                    if grant.get("risk_error"):
                        raise ValueError(grant["risk_error"])
                    portfolio = capital(conn, owner, select_account(group, grant.get("account_id")))
            except SQLAlchemyError:
                portfolio = dict(
                    status="UNAVAILABLE",
                    blockers=["CAPITAL_READ_FAILED"],
                    checked_at=int(time()),
                    time_unit="UTC_SECONDS",
                    coverage_complete=False,
                    coverage_status="UNAVAILABLE",
                    freshness="UNAVAILABLE",
                    read_error=dict(category="DATABASE", retryable=True, stage="database",
                                    http_status=None, venue_code=None),
                )
        cutoff = request.as_of or int(time())
        return clean(scan(conn, catalog_items, group, request.context, request.after, cutoff,
                          public=public, portfolio=portfolio, query=request.query, offset=request.offset, limit=request.limit,
                          historical=historical, owner=owner))


def _instrument(conn, product, settings, at, *, historical=False, prior=None, quote=None, factor_history=None):
    groups = set(settings.include)
    width = settings.interval
    end = at // width * width
    start = end - settings.lookback * width
    data, issues, history = {}, {}, []
    asset = product["market"] + "/" + (product.get("base") or "")
    recent = getattr(settings, "factor_windows", {}).get(asset) if not historical else None
    # Preserve unaffected sources if one repository is down.
    for name in groups & {"news", "signals", "factors", "strategies"}:
        try:
            with conn.begin_nested():
                if name == "factors" and factor_history:
                    data[name] = current_factors(conn, product, width, at, name=factor_history,
                                                 lookback=settings.lookback, issues=issues)
                else:
                    data.update(references(conn, product, {name}, at, width, start, historical=historical, issues=issues,
                                           recent=recent if recent and settings.lookback >= 5 else ()))
                    if name == "factors" and recent:
                        # 历史行只供课题对照，不能冒充当前值或改变既有脚本的输入。
                        history = [r for r in data[name] if r["close_at"] < end]
                        data[name] = [r for r in data[name] if r["close_at"] == end]
        except SQLAlchemyError:
            issues[name] = "SOURCE_UNAVAILABLE"
    if historical and "signals" in groups:
        # No write timestamp on historical signals. Only a prior receipt proves visibility.
        data["signals"] = [r for r in (prior or {}).get("data", {}).get("signals", [])
                           if start <= r["t"] <= at]
        if not data["signals"]:
            issues["signals"] = "FIRST_SEEN_UNVERIFIED"
    if "strategies" in groups:
        issues["strategies"] = "NO_STRATEGY_EVIDENCE"
    for name in groups & {"bars", "book", "derivatives"}:
        try:
            data.update(market_data(product, width, settings.lookback, at, {name}, history=historical, issues=issues))
        except (ClickHouseError, OSError, TimeoutError):
            issues[name] = "MARKET_UNAVAILABLE"
    bars = data.get("bars", [])
    if not factor_history and "bars" in groups and "factors" in groups and (not bars or bars[-1]["close_at"] != end):
        data["factors"] = []
        issues["factors"] = "LATEST_BAR_UNCONFIRMED"
    gaps = sum(max(0, (b["t"]-a["close_at"])//width) for a, b in zip(bars, bars[1:]))
    try:
        _, _, fx, fx_at = conversion_at(dict(quote_currency=product["currency"], instrument_type=product["kind"],
            contract_multiplier=product["multiplier"], received_at=product.get("received_at") or at,
            instrument_id=product["id"], effective_at=product.get("effective_at")), at, at)
    except SQLAlchemyError:
        fx = fx_at = None
        issues["fx"] = "SOURCE_UNAVAILABLE"
    missing = sorted(k for k in groups if not data.get(k))
    if historical:
        for key in missing:
            issues.setdefault(key, "NO_VERSION_VISIBLE_AT_CUTOFF")
    return dict(product=product, data=data, missing=missing, issues=issues, quote=quote,
                **({"recent_factors": history} if history and data.get("factors") else {}),
                requested=settings.lookback, closed=len(bars), gaps=gaps,
                error=issues.get("bars"), as_of=at,
                window=dict(start=start, end_exclusive=end, interval_seconds=width,
                            first_open=bars[0]["t"] if bars else None, last_close=bars[-1]["close_at"] if bars else None,
                            missing_bars=settings.lookback-len(bars) if "bars" in groups else None),
                factor_policy="OBSERVED_HISTORY_BY_CUTOFF" if factor_history else "LATEST_COMPLETED_BAR_OBSERVED_BY_CUTOFF" if "factors" in groups else None,
                fx=dict(quote_to_usd=fx, observed_at=fx_at, source="quant_equity_quote_fx"),
                units=dict(time="UTC seconds", price="bar.quote_unit" if product["market"]=="CRYPTO" else product["currency"],
                           volume="base", taker_buy_ratio="fraction of same-source base volume",
                           q="source quote" if product["market"]=="CRYPTO" else product["currency"],
                           funding_rate="native indicative ratio, Binance per settlement / Hyperliquid hourly",
                           open_interest="venue units, compare only within source"))


def _receipt(**fields):
    from fastapi.encoders import jsonable_encoder
    result = clean(jsonable_encoder(dict(fetched_at=int(time()), **fields)))
    return dict(result, id=digest(result))


def _collection(conn):
    """Read the collector's own settings and task receipts once for this observation."""
    from services.collection_jobs import collection_enabled
    from services.collection_status import _configuration

    source = None
    try:
        source = get_primary_source()
        with conn.begin_nested():
            enabled = collection_enabled(conn, "CRYPTO")
        symbols, days, _, tasks = _configuration(source, source)
        history = []
        for task in tasks:
            # Recent sampling and retention share the table but are not historical backfills.
            if task.get("operation") in ("recent", "retention"):
                continue
            record = {field: task.get(field) for field in
                      ("id", "status", "progress", "symbols", "start", "end", "created_at", "updated_at")}
            record["results"] = [{field: row.get(field) for field in
                                  ("symbol", "status", "kline_count", "missing_minutes")}
                                 for row in task.get("results", [])]
            history.append(record)
        status = "AVAILABLE"
    except (SQLAlchemyError, KeyError, ValueError, TypeError):
        enabled, symbols, days, history, status = None, [], None, [], "UNAVAILABLE"
    return dict(source=source, market="CRYPTO", as_of=int(time()), enabled=enabled, status=status,
                selected_symbols=symbols, retention_days=days, backfill_tasks=history, coverage=[])


def _collection_coverage(collection, items):
    seen = set()
    for item in items:
        product = item["product"]
        if product["market"] != collection["market"] or product["series"] in seen:
            continue
        seen.add(product["series"])
        bars = item["data"].get("bars")
        selected = product["series"] in collection["selected_symbols"] if collection["status"] == "AVAILABLE" else None
        collection["coverage"].append(dict(product=product["id"], symbol=product["series"],
            venue_symbol=product["symbol"], selected=selected, requested=item["requested"],
            closed=len(bars) if bars is not None else None,
            missing=item["window"]["missing_bars"] if bars is not None else None,
            last_close=item["window"]["last_close"], available_at=max((b["available_at"] for b in bars or []),
                                                                    default=None)))


# Private to this process. A rebind cannot reuse the former key's fee schedule.
_fee_quotes = {}


def _study_costs(conn, owner, group, settings, candidates, selected, portfolio):
    """Freeze symbol-specific taker fees and an explicit adverse research scenario.
    An entry tolerance is never reported as measured slippage or used to set leverage.
    """
    if (not portfolio or portfolio.get("status") != "AVAILABLE" or group["venue"] != "binance"
            or not group["bound"] or settings.feeBps is not None and settings.slippageBps is not None):
        return {}
    from services.trading_venue_positions import _binance_reader, BINANCE_PORTFOLIO_URL
    focus = dict.fromkeys([*settings.follow, *selected, *(settings.target_products or [])])
    result, reader, wallet, attempts = {}, None, None, 0
    budget = monotonic() + 2.0
    for key in focus:
        product = candidates.get(key)
        if not product or product["venue"] != "binance" or product["kind"] != "PERPETUAL":
            continue
        if attempts >= 4:
            break
        attempts += 1
        observed = int(time())
        fee, slip = settings.feeBps, settings.slippageBps
        if fee is None:
            try:
                if wallet is None:
                    wallet = bound_wallet(conn, owner, group)
                cache_key = (digest(wallet["api_key_encrypted"]), product["symbol"])
                stamp, cached = _fee_quotes.get(cache_key, (0, None))
                if cached is None and 0 <= observed - stamp < 300:
                    continue
                if 0 <= observed - stamp < 3600 and cached is not None:
                    fee, observed = cached, stamp
                else:
                    # Research quotes are optional. Do not hold up a scan on a slow venue.
                    if monotonic() >= budget:
                        continue
                    if len(_fee_quotes) >= 128:
                        _fee_quotes.pop(next(iter(_fee_quotes)))
                    _fee_quotes[cache_key] = observed, None
                    if reader is None:
                        reader = _binance_reader(wallet, synchronize=True, timeout=(0.6, 0.9))
                    if monotonic() >= budget:
                        continue
                    terms = reader(BINANCE_PORTFOLIO_URL+"/papi/v1/um/commissionRate", symbol=product["symbol"])
                    if terms.get("symbol") != product["symbol"]:
                        break
                    fee = float(terms["takerCommissionRate"]) * 10000
                    observed = int(time())
                    if isfinite(fee) and fee >= 0:
                        _fee_quotes[cache_key] = observed, fee
            except (RequestException, InvalidToken, OSError, KeyError, ValueError, TypeError, AttributeError):
                break
        if slip is None:
            limit = portfolio["limits"].get("entry_deviation")
            if not limit or float(limit) <= 0:
                continue
            slip = float(limit)*10000
        if not (isfinite(fee) and isfinite(slip) and fee >= 0 and slip >= 0):
            continue
        result[key] = dict(feeBps=fee, slippageBps=slip, as_of=int(time()), fee_observed_at=observed,
                           fee_source="mandate" if settings.feeBps is not None else "binance_um_commissionRate",
                           slippage_source="mandate" if settings.slippageBps is not None else "entry_deviation_stress_per_side",
                           realized=False)
    return result


def snapshot(owner, settings, *, market_only=False, grant_reader=None):
    with read_engine().connect() as conn:
        group = _group(conn, owner, settings.pool)
        catalog_items = products(conn)
        eligible = eligible_products(catalog_items, group, settings)
        if market_only:
            eligible = {k: p for k, p in catalog_items.items() if p["market"] in group["markets"]}
        keys = list(dict.fromkeys(settings.products))
        grant = grant_reader(conn, owner, group) if grant_reader and not market_only else None
        if grant:
            if grant.get("risk_error"):
                raise ValueError(grant["risk_error"])
            group = select_account(group, grant.get("account_id"))
        symbols = set()
        if grant and grant["enabled"] and grant["supported"] and group["venue"] == "binance":
            targets = settings.target_products if settings.target_products is not None else keys or eligible
            symbols = {eligible[k]["symbol"] for k in targets if k in eligible
                       and eligible[k]["kind"] == "PERPETUAL" and eligible[k]["settlement"] == "USDT"}
        portfolio = None if market_only else capital(conn, owner, group, leverage_symbols=symbols)
        leverage = portfolio.pop("um_leverage", {}) if portfolio else {}
        filters = contract_filters() if symbols else {}
        exposures = {}
        if keys and portfolio:
            exposures, gaps = exposure_products(catalog_items, group, portfolio)
            keys.extend(key for key in exposures if key not in keys)
            if exposures or gaps:
                portfolio.update(exposure_reasons=exposures, exposure_gaps=gaps)
        if any(key not in eligible and key not in exposures for key in keys):
            raise ValueError("PRODUCT_OUTSIDE_MANDATE")
        candidates = {key: catalog_items[key] for key in keys} if keys else eligible
        collection = _collection(conn) if not market_only and "CRYPTO" in group["markets"] and "bars" in settings.include else None
        public = public_market(candidates, settings.include) if not market_only else ({}, {}, [])
        at = int(time())
        discovery = None
        if not market_only and (not keys or settings.target_products is not None):
            # 固定标的也记录异动基线。持仓保护仍可读名单外产品，不用巡查页替换本人选定的目标。
            start = max(at // settings.interval * settings.interval - settings.lookback * settings.interval,
                        at - max(settings.interval, 86400))
            discovery = scan(conn, catalog_items, group, settings, start, at, portfolio=portfolio, public=public, owner=owner)
            if not keys:
                keys = list(discovery["reasons"])
        costs = _study_costs(conn, owner, group, settings, candidates, keys, portfolio)
        # Discovery retains its own earlier cutoff. No fee retrieved after the freeze can enter the study.
        if costs:
            at = max(at, max(c["as_of"] for c in costs.values()))
        items = [_instrument(conn, catalog_items[key], settings, at, quote=public[0].get(key)) for key in keys]
        for item in items:
            product = item["product"]
            symbol = product["symbol"]
            if symbol in symbols and product["venue"] == "binance" and product["kind"] == "PERPETUAL":
                item["trading_terms"] = {**filters.get(symbol, {}), **leverage.get(symbol, {})}
            if product["id"] in costs:
                item["study_costs"] = costs[item["product"]["id"]]
        if (discovery is None or settings.products) and "news" in settings.include:
            try:
                with conn.begin_nested():
                    news_at = latest_news(conn, dict(utc=datetime.fromtimestamp(at, timezone.utc).replace(tzinfo=None)))
                if news_at is None or at - news_at > 86400:
                    for item in items:
                        item["issues"].setdefault("news", "NEWS_FEED_STALE" if news_at else "NEWS_FEED_EMPTY")
            except SQLAlchemyError:
                for item in items:
                    item["issues"].setdefault("news", "SOURCE_UNAVAILABLE")
    scope = settings.model_dump(exclude={"follow"})
    if settings.target_products is None:
        scope.pop("target_products")
    scope["products"] = keys
    if collection:
        _collection_coverage(collection, items)
    return _receipt(as_of=at, scope=scope, portfolio=portfolio, instruments=items, discovery=discovery,
                    collection=collection, **({"accountGrant": grant} if grant is not None else {}))


def _later_evidence(items, scope, original, purpose):
    """Only rows that landed in the existing warehouse after the original observation qualify."""
    cutoff = original["as_of"]
    now = int(time())
    if now <= cutoff:
        return None
    later = []
    width = scope["interval"]
    for item in items:
        product = item["product"]
        if (product["market"] != "CRYPTO"
                or not item["window"]["missing_bars"] or item["error"]):
            continue
        try:
            current = market_data(product, width, item["requested"], cutoff, {"bars"}, received_through=now)
        except (ClickHouseError, OSError, TimeoutError):
            continue
        known = {row["t"]: row for row in item["data"].get("bars", [])}
        new = [b for b in current["bars"] if cutoff < b["available_at"] <= now and b["t"] not in known]
        if not new:
            continue
        bars = sorted([*known.values(), *new], key=lambda b: b["t"])
        missing = item["requested"] - len(bars)
        window = dict(item["window"], first_open=bars[0]["t"], last_close=bars[-1]["close_at"], missing_bars=missing)
        proof = dict(source="market_klines_1m", venue=new[-1].get("source", product["venue"]), symbol=product["series"], interval=width,
                     start=window["start"], end_exclusive=window["end_exclusive"], added=len(new), missing=missing,
                     fetched_at=max(row["available_at"] for row in new), availability_basis="WAREHOUSE_INGESTED_AT",
                     status="PARTIAL" if missing else "COMPLETE")
        later.append(dict(product=product, units=item["units"], requested=item["requested"], window=window,
                          backfill=proof, data={"bars": bars}, closed=len(bars), as_of=now,
                          gaps=sum((b["t"] - a["close_at"]) // width for a, b in zip(bars, bars[1:])),
                          missing=[], issues={}, error=None))
    if not later:
        return None
    scoped = dict(scope, products=[row["product"]["id"] for row in later], include=["bars"], required=["bars"])
    return _receipt(origin=original["id"], original_as_of=cutoff, as_of=now, purpose=purpose, scope=scoped,
                    instruments=later, portfolio=None, evidence_only=True, retrospective=True,
                    independent_validation=False)


def evidence(owner, request):
    """Supplement a frozen view with independently referenced facts. Never re-read a live account."""
    from .api import Context
    original = request.snapshot
    cutoff = request.as_of
    if cutoff != original.get("as_of") or cutoff > int(time()) or not original.get("id"):
        raise ValueError("ORIGINAL_CUTOFF_REQUIRED")
    scope = original["scope"]
    include = request.include if request.include is not None else scope["include"]
    if request.factorHistory and "factors" not in include:
        raise ValueError("FACTOR_SOURCE_REQUIRED")
    if not set(include).issubset(scope["include"]):
        raise ValueError("SOURCE_OUTSIDE_MANDATE")
    keys = list(dict.fromkeys(request.products))
    settings = Context.model_validate({**scope, "products": keys, "include": include,
        "required": [name for name in scope["required"] if name in include],
        "interval": request.interval or scope["interval"], "lookback": request.lookback or scope["lookback"]})
    prior = {row["product"]["id"]: row for row in original["instruments"]}
    known = {p["id"]: p for p in (original.get("discovery") or {}).get("universe", [])}
    known.update({key: row["product"] for key, row in prior.items()})
    quotes = {q["product"]: q for q in (original.get("discovery") or {}).get("quotes", [])}
    quotes.update({key: row["quote"] for key, row in prior.items() if row.get("quote")})
    items, missing = [], {}
    with read_engine().connect() as conn:
        _group(conn, owner, scope["pool"])
        catalog_items = products(conn)
        candidates = {key: known.get(key) or catalog_items.get(key) for key in keys}
        cached, _, public_gaps = public_market({k: p for k, p in candidates.items() if p and k not in quotes},
                                               include, cutoff)
        for key in keys:
            product = candidates[key]
            if not product:
                missing[key] = "PRODUCT_NOT_FOUND"
            elif key not in known and not _available_product(product, cutoff):
                missing[key] = "PRODUCT_VERSION_NOT_VISIBLE_AT_CUTOFF"
            else:
                quote = frozen_quote(product, quotes[key], include, cutoff) if key in quotes else cached.get(key)
                items.append(_instrument(conn, product, settings, cutoff, historical=True, prior=prior.get(key),
                                         quote=quote, factor_history=request.factorHistory))
                frozen_costs = prior.get(key, {}).get("study_costs")
                if frozen_costs and frozen_costs["as_of"] <= cutoff:
                    items[-1]["study_costs"] = frozen_costs
    scoped = settings.model_dump()
    if settings.target_products is None:
        scoped.pop("target_products")
    scoped["products"] = [row["product"]["id"] for row in items]
    later = _later_evidence(items, scoped, original, request.purpose) if "bars" in include and not getattr(request, "frozen_only", False) else None
    return _receipt(origin=original["id"], as_of=cutoff, purpose=request.purpose,
                    scope=scoped, instruments=items, portfolio=None, unavailable=missing,
                    public_gaps=public_gaps, later_evidence=later, evidence_only=True)


def _market_revision(product, width, first, end, groups, now):
    """Small change detector for incomplete data. A later write invalidates the prior gap."""
    prefix, scope, received = _series(product)
    revisions = []
    client = get_clickhouse_client()
    tables = ["market_klines_1m"]
    if "derivatives" in groups:
        tables.append("market_asset_metrics")
    if "flow" in groups and not prefix:
        tables.append("market_flow_1m")
    for table in tables:
        row = client.query(f"""
            SELECT count(), max(toUnixTimestamp64Milli({received})), max(toUnixTimestamp(ts))
            FROM {prefix}{table} WHERE {scope}
            AND ts>=fromUnixTimestamp({{first:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})
            AND {received}<=fromUnixTimestamp({{cutoff:Int64}})
        """, parameters=dict(series=product["series"], first=first, end=end//width*width, cutoff=now)).result_rows[0]
        revisions.append(row)
    return digest([product["id"], width, first, end//width, revisions])


def _evaluate(bars, key, width, rules, after, now):
    # Only a contiguous, fully observed prefix advances the cursor. A newer valid hit remains actionable.
    length = max(map(rule_bars, rules))
    through = after // width * width
    first = latest = None
    for i in range(length - 1, len(bars)):
        if bars[i]["close_at"] <= after:
            continue
        rows = bars[i + 1 - length:i + 1]
        hit = observe_conditions(rows, rules, width, now)
        if not hit:
            continue
        if hit["close_at"] == through + width:
            through = hit["close_at"]
        latest = dict(product=key, source=rows[-1].get("source"), **hit)
        if hit["matched"]:
            units = [(rows[-1].get("quote_unit") if not r or r.metric == "close" else
                      "ratio" if r.metric in ("volume_ratio", "taker_buy_ratio") else "percent") for r in rules]
            first = dict(latest, version=digest(clean(rows[-1])), inputs=clean(rows), units=units)
            break
    return first, latest, through


def changed_batch(owner, probes):
    """Share one frozen read per compatible product window, retaining owner scope and individual rules."""
    now = int(time())
    batches, groups = {}, {}
    results = [dict(changed=False, gaps=[]) for _ in probes]
    with read_engine().connect() as conn:
        catalog_items = products(conn)
        for i, probe in enumerate(probes):
            settings, threshold = probe.context, probe.threshold
            width, after = settings.interval, probe.after
            if after // width >= now // width or "bars" not in settings.include:
                continue
            if settings.pool not in groups:
                groups[settings.pool] = _group(conn, owner, settings.pool)
            eligible = eligible_products(catalog_items, groups[settings.pool], settings)
            rules = [threshold.rule, *getattr(threshold, "additional", [])] if threshold else [None]
            needs_metrics = any(rule and rule.metric in DERIVATIVE_METRICS for rule in rules)
            if needs_metrics and "derivatives" not in settings.include:
                results[i]["gaps"].append("DERIVATIVES_NOT_INCLUDED")
                continue
            keys = [threshold.product] if threshold else settings.products
            for key in dict.fromkeys(keys):
                if key not in eligible or settings.products and key not in settings.products:
                    results[i]["gaps"].append("PRODUCT_OUTSIDE_MANDATE")
                    continue
                product = eligible[key]
                needs_flow = any(r and r.metric == "taker_buy_ratio" for r in rules)
                group = (settings.pool, key, product["market"], product["venue"], product["series"], width, needs_metrics, needs_flow)
                batches.setdefault(group, []).append((i, rules, after))
    for (_, key, _, _, _, width, needs_metrics, needs_flow), items in batches.items():
        product = catalog_items[key]
        fields = {"bars", "derivatives"} if needs_metrics else {"bars"}
        if needs_flow:
            fields.add("flow")
        start = min(after // width - max(map(rule_bars, rules)) + 1 for _, rules, after in items)
        # A permanent gap (for example, a weekend) must not hide later closes.
        # Chunk long interruptions, retaining the lookback across boundaries.
        stop = now // width
        window = max(max(map(rule_bars, rules)) for _, rules, _ in items)
        try:
            revision = _market_revision(product, width, start*width, now, fields, now)
            if all(probes[i].revision == revision for i, _, _ in items):
                for i, _, _ in items:
                    results[i].update(revision=revision, unchanged=True)
                continue
            earliest = min(after // width for _, _, after in items)
            progress = {i: after // width * width for i, _, after in items}
            for chunk in range(earliest, stop, 4000):
                end = min(stop, chunk + 4000) * width
                begin = start if chunk == earliest else chunk - window + 1
                data = market_data(product, width, end//width - begin, end, fields, history=True, received_through=now)
                bars = with_metrics(data, width)
                for i, rules, after in items:
                    result = results[i]
                    if after >= end or ("hit" in result and result["hit"]["close_at"] <= chunk * width):
                        continue
                    hit, latest, through = _evaluate(bars, key, width, rules, max(after, chunk*width), now)
                    if len(probes[i].context.products) == 1 or probes[i].threshold:
                        result["revision"] = revision
                    if hit and ("hit" not in result or (hit["close_at"], hit["available_at"]) <
                                (result["hit"]["close_at"], result["hit"]["available_at"])):
                        result.update(changed=True, hit=hit)
                    if latest and latest["close_at"] > result.get("latest", {}).get("close_at", 0):
                        result["latest"] = latest
                    if through < (hit["close_at"] if hit else end) and key + ":INCOMPLETE_WINDOW" not in result["gaps"]:
                        result["gaps"].append(key + ":INCOMPLETE_WINDOW")
                    if progress[i] >= chunk * width:
                        progress[i] = through
            for i, through in progress.items():
                results[i]["through"] = min(results[i].get("through", through), through)
        except (ClickHouseError, OSError, TimeoutError):
            for i, _, _ in items:
                results[i]["gaps"].append(key + ":MARKET_UNAVAILABLE")
                results[i].pop("revision", None)
    return results


def changed(owner, settings, after, threshold=None):
    from types import SimpleNamespace
    return changed_batch(owner, [SimpleNamespace(context=settings, after=after, threshold=threshold, revision=None)])[0]
