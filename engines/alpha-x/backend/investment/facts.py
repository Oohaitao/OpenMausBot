"""Owner-scoped market and account observations for the investment lead."""
import json
from datetime import datetime, timezone
from math import isfinite
from time import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from cryptography.fernet import InvalidToken
from requests.exceptions import RequestException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.equity_market import conversion_at
from services.canonical_market.source import get_primary_source, instrument_catalog, instrument_id
from services.evidence_hash import digest
from services.factor_reads import active_custom_factors
from services.factor_registry import FACTOR_BY_NAME
from services.research_request_timeframes import TIMEFRAMES
from services.signal_workbench import signal_exchange
from services.trading_market_capital import observe_binance
from services.trading_risk_policy import configured_limits
from .research import DERIVATIVE_METRICS, observe_conditions, rule_bars, with_metrics
from .discovery import scan, eligible_products, exposure_products, latest_news, pool_rows, pool_events, research_directory
from .public_market import public_market, frozen_quote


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


def account_limits(connection, group, grant=None):
    accounts = group["accounts"]
    limits = [configured_limits(connection, a["id"], group["venue"], a["leverage"]).model_dump()
              for a in accounts]
    minimums = {"stop_min", "take_profit_min"}
    policy = {key: (max if key in minimums else min)(item[key] for item in limits) for key in limits[0]}
    if grant and grant["enabled"]:
        policy["max_leverage"] = min(policy["max_leverage"], grant["limits"]["leverage"])
    return policy


def bound_wallet(connection, owner, group):
    accounts = group["accounts"]
    credentials = connection.execute(text("""
        SELECT e.credential_encrypted FROM trader_exchange_bindings b
        JOIN exchange_connections e ON e.id=b.connection_id
        WHERE b.account_id=:id AND b.role='execution' AND e.user_id=:owner
        AND e.environment='mainnet' AND e.exchange='binance' AND e.is_active
    """), {"id": accounts[0]["id"], "owner": owner}).scalar_one_or_none()
    data = json.loads(credentials)
    return {"api_key_encrypted": data["api_key"], "secret_key_encrypted": data["secret_key"]}


def capital(connection, owner, group, grant=None):
    allowance = None
    if grant is None:
        from contextlib import closing
        from .live_ledger import database, Journal
        with closing(database()) as db:
            journal = Journal(db, owner, group["id"])
            grant = journal.grant()
            if grant["enabled"]:
                usage = journal.usage()
                limits = grant["limits"]
                allowance = dict(day=usage["day"], per_order_usd=limits["perOrder"],
                                 remaining_usd=max(0, limits["perDay"]-float(usage["used"])),
                                 remaining_orders=max(0, limits["orders"]-usage["count"]))
    policy = account_limits(connection, group, grant)
    base = dict(pool=group["id"], accounts=group["accounts"], limits=policy, live_allowance=allowance, orders_authorized=False,
                venue=group["venue"], available_net_of_margin=True)
    if not group["bound"] or group["venue"] != "binance":
        return dict(base, status="MISSING", blockers=["NO_SUPPORTED_READ_CONNECTION"])
    try:
        observation = observe_binance(bound_wallet(connection, owner, group))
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
            else ("", "symbol={series:String}", "ingested_at"))


PERIODS = {seconds: name for name, seconds in TIMEFRAMES.items()}


def market_data(product, seconds, count, as_of, groups, *, history=False, received_through=None):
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
        rows = query("market_klines_1m", f"""
            intDiv(toUnixTimestamp(ts),{{period:UInt32}})*{{period:UInt32}} AS t,
            argMin(open,ts) AS o, max(high) AS h, min(low) AS l, argMax(close,ts) AS c,
            if(count(volume)=count(),sum(volume),NULL) AS v,
            if(count(quote_volume)=count(),sum(quote_volume),NULL) AS q, count() AS minutes,
            max(intDiv(toUnixTimestamp64Milli({received})+999,1000)) AS available_at, {session} AS session,
            {"[ {venue:String} ] AS sources, {venue:String} AS source" if prefix else "groupUniqArray(source) AS sources, argMax(source,ts) AS close_source"}
        """, "GROUP BY t HAVING minutes*60={period:UInt32} ORDER BY t",
        "AND is_closed=1 AND modulo(toUnixTimestamp(ts),60)=0 AND toUnixTimestamp(ts)+60<={end:Int64}")
        for row in rows:
            row["source"] = row.pop("close_source", product["venue"])
            if not prefix:
                row["quote_unit"] = "USDT" if row["source"] == "binance" else "USD"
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
        tail = "ORDER BY ts DESC LIMIT 1"
        if history and name == "derivatives":
            tail = f"ORDER BY ts DESC LIMIT 1 BY intDiv(toUnixTimestamp({observed}),{{period:UInt32}})"
        data[name] = query(table, f"""
            toUnixTimestamp({observed}) AS t, intDiv(toUnixTimestamp64Milli({received})+999,1000) AS available_at, {fields},
            {"{venue:String} AS source" if prefix else "source"}
        """, tail, f"AND {observed}<=fromUnixTimestamp({{end:Int64}})")
        data[name].reverse()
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
        SELECT DISTINCT ON (factor_name) id, factor_name, factor_category, value, timestamp, exchange AS source,
               GREATEST(:closed, CEIL(EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC'))::bigint) AS available_at
        FROM factor_values
        WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period
          AND factor_name=ANY(:names) AND timestamp=:opened AND value IS NOT NULL
          AND created_at <= to_timestamp(:cutoff) AT TIME ZONE 'UTC'
        ORDER BY factor_name, created_at DESC, id DESC
    """), dict(symbol=product["series"], period=period, names=names,
               opened=closed-seconds, closed=closed, cutoff=as_of)).mappings()
    return [dict(r, period=period, symbol=product["series"],
                 unit=FACTOR_BY_NAME.get(r["factor_name"], {}).get("unit", ""),
                 close_at=closed, availability_basis="OBSERVED_DATABASE_WRITE")
            for r in rows if isfinite(r["value"])]


def references(conn, product, groups, as_of, seconds, start, *, historical=False):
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
        evidence["factors"] = current_factors(conn, product, seconds, as_of)
    if "strategies" in groups:
        # Research methods are tools. They are not evidence of a live strategy.
        evidence["strategies"] = []
    if "signals" in groups and not historical:
        args.update(venue=signal_exchange(product["venue"], product["market"]), at=as_of,
                    symbol=product["series"] if product["market"] == "CRYPTO" else product["symbol"].upper())
        evidence["signals"] = rows("""
            SELECT l.id,l.signal_id,l.pool_id,l.trigger_value::jsonb AS trigger_value,extract(epoch FROM l.triggered_at)::bigint AS t,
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
        rows = pool_rows(conn, start, utc, request.cursor)
        if not rows:
            return dict(cursor=request.cursor, events=[], as_of=through)
        group = _group(conn, owner, request.pool)
        fixed, assets = set(request.products), set(request.trade_list)
        allowed = {key: p for key, p in products(conn).items() if p["market"] in group["markets"]
                   and (not fixed or key in fixed)
                   and (not assets or p.get("base") and p["market"] + "/" + p["base"].upper() in assets)}
        events = pool_events(research_directory(allowed, group.get("venue")), rows, through)
        return dict(cursor=rows[-1]["id"], events=events, as_of=through)


def discover(owner, request):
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
                    portfolio = capital(conn, owner, group)
            except SQLAlchemyError:
                portfolio = dict(status="UNAVAILABLE", blockers=["CAPITAL_READ_FAILED"])
        cutoff = request.as_of or int(time())
        return clean(scan(conn, catalog_items, group, request.context, request.after, cutoff,
                          public=public, portfolio=portfolio, query=request.query, offset=request.offset, limit=request.limit,
                          historical=historical))


def _instrument(conn, product, settings, at, *, historical=False, prior=None, quote=None):
    groups = set(settings.include)
    width = settings.interval
    end = at // width * width
    start = end - settings.lookback * width
    data, issues = {}, {}
    # Preserve unaffected sources if one repository is down.
    for name in groups & {"news", "signals", "factors", "strategies"}:
        try:
            with conn.begin_nested():
                data.update(references(conn, product, {name}, at, width, start, historical=historical))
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
            data.update(market_data(product, width, settings.lookback, at, {name}, history=historical))
        except (ClickHouseError, OSError, TimeoutError):
            issues[name] = "MARKET_UNAVAILABLE"
    bars = data.get("bars", [])
    if "bars" in groups and "factors" in groups and (not bars or bars[-1]["close_at"] != end):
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
                requested=settings.lookback, closed=len(bars), gaps=gaps,
                error=issues.get("bars"), as_of=at,
                window=dict(start=start, end_exclusive=end, interval_seconds=width,
                            first_open=bars[0]["t"] if bars else None, last_close=bars[-1]["close_at"] if bars else None,
                            missing_bars=settings.lookback-len(bars) if "bars" in groups else None),
                factor_policy="LATEST_COMPLETED_BAR_OBSERVED_BY_CUTOFF" if "factors" in groups else None,
                fx=dict(quote_to_usd=fx, observed_at=fx_at, source="quant_equity_quote_fx"),
                units=dict(time="UTC seconds", price="bar.quote_unit" if product["market"]=="CRYPTO" else product["currency"],
                           volume="base", q="source quote" if product["market"]=="CRYPTO" else product["currency"],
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


def snapshot(owner, settings, *, market_only=False):
    with read_engine().connect() as conn:
        group = _group(conn, owner, settings.pool)
        catalog_items = products(conn)
        eligible = eligible_products(catalog_items, group, settings)
        if market_only:
            eligible = {k: p for k, p in catalog_items.items() if p["market"] in group["markets"]}
        keys = list(dict.fromkeys(settings.products))
        portfolio = None if market_only else capital(conn, owner, group)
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
            discovery = scan(conn, catalog_items, group, settings, start, at, portfolio=portfolio, public=public)
            if not keys:
                keys = list(discovery["reasons"])
        items = [_instrument(conn, catalog_items[key], settings, at, quote=public[0].get(key)) for key in keys]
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
                    collection=collection)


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
                                         quote=quote))
    scoped = settings.model_dump()
    if settings.target_products is None:
        scoped.pop("target_products")
    scoped["products"] = [row["product"]["id"] for row in items]
    later = _later_evidence(items, scoped, original, request.purpose) if "bars" in include else None
    return _receipt(origin=original["id"], as_of=cutoff, purpose=request.purpose,
                    scope=scoped, instruments=items, portfolio=None, unavailable=missing,
                    public_gaps=public_gaps, later_evidence=later, evidence_only=True)


def changed(owner, settings, after, threshold=None):
    """First matching closed observation, without fetching balances or invoking an agent."""
    now = int(time())
    width = settings.interval
    count = min(settings.lookback, now // width - after // width)
    if count <= 0 or "bars" not in settings.include:
        return {"changed": False}
    rules = [threshold.rule, *getattr(threshold, "additional", [])] if threshold else [None]
    groups = {"bars"}
    if any(rule and rule.metric in DERIVATIVE_METRICS for rule in rules):
        if "derivatives" not in settings.include:
            return {"changed": False, "gaps": ["DERIVATIVES_NOT_INCLUDED"]}
        groups.add("derivatives")
    with read_engine().connect() as conn:
        group = _group(conn, owner, settings.pool)
        eligible = eligible_products(products(conn), group, settings)
    if threshold:
        if threshold.product not in eligible or settings.products and threshold.product not in settings.products:
            return {"changed": False, "gaps": ["PRODUCT_OUTSIDE_MANDATE"]}
        keys = [threshold.product]
    else:
        # The open-ended case uses the aggregate discover tool, not one query per catalog product.
        keys = [key for key in settings.products if key in eligible]
    length = max(map(rule_bars, rules))
    start = max(after, (now // width - count) * width)
    first, latest, gaps = None, None, []
    for key in keys:
        try:
            data = market_data(eligible[key], width, count + length - 1, now, groups, history=True)
        except (ClickHouseError, OSError, TimeoutError):
            gaps.append(key + ":MARKET_UNAVAILABLE")
            continue
        bars = with_metrics(data, width)
        if len(bars) < count + length - 1:
            gaps.append(key + ":INCOMPLETE_WINDOW")
        for i in range(length - 1, len(bars)):
            if bars[i]["close_at"] <= start:
                continue
            hit = observe_conditions(bars[i + 1 - length:i + 1], rules, width, now)
            if not hit:
                continue
            current = dict(product=key, **hit)
            if latest is None or hit["close_at"] > latest["close_at"]:
                latest = current
            if not hit["matched"]:
                continue
            if first is None or (hit["close_at"], hit["available_at"]) < (first["close_at"], first["available_at"]):
                first = current
    return dict(changed=bool(first), gaps=gaps, **({"hit": first} if first else {}),
                **({"latest": latest} if latest else {}))
