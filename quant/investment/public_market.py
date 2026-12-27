"""Binance USD-M public snapshots. No credentials, orders or historical backfills."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from math import isfinite
from threading import Lock
from time import time

from requests.exceptions import RequestException

from services.canonical_market.public_exchange import BinancePublic


FEEDS = {"ticker": ("bars", "/fapi/v1/ticker/24hr"), "premium": ("derivatives", "/fapi/v1/premiumIndex")}
TTL = 60
# Retain a few prior batches for paging and same-cutoff evidence. A miss is never fetched retroactively.
_history = {name: deque(maxlen=32) for name in FEEDS}
_lock = Lock()


@lru_cache(maxsize=1)
def _exchange_filters(hour):
    from services.trading_engines.binance_trading_client import BinanceTradingClient
    client = BinancePublic()
    try:
        rows = client._get("/fapi/v1/exchangeInfo")["symbols"]
    finally:
        client.session.close()
    observed, terms = int(time()), {}
    for row in rows:
        if not isinstance(row, dict) or row.get("quoteAsset") != "USDT" or row.get("status") != "TRADING":
            continue
        try:
            filters = BinanceTradingClient.precision_from_symbol(row)
            terms[row["symbol"]] = dict({k: str(v) for k, v in filters.items()}, filters_at=observed)
        except (KeyError, ValueError, TypeError, ArithmeticError):
            continue
    return terms


def contract_filters():
    try:
        return _exchange_filters(int(time()) // 3600)
    except (RequestException, OSError, KeyError, ValueError, TypeError):
        return {}


def _observation(name, row, received):
    ticker = name == "ticker"
    stamp = int(row["closeTime" if ticker else "time"])
    if not 0 <= received - stamp // 1000 <= 300:
        return None
    if ticker:
        values = dict(last_price=float(row["lastPrice"]), change_pct_24h=float(row["priceChangePercent"]),
                      quote_volume_24h=float(row["quoteVolume"]), open_at=int(row["openTime"]) // 1000)
        if values["last_price"] <= 0 or values["quote_volume_24h"] < 0:
            return None
    else:
        values = dict(mark_price=float(row["markPrice"]), index_price=float(row["indexPrice"]),
                      funding_rate=float(row["lastFundingRate"]), next_funding_at=int(row["nextFundingTime"]) // 1000)
        if min(values["mark_price"], values["index_price"]) <= 0:
            return None
    if all(isfinite(value) for value in values.values()):
        return dict(t=stamp // 1000, event_ms=stamp, available_at=received, source=FEEDS[name][1], **values)


def _fetch(name):
    client = BinancePublic()
    try:
        rows = client._get(FEEDS[name][1])  # Omitting symbol returns the whole USD-M market.
        if not isinstance(rows, list):
            raise ValueError("PUBLIC_FEED_UNAVAILABLE")
    except (RequestException, OSError, ValueError):
        return int(time()), {}
    finally:
        client.session.close()
    received = int(time())
    results = {}
    for row in rows:
        try:
            observation = _observation(name, row, received)
            if observation:
                results[row["symbol"]] = observation
        except (KeyError, ValueError, TypeError, OverflowError):
            continue
    return received, results


def _batches(names, cutoff):
    with _lock:
        if cutoff is None:
            due = [name for name in names if not _history[name] or time() - _history[name][-1][0] >= TTL]
            if due:
                with ThreadPoolExecutor(max_workers=len(due)) as pool:
                    for name, batch in zip(due, pool.map(_fetch, due)):
                        _history[name].append(batch)
            cutoff = int(time())
        return {name: next((batch for batch in reversed(_history[name]) if 0 <= cutoff - batch[0] < TTL),
                           (None, {})) for name in names}


def _quote(product, rows):
    if not rows:
        return None
    return dict(product=product["id"], symbol=product["symbol"], venue="binance", market=product["market"],
                kind="PERPETUAL", currency="USDT", source="BINANCE_USD_M",
                units=dict(time="UTC seconds", event_ms="UTC milliseconds", price="USDT",
                           quote_volume_24h="USDT", change_pct_24h="percent", funding_rate="ratio, indicative"),
                **rows)


def frozen_quote(product, quote, include, cutoff):
    # A frozen page survives cache eviction. Never expose fields outside the supplement's requested sources.
    return _quote(product, {name: quote[name] for name, (source, _) in FEEDS.items()
                            if source in include and quote.get(name) and quote[name]["available_at"] <= cutoff})


def public_market(products, include, cutoff=None):
    names = [name for name, (source, _) in FEEDS.items() if source in include]
    eligible = {key: item for key, item in products.items() if item["venue"] == "binance"
                and item["kind"] == "PERPETUAL" and item["currency"] == "USDT"}
    batches = _batches(names, cutoff) if names and eligible else {}
    gaps, quotes = [], {}
    for key, product in eligible.items():
        quote = _quote(product, {name: rows[product["symbol"]] for name, (_, rows) in batches.items()
                                 if product["symbol"] in rows})
        if quote:
            quotes[key] = quote
    for name, (received, rows) in batches.items():
        label = "24 小时报价" if name == "ticker" else "标记价与资金费率"
        if not received:
            gaps.append(f"未留存该截止时间的 Binance {label}，不以新数据回填")
        elif not rows:
            gaps.append(f"Binance {label}暂不可用或已过期")
    coverage = dict(source="BINANCE_USD_M", eligible=len(eligible), observed=len(quotes),
                    tickers=sum("ticker" in q for q in quotes.values()),
                    premiums=sum("premium" in q for q in quotes.values()),
                    available_at=max((at for at, _ in batches.values() if at), default=None),
                    requested=names, cache_seconds=TTL)
    return quotes, coverage, gaps
