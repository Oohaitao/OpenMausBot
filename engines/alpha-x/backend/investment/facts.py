"""Owner-scoped observations. No execution client, strategy selection or writes."""
import json
from datetime import datetime, timezone
from math import isfinite
from time import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from cryptography.fernet import InvalidToken
from requests.exceptions import RequestException
from sqlalchemy import text

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.equity_market import conversion_at
from services.canonical_market.source import instrument_catalog, instrument_id
from services.evidence_hash import digest
from services.factor_reads import active_custom_factors
from services.factor_registry import FACTOR_BY_NAME
from services.research_request_timeframes import TIMEFRAMES
from services.signal_workbench import signal_exchange
from services.trading_market_capital import observe_binance
from services.trading_risk_policy import configured_limits


def pools(connection, owner):
    # A shared connection is charged once. Never infer shared capital from
    # currency or a similar display name. Unbound ledgers are research-only.
    rows = connection.execute(text("""
        SELECT a.id, a.market_type, a.execution_mode, a.default_leverage, a.ledger_currency,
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
    groups = {}
    for row in rows:
        key = (row.canonical_identity_digest or row.connection_id or f"ledger-{row.id}")
        pool_id = digest([owner, row.exchange, key])[:20]
        group = groups.setdefault(pool_id, dict(id=pool_id, venue=row.exchange,
            bound=row.connection_id is not None, accounts=[], markets=[]))
        group["accounts"].append(dict(id=row.id, market=row.market_type, mode=row.execution_mode,
            leverage=row.default_leverage, currency=row.ledger_currency))
        if row.market_type not in group["markets"]:
            group["markets"].append(row.market_type)
    return list(groups.values())


def products(connection):
    items = {}
    rows = connection.execute(text("""
        SELECT key, value FROM system_configs
        WHERE key IN ('binance_available_symbols', 'hyperliquid_available_symbols')
    """))
    for key, value in rows:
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
            items[identity] = dict(id=identity, market="CRYPTO", venue=venue, symbol=native,
                kind="PERPETUAL", currency="USDT" if venue == "binance" else "USDC", multiplier=1,
                series=native.removesuffix("USDT") if venue == "binance" else native)
    for row in instrument_catalog("US_EQUITY", connection=connection)["instruments"]:
        if row["data_status"] != "available":
            continue
        identity = row["instrument_id"]
        items[identity] = dict(id=identity, market="US_EQUITY", venue=row["venue"],
            symbol=row["venue_symbol"], kind=row["instrument_type"], currency=row["quote_currency"],
            multiplier=row["contract_multiplier"], series=identity, underlying=row["underlying_id"],
            effective_at=row["effective_at"], received_at=row["received_at"],
            execution_status=row["execution_status"])
    return items


def catalog(owner):
    with read_engine().connect() as conn:
        return {"pools": pools(conn, owner), "products": list(products(conn).values())}


def capital(connection, owner, group):
    accounts = group["accounts"]
    limits = [configured_limits(connection, a["id"], group["venue"], a["leverage"]).model_dump()
              for a in accounts]
    policy = {key: min(item[key] for item in limits) for key in limits[0]}
    base = dict(pool=group["id"], accounts=accounts, limits=policy, orders_authorized=False,
                venue=group["venue"], available_net_of_margin=True)
    if not group["bound"] or group["venue"] != "binance":
        return dict(base, status="MISSING", blockers=["NO_SUPPORTED_READ_CONNECTION"])
    credentials = connection.execute(text("""
        SELECT e.credential_encrypted FROM trader_exchange_bindings b
        JOIN exchange_connections e ON e.id=b.connection_id
        WHERE b.account_id=:id AND b.role='execution' AND e.user_id=:owner
        AND e.environment='mainnet' AND e.exchange='binance' AND e.is_active
    """), {"id": accounts[0]["id"], "owner": owner}).scalar_one_or_none()
    try:
        data = json.loads(credentials)
        observation = observe_binance({"api_key_encrypted": data["api_key"],
                                       "secret_key_encrypted": data["secret_key"]})
    except (RequestException, InvalidToken, ValueError, KeyError, TypeError, OSError):
        return dict(base, status="UNAVAILABLE", blockers=["CAPITAL_READ_FAILED"])
    status = "AVAILABLE"
    at = observation.get("balance_observed_at")
    if not at or not 0 <= time() - at <= 120:
        status = "STALE"
    elif observation.get("account_status") != "NORMAL":
        status = "RESTRICTED"
    elif any(observation.get("venue_reported_" + key) is None for key in ("available", "equity", "margin")):
        status = "INCOMPLETE"
    return dict(base, **observation, status=status)


def _series(product):
    equity = product["market"] == "US_EQUITY"
    return (("equity_market.", "instrument_id={series:String}", "received_at") if equity
            else ("", "source={source:String} AND symbol={series:String}", "ingested_at"))


PERIODS = {seconds: name for name, seconds in TIMEFRAMES.items()}
METHODS = [
    dict(method="drift", question="持有指定周期的价格变化"),
    dict(method="momentum", question="沿前一段价格方向持有是否有效"),
    dict(method="reversal", question="逆前一段价格方向持有是否有效"),
]


def market_data(product, seconds, count, as_of, groups):
    prefix, scope, received = _series(product)
    client = get_clickhouse_client()
    params = dict(source=product["venue"], series=product["series"], period=seconds,
                  start=(as_of // seconds - count) * seconds, end=as_of)

    def query(table, fields, tail, condition):
        return list(client.query(f"""
            SELECT {fields} FROM {prefix}{table} FINAL
            WHERE {scope} AND ts>=fromUnixTimestamp({{start:Int64}})
                AND ts<fromUnixTimestamp({{end:Int64}}) AND {received}<=fromUnixTimestamp({{end:Int64}})
                {condition} {tail}
        """, parameters=params).named_results())

    data = {}
    if "bars" in groups:
        session = "argMax(session_status,ts)" if prefix else "'CONTINUOUS'"
        rows = query("market_klines_1m", f"""
            intDiv(toUnixTimestamp(ts),{{period:UInt32}})*{{period:UInt32}} AS t,
            argMin(open,ts) AS o, max(high) AS h, min(low) AS l, argMax(close,ts) AS c,
            sum(volume) AS v, sum(quote_volume) AS q, count() AS minutes,
            max(toUnixTimestamp({received})) AS available_at, {session} AS session
        """, "GROUP BY t HAVING minutes*60={period:UInt32} ORDER BY t",
        "AND is_closed=1 AND modulo(toUnixTimestamp(ts),60)=0 AND toUnixTimestamp(ts)+60<={end:Int64}")
        data["bars"] = [dict(row, close_at=row["t"]+seconds,
                             available_at=max(row["available_at"], row["t"]+seconds))
                        for row in rows if row["t"]+seconds <= as_of]
    for name, table, fields in [
        ("book", "market_orderbook_1m", "best_bid_avg, best_ask_avg, spread_avg, imbalance_avg, sample_count"),
        ("derivatives", "market_asset_metrics", "open_interest, funding_rate, mark_price, oracle_price"),
    ]:
        if name not in groups:
            continue
        # ts is the minute bucket, not the instant the book was observed.
        observed = "observed_at" if prefix else ("last_observed_at" if name == "book" else "ts")
        data[name] = query(table, f"""
            toUnixTimestamp({observed}) AS t, toUnixTimestamp({received}) AS available_at, {fields}
        """, "ORDER BY ts DESC LIMIT 1", f"AND {observed}<=fromUnixTimestamp({{end:Int64}})")
    return data


def current_factors(conn, product, seconds, as_of):
    # Online values are distinct from retrospective historical_value, even when
    # the two are stored on the same row. Do not silently fall back to older bars.
    if product["market"] != "CRYPTO":
        return []
    period = PERIODS[seconds]
    closed = as_of // seconds * seconds
    names = list(FACTOR_BY_NAME) + [row.name for row in active_custom_factors(conn)]
    rows = conn.execute(text("""
        SELECT id, factor_name, factor_category, value, timestamp,
               GREATEST(:closed, CEIL(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC'))::bigint) AS available_at
        FROM factor_values
        WHERE exchange=:source AND symbol=:symbol AND period=:period
          AND factor_name=ANY(:names) AND timestamp=:opened AND value IS NOT NULL
          AND created_at <= to_timestamp(:cutoff) AT TIME ZONE 'UTC'
        ORDER BY factor_name
    """), dict(source=product["venue"], symbol=product["series"], period=period, names=names,
               opened=closed-seconds, closed=closed, cutoff=as_of)).mappings()
    return [dict(r, period=period, source=product["venue"], symbol=product["series"],
                 unit=FACTOR_BY_NAME.get(r["factor_name"], {}).get("unit", ""),
                 close_at=closed, availability_basis="OBSERVED_DATABASE_WRITE")
            for r in rows if isfinite(r["value"])]


def references(conn, product, groups, as_of, seconds, start):
    evidence = {}
    args = dict(utc=datetime.fromtimestamp(as_of, timezone.utc).replace(tzinfo=None),
                start=datetime.fromtimestamp(start, timezone.utc).replace(tzinfo=None))

    def rows(query):
        return [dict(r) for r in conn.execute(text(query), args).mappings()]

    if "news" in groups:
        # Match an exact tag or ticker. For example, SOL must not match "solution".
        ticker = product["symbol"].removesuffix("USDT").split(":")[-1].upper()
        args.update(tag=json.dumps(ticker), ticker=ticker)
        evidence["news"] = rows("""
            SELECT id, title, source_domain, source_url, floor(extract(epoch FROM published_at))::bigint AS t,
                   ceil(extract(epoch FROM greatest(published_at,fetched_at)))::bigint AS available_at
            FROM news_articles
            WHERE fetched_at<=:utc AND published_at BETWEEN :start AND :utc
              AND (position(:tag IN symbols)>0 OR :ticker=ANY(regexp_split_to_array(upper(title),'[^A-Z0-9]+')))
            ORDER BY published_at DESC,id DESC LIMIT 5
        """)
    if "factors" in groups:
        evidence["factors"] = current_factors(conn, product, seconds, as_of)
    if "strategies" in groups:
        evidence["strategies"] = METHODS
    if "signals" in groups:
        args.update(venue=signal_exchange(product["venue"], product["market"]),
                    symbol=product["series"] if product["market"] == "CRYPTO" else product["symbol"].upper())
        evidence["signals"] = rows("""
            SELECT l.id,l.signal_id,l.pool_id,l.trigger_value,extract(epoch FROM l.triggered_at)::bigint AS t,
                   coalesce(s.signal_name,p.pool_name) AS signal_name
            FROM signal_trigger_logs l
            LEFT JOIN signal_definitions s ON s.id=l.signal_id
            LEFT JOIN signal_pools p ON p.id=l.pool_id AND p.source_type='market_signals'
            WHERE coalesce(s.exchange,p.exchange)=:venue AND l.symbol=:symbol
              AND l.triggered_at BETWEEN :start AND :utc
            ORDER BY l.triggered_at DESC,l.id DESC LIMIT 5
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


def snapshot(owner, settings, *, market_only=False):
    from fastapi.encoders import jsonable_encoder
    with read_engine().connect() as conn:
        group = next((p for p in pools(conn, owner) if p["id"] == settings.pool), None)
        if not group:
            raise ValueError("POOL_NOT_FOUND")
        catalog_items = products(conn)
        selected = [catalog_items.get(key) for key in settings.products]
        if any(not item or item["market"] not in group["markets"] for item in selected):
            raise ValueError("PRODUCT_OUTSIDE_MANDATE")
        portfolio = None if market_only else capital(conn, owner, group)
        at = int(time())
        items = []
        for product in selected:
            groups = set(settings.include)
            end = at // settings.interval * settings.interval
            start = end - settings.lookback * settings.interval
            data = references(conn, product, groups, at, settings.interval, start)
            problem = None
            try:
                data.update(market_data(product, settings.interval, settings.lookback, at, groups))
            except (ClickHouseError, OSError, TimeoutError):
                problem = "MARKET_UNAVAILABLE"
            bars = data.get("bars", [])
            if "bars" in groups and "factors" in groups and (not bars or bars[-1]["close_at"] != end):
                data["factors"] = []
            gaps = sum(max(0, (b["t"]-a["close_at"])//settings.interval) for a, b in zip(bars, bars[1:]))
            fx = conversion_at(dict(quote_currency=product["currency"], instrument_type=product["kind"],
                contract_multiplier=product["multiplier"], received_at=product.get("received_at", at),
                instrument_id=product["id"], effective_at=product.get("effective_at")), at, at)
            items.append(dict(product=product, data=data, missing=sorted(k for k in groups if not data.get(k)),
                requested=settings.lookback, closed=len(bars), gaps=gaps, error=problem,
                window=dict(start=start, end_exclusive=end, interval_seconds=settings.interval,
                            first_open=bars[0]["t"] if bars else None, last_close=bars[-1]["close_at"] if bars else None,
                            missing_bars=settings.lookback-len(bars) if "bars" in groups else None),
                factor_policy="LATEST_COMPLETED_BAR_OBSERVED_BY_CUTOFF" if "factors" in groups else None,
                fx=dict(quote_to_usd=fx[2], observed_at=fx[3], source="quant_equity_quote_fx"),
                units=dict(time="UTC seconds", price=product["currency"], volume="base", q=product["currency"],
                           funding_rate="ratio, indicative", open_interest="venue units")))
    result = clean(jsonable_encoder(dict(as_of=at, fetched_at=int(time()), scope=settings.model_dump(),
                                          portfolio=portfolio, instruments=items)))
    return dict(result, id=digest(result))


def changed(owner, settings, after, threshold=None):
    # A delayed probe may span several closes. Only inspect the part still observable
    # in the original window, without fetching balances or invoking an agent.
    now = int(time())
    width = settings.interval
    count = min(settings.lookback, now // width - after // width)
    if count <= 0 or "bars" not in settings.include:
        return False
    keys = settings.products
    if threshold is not None:
        if threshold["product"] not in keys:
            return False
        keys = [threshold["product"]]
    with read_engine().connect() as conn:
        group = next((p for p in pools(conn, owner) if p["id"] == settings.pool), None)
        if not group:
            return False
        items = products(conn)
    for key in keys:
        # Catalog ids include the venue. Never look up a namesake on another exchange.
        product = items.get(key)
        if not product or product["market"] not in group["markets"]:
            continue
        for bar in market_data(product, width, count, now, {"bars"})["bars"]:
            close = bar["c"]
            if bar["close_at"] <= after or close is None or not isfinite(close) or close <= 0:
                continue
            if threshold is None or (close >= threshold["price"] if threshold["direction"] == "above"
                                     else close <= threshold["price"]):
                return True
    return False
