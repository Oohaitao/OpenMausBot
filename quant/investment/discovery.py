"""Read-only leads and stable exposure changes, independent of model calls."""
import json
import re
from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal
from math import isfinite
from statistics import median

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.clickhouse_connection import get_clickhouse_client
from services.evidence_hash import digest
from services.signal_workbench import signal_exchange


def eligible_products(catalog, group, settings):
    allowed = None if settings.target_products is None else set(settings.target_products)
    return {key: p for key, p in catalog.items()
            if p["market"] in group["markets"] and (allowed is None or key in allowed)}


def research_directory(eligible, venue):
    """One discovery entry per crypto asset, retaining concrete IDs for orders and evidence."""
    chosen = {}
    for key, product in eligible.items():
        identity = ("CRYPTO", product["series"], product.get("kind"), product.get("multiplier", 1)) \
            if product["market"] == "CRYPTO" else ("US_EQUITY", key)
        rank = (product["venue"] != venue, product["venue"] != "binance", key)
        if identity not in chosen or rank < chosen[identity]:
            chosen[identity] = rank
    return {key: eligible[key] for _, _, key in chosen.values()}


def _market(eligible, market, width, after, through, observed, sampled):
    # Use the last revision available at the cutoff for each equity minute.
    # Crypto FINAL can discard older revisions. Missing minutes stay missing.
    equity = market == "US_EQUITY"
    table = "equity_market.market_klines_1m" if equity else "market_klines_1m"
    fields = "instrument_id" if equity else "symbol"
    received = "received_at" if equity else "ingested_at"
    lookup = {p["series"]: key for key, p in eligible.items() if p["market"] == market}
    if not lookup:
        return []
    end = through // width * width
    beginning = after // width * width
    # Always measure the latest closed interval for coverage, even between two closes.
    start = min(beginning, end - width)
    rows = get_clickhouse_client().query(f"""
        SELECT {fields}{"" if equity else ", argMax(source,ts)"}, intDiv(toUnixTimestamp(ts),{{width:UInt32}})*{{width:UInt32}} AS bucket,
               argMin(open,ts), argMax(close,ts), if(count(volume)=count(),sum(volume),NULL),
               max(intDiv(toUnixTimestamp64Milli({received})+999,1000))
        FROM (
          SELECT * FROM {table} FINAL
          WHERE ts>=fromUnixTimestamp({{start:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})
            AND {received}<=fromUnixTimestamp({{at:Int64}})
            {"AND observed_at<=fromUnixTimestamp({at:Int64}) ORDER BY instrument_id,ts,received_at DESC,version DESC LIMIT 1 BY instrument_id,ts" if equity else ""}
        )
        WHERE is_closed=1 AND modulo(toUnixTimestamp(ts),60)=0
        GROUP BY {fields},bucket HAVING count()*60={{width:UInt32}}
        ORDER BY bucket
    """, parameters=dict(start=start-width, end=end, at=through, width=width)).result_rows

    events, previous = [], {}
    sessions = defaultdict(list)
    for row in rows:
        key = row[0] if equity else lookup.get(row[0])
        if key not in eligible:
            continue
        opened, first, last, volume, received_at = row[-5:]
        if not first or not last or min(first, last) <= 0 or not isfinite(first + last):
            continue
        close = opened + width
        if close > start:
            sampled[key] = close
        if close == end:
            observed.add(key)
        prior = previous.get(key)
        previous[key] = (close, volume, received_at)
        if close <= after:
            continue
        product = eligible[key]
        group = (close, product["venue"], product["kind"], product["currency"]) if equity else (close, row[1], product["kind"], None)
        available = max(close, received_at)
        sessions[group].append((key, 100 * (last - first) / first, available))
        if prior and prior[0] == opened and prior[1] and prior[1] > 0 and volume is not None:
            ratio = volume / prior[1]
            if isfinite(ratio) and ratio >= 3:
                events.append(_move(product, close, max(available, prior[2]), width, "volume_ratio", ratio,
                                    "倍", "成交量达到上一完整周期的三倍或以上", group[1]))
    for (close, source, *_), values in sessions.items():
        if len(values) < 5:
            continue
        center = median(value for _, value, _ in values)
        mad = median(abs(value - center) for _, value, _ in values)
        if mad <= 0:
            continue
        # A descriptive anomaly relative to comparable products, never a portfolio action.
        available = max(t for _, _, t in values)
        for key, value, _ in values:
            if abs(value - center) > 3 * 1.4826 * mad:
                event = _move(eligible[key], close, available, width, "open_close_pct", value, "%",
                              "本期涨跌偏离同类产品的分布", source)
                event.update(median=center, mad=mad, peers=len(values))
                events.append(event)
    return events


def _move(product, close, available, width, metric, value, unit, title, source):
    key = product["id"]
    return dict(id=digest([key, width, close, metric, value]), kind="market", product=key, products=[key],
                at=close, available_at=available, source=source, title=title,
                observed=value, unit=unit, metric=metric, interval=width)


def _compare_quotes(quotes):
    """Rank a discovery page by deviation within the same market, not by investment suitability."""
    groups = defaultdict(list)
    for quote in quotes.values():
        for name, metric in (("ticker", "change_pct_24h"), ("premium", "funding_rate")):
            if name in quote:
                groups[quote["market"], name, metric].append(quote)
    for (_, name, metric), peers in groups.items():
        if len(peers) < 5:
            continue
        center = median(q[name][metric] for q in peers)
        mad = median(abs(q[name][metric] - center) for q in peers)
        if not mad:
            continue
        for quote in peers:
            deviation = abs(quote[name][metric] - center) / (1.4826 * mad)
            if deviation > quote.get("deviation", 0):
                quote.update(deviation=round(deviation, 3), comparison=dict(metric=metric, median=center,
                             mad=mad, peers=len(peers), basis="ABSOLUTE_ROBUST_Z"))


def latest_news(conn, args):
    return conn.execute(text("""
        SELECT floor(extract(epoch FROM max(published_at)))::bigint FROM news_articles
        WHERE published_at<=:utc AND fetched_at<=:utc AND (created_at IS NULL OR created_at<=:utc)
    """), args).scalar()


def _news(conn, eligible, args, historical, open_scope):
    # AI classifications may be changed later without a timestamp. Historical matches use titles only.
    symbols = defaultdict(list)
    for key, product in eligible.items():
        if product.get("base"):
            symbols[product["base"].upper()].append(key)
    rows = conn.execute(text("""
        SELECT id, source_domain, source_url, title, symbols,
            floor(extract(epoch FROM published_at))::bigint AS event_at,
            ceil(extract(epoch FROM greatest(published_at,fetched_at,created_at)))::bigint AS available_at
        FROM news_articles
        WHERE published_at IS NOT NULL AND fetched_at IS NOT NULL
          AND greatest(published_at,fetched_at,created_at)>:start
          AND greatest(published_at,fetched_at,created_at)<=:utc
        ORDER BY published_at, id
    """), args).mappings()
    clusters = {}
    for row in rows:
        title = row["title"] or ""
        tickers = set(re.findall(r"[A-Z0-9]+", title.upper())) & symbols.keys()
        if not historical and row["symbols"]:
            try:
                raw = json.loads(row["symbols"])
            except ValueError:
                raw = []
            if isinstance(raw, list):
                tickers.update(str(x).upper() for x in raw)
        keys = sorted({key for ticker in tickers for key in symbols.get(ticker, [])})
        if not keys and not open_scope:
            continue
        # Exact headline syndication shares one event; preserve original URLs and subsequent revisions.
        ref = str(row["id"])
        event = dict(kind="news", products=keys, at=row["event_at"], available_at=row["available_at"],
                     source=row["source_domain"], url=row["source_url"], ref=ref, title=title)
        key = (row["event_at"] // 86400, " ".join(title.casefold().split()) or ref)
        if key in clusters:
            prior = clusters[key]
            prior["products"] = sorted(set(prior["products"] + keys))
            prior.setdefault("related", []).append(dict(ref=ref, source=event["source"], url=event["url"],
                                                       available_at=event["available_at"]))
        else:
            event["id"] = digest(["news", key])
            clusters[key] = event
    return list(clusters.values())


def macro_rows(conn, owner, start, through):
    """Use the release time of the signed-off digest, never the much earlier article time."""
    return list(conn.execute(text("""
        SELECT id, available_at, summary, facts FROM macro_digest_versions
        WHERE owner_id=:owner AND available_at>:start AND available_at<=:through
        ORDER BY available_at, id
    """), dict(owner=owner, start=start, through=through)).mappings())


def macro_events(rows, eligible, through):
    result = {}
    for row in rows:
        summary = row["summary"]
        facts = {str(f["id"]): f for f in row["facts"]}
        change = summary.get("revision")
        if change:
            correction = [facts[k] for k in change["source_ids"] if k in facts and facts[k]["available_at"] <= row["available_at"]]
            if correction and len(correction) == len(change["source_ids"]):
                key = "correction:" + str(row["id"])
                refs = [dict(ref=str(f["id"]), source=f["source"], url=f["url"], published_at=f.get("published_at"),
                             available_at=f["available_at"]) for f in correction]
                result[key] = dict(id=key, kind="news", products=[], source="情报负责人", ref=str(row["id"]),
                                   title="宏观报告修订", summary=change["reason"], revision=change, related=refs,
                                   url=refs[0]["url"], at=row["available_at"], available_at=row["available_at"])
        for event in summary.get("events") or [summary]:
            evidence = [facts[str(key)] for key in event.get("source_ids", []) if str(key) in facts]
            if not evidence:
                continue
            tickers = {str(s).upper() for f in evidence for s in f.get("symbols", [])}
            products = sorted(k for k, p in eligible.items() if str(p.get("base") or "").upper() in tickers)
            category = event.get("category")
            # A cross-market release can affect a position without naming its ticker.
            if not products and tickers and category in ("CRYPTO", "OTHER") and event.get("severity") != "HIGH":
                continue
            published = max((f["published_at"] for f in evidence if f.get("published_at")), default=None)
            title = event.get("title") or "宏观情报更新"
            refs = [dict(ref=str(f["id"]), source=f["source"], url=f["url"], published_at=f.get("published_at"),
                         available_at=f["available_at"]) for f in evidence]
            key = digest(["macro", sorted({" ".join(f["title"].casefold().split()) for f in evidence}),
                          sorted(f["available_at"] // 86400 for f in evidence)[:1], category, event.get("severity"),
                          " ".join(event.get("summary", "").casefold().split())])
            result[key] = dict(id=key, kind="news", products=products, source="情报负责人", ref=str(row["id"]),
                               title=title, summary=event["summary"], severity=event.get("severity"),
                               invalidation=summary.get("uncertainty", []), related=refs, url=refs[0]["url"],
                               at=published or row["available_at"], available_at=row["available_at"],
                               upcoming=bool(published and published > through))
    return list(result.values())


def pool_rows(conn, start, through, cursor=0):
    # Pool events are committed together with the cooldown state. A child hit never wakes an owner.
    return conn.execute(text("""
        SELECT l.id,l.symbol,l.trigger_value,l.market_regime,
               p.exchange AS venue,p.pool_name AS title,
               floor(extract(epoch FROM l.triggered_at))::bigint AS event_at
        FROM signal_trigger_logs l JOIN signal_pools p ON p.id=l.pool_id
        WHERE l.id>:cursor AND l.triggered_at>:start AND l.triggered_at<=:utc
          AND p.source_type='market_signals' AND NOT p.is_deleted AND COALESCE(p.enabled,true)
          AND COALESCE((l.trigger_value::jsonb->>'recorded_at')::bigint,0)<=extract(epoch FROM CAST(:utc AS timestamp))
        ORDER BY l.id
    """), dict(cursor=cursor, start=start, utc=through)).mappings().all()


def pool_events(eligible, rows, through):
    lookup = defaultdict(list)
    for key, item in eligible.items():
        code = item["series"] if item["market"] == "CRYPTO" else item["symbol"].upper()
        lookup[signal_exchange(item["venue"], item["market"]), code].append(key)
    events = []
    for row in rows:
        keys = lookup.get((row["venue"], row["symbol"]))
        raw = row["trigger_value"]
        hit = json.loads(raw) if isinstance(raw, str) else raw
        if not keys or not hit or hit.get("wake") is not True or hit.get("recorded_at", through) > through:
            continue
        hit = {key: value for key, value in hit.items() if key != "evaluation"}
        regime = row.get("market_regime")
        if isinstance(regime, str):
            try:
                regime = json.loads(regime)
            except ValueError:
                regime = None
        if isinstance(regime, dict) and regime.get("status") == "available" and regime.get("cutoff") == row["event_at"]:
            hit = dict(hit, regime=regime.get("regime"), regime_period=regime.get("timeframe"))
        events.append(dict(id=digest(["signal", row["id"]]), ref=str(row["id"]), kind="signal",
                           source=hit["source"], title=hit.get("pool_name") or row["title"], products=keys,
                           at=row["event_at"], available_at=hit.get("recorded_at", through),
                           symbol=row["symbol"], trigger_value=hit))
    return events


def _signals(conn, eligible, args, through):
    return pool_events(eligible, pool_rows(conn, args["start"], args["utc"]), through)


def _exposures(catalog, group, portfolio):
    """Open positions and orders remain visible after removing an asset from the owner's list."""
    by_symbol = defaultdict(list)
    for key, product in catalog.items():
        if product["market"] in group["markets"] and product["kind"] == "PERPETUAL":
            by_symbol[product["venue"], product["symbol"]].append(key)
    reasons, gaps = {}, []
    product_ids = {"positions": set(), "orders": set()}
    for field, reason in (("positions", "已有持仓"), ("orders", "在途委托")):
        for row in portfolio.get(field) or []:
            keys = by_symbol.get((row.get("venue", group["venue"]), row.get("venue_symbol")), [])
            if len(keys) != 1:
                gaps.append("已有持仓或挂单未匹配到唯一的行情产品")
                continue
            key = keys[0]
            product_ids[field].add(key)
            if reason not in reasons.setdefault(key, []):
                reasons[key].append(reason)
    return reasons, list(dict.fromkeys(gaps)), product_ids


def exposure_products(catalog, group, portfolio):
    reasons, gaps, _ = _exposures(catalog, group, portfolio)
    return reasons, gaps


def _fingerprint(rows, fields):
    """Ignore response order, numeric formatting, marks, margin, P&L and read timestamps."""
    identities = []
    for row in rows:
        identity = {field: row.get(field) for field in fields}
        for key in ("quantity", "entry_price", "price", "trigger_price"):
            value = identity.get(key)
            if value is not None:
                number = format(Decimal(str(value)), "f")
                identity[key] = number.rstrip("0").rstrip(".") if "." in number else number
        identities.append(digest(identity))
    return digest(sorted(identities))


def _portfolio_state(portfolio, product_ids, through):
    at = portfolio.get("balance_observed_at")
    status = portfolio["status"]
    if status == "AVAILABLE" and (not at or not 0 <= through - at <= 120):
        status = "STALE"
    positions = orders = None
    if status == "AVAILABLE":
        fields = ("venue", "dex", "venue_symbol", "position_side", "quantity")
        if portfolio.get("positions") is not None:
            positions = _fingerprint(portfolio["positions"], (*fields, "entry_price"))
        # Regular orders alone cannot establish that an existing protective order disappeared.
        if portfolio.get("orders") is not None and "BINANCE_UM_ALGO_ORDERS_UNAVAILABLE" not in portfolio.get("blockers", []):
            orders = _fingerprint(portfolio["orders"], (*fields, "order_scope", "order_id", "side", "order_type",
                                  "price_kind", "price", "trigger_price", "reduce_only", "close_position"))
        if positions is None or orders is None:
            status = "INCOMPLETE"
    held, pending = product_ids["positions"], product_ids["orders"]
    return dict(status=status, available=status == "AVAILABLE", scope=portfolio.get("position_scope"),
                observed_at=at, positions=positions, orders=orders, products=sorted(held | pending),
                position_products=sorted(held), order_products=sorted(pending))


def scan(conn, catalog, group, settings, after, through, *, public, portfolio=None, query="", offset=0, limit=12,
         historical=False, owner=None):
    allowed = eligible_products(catalog, group, settings)
    eligible = research_directory(allowed, group.get("venue"))
    quotes, public_coverage, public_gaps = public
    gaps, events, reasons = list(public_gaps), [], {}
    width = settings.interval
    # Bound scans to the requested evidence window; report an uncovered recovery gap.
    start = max(after, through // width * width - settings.lookback * width)
    if start > after:
        gaps.append("更早的事件超出回看窗口")
    if not eligible:
        gaps.append("名单与资金池没有匹配产品" if settings.target_products is not None else "资金池没有可用产品")
    if settings.target_products and set(settings.target_products) - allowed.keys():
        gaps.append("部分名单产品当前不可用")
    observed, sampled = set(), {}
    observed_available = bool(eligible) and "bars" in settings.include
    by_market = {}
    for market in group["markets"]:
        if "bars" in settings.include:
            try:
                events.extend(_market(eligible, market, width, start, through, observed, sampled))
            except (ClickHouseError, OSError, TimeoutError):
                observed_available = False
                gaps.append(market + " 行情扫描不可用")
        keys = {k for k, v in eligible.items() if v["market"] == market}
        count = len(keys & observed)
        by_market[market] = dict(eligible=len(keys), observed=count, sampled=len(keys & sampled.keys()),
                                 public=len(keys & quotes.keys()))
        if "bars" in settings.include and count < len(keys):
            gaps.append(f"{market} 本期缺少完整收盘行情 {len(keys)-count} 项")

    args = dict(start=datetime.fromtimestamp(start, timezone.utc).replace(tzinfo=None),
                utc=datetime.fromtimestamp(through, timezone.utc).replace(tzinfo=None))
    news_at = None
    if "news" in settings.include:
        news_products = dict(eligible)
        if portfolio and not historical:
            held, _ = exposure_products(catalog, group, portfolio)
            news_products.update({k: catalog[k] for k in held if k in catalog})
        if owner is not None:
            try:
                with conn.begin_nested():
                    events.extend(macro_events(macro_rows(conn, owner, start, through), news_products, through))
            except SQLAlchemyError:
                gaps.append("正式宏观情报暂不可读")
        try:
            with conn.begin_nested():
                news_at = latest_news(conn, args)
                if news_at is None:
                    gaps.append("截止时点没有可核实的新闻")
                elif through - news_at > 86400:
                    gaps.append("最新新闻已超过 24 小时，近期情报存在缺口")
                events.extend(_news(conn, news_products, args, historical, settings.target_products is None))
        except SQLAlchemyError:
            gaps.append("新闻暂不可读")
    if "signals" in settings.include and eligible:
        if historical:
            gaps.append("信号缺少首次取得时间，未补入历史")
        else:
            try:
                with conn.begin_nested():
                    events.extend(_signals(conn, eligible, args, through))
            except SQLAlchemyError:
                gaps.append("信号日志暂不可读")

    def note(key, reason):
        if reason not in reasons.setdefault(key, []):
            reasons[key].append(reason)

    state = None
    if portfolio and not historical:
        exposures, missing, product_ids = _exposures(catalog, group, portfolio)
        state = _portfolio_state(portfolio, product_ids, through)
        if not state["available"]:
            gaps.append("持仓或挂单读取不完整，保留上次可核实的状态")
        reasons.update(exposures)
        gaps.extend(missing)
        for key in settings.follow:
            if key in eligible:
                note(key, "到期判断或关注条件")

    # A quiet market is still observable. Include actual closed samples even without an anomaly.
    # Public rolling tickers remain separate from bars and cannot satisfy a strategy's history requirement.
    _compare_quotes(quotes)

    def order(key):
        return (-sampled.get(key, 0), key not in quotes, -quotes.get(key, {}).get("deviation", 0), key)

    search = query.strip().casefold()
    universe = [eligible[key] for key in sorted(eligible, key=order)
                if not search or search in (key + " " + (eligible[key].get("base") or "")).casefold()]
    if search:
        matched = {p["id"] for p in universe}
        events = [e for e in events if search in e["title"].casefold() or matched.intersection(e["products"])]
    events.sort(key=lambda event: (event["source"] != "情报负责人", -event["available_at"], event["id"]))
    page = events[offset:offset + limit]
    for event in page:
        for key in event["products"]:
            note(key, "报道提及，需查证" if event["kind"] == "news" else event["title"])
    products = universe[offset:offset + limit]
    if portfolio:
        for product in products:
            key = product["id"]
            if key in sampled:
                note(key, "有本期完整收盘行情" if key in observed else "回看窗口有已收盘样本，本期缺失")
    total = max(len(universe), len(events))
    coverage = dict(after=start, through=through, ratio=len(observed) / len(eligible)
                    if eligible and "bars" in settings.include else None,
                    public=public_coverage, sampled=len(sampled), latest_news_at=news_at,
                    by_market=by_market, universe_total=len(universe), event_total=len(events))
    return dict(eligible=len(eligible), observed=len(observed), interval=width, reasons=reasons,
                observed_products=sorted(observed), observed_available=observed_available, portfolio_state=state,
                gaps=list(dict.fromkeys(gaps)), changed=bool(events), as_of=through, coverage=coverage,
                universe=products, quotes=[quotes[p["id"]] for p in products if p["id"] in quotes],
                events=page, total=total,
                next_offset=offset + limit if offset + limit < total else None)
