"""Collect normalized public news into OpenMausBot Quant stores."""
import json
import logging
import os
import time
from collections import OrderedDict
from datetime import datetime, timezone
from functools import cache
from hashlib import sha256
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy import create_engine, text

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine, source_pool_options
from services.evidence_hash import digest
from services.news.registry import get_adapter
from services.news.rss_adapter import DEFAULT_FEEDS


logger = logging.getLogger(__name__)

KEYWORDS = {
    'BTC': ('bitcoin', 'btc', 'satoshi', 'halving', 'lightning network'),
    'ETH': ('ethereum', 'eth', 'vitalik', 'erc-20', 'erc20', 'layer 2'),
    'SOL': ('solana', 'sol'), 'BNB': ('binance coin', 'bnb'), 'XRP': ('ripple', 'xrp'),
    'DOGE': ('dogecoin', 'doge'), 'ADA': ('cardano', 'ada'), 'AVAX': ('avalanche', 'avax'),
    'DOT': ('polkadot', 'dot'), 'LINK': ('chainlink', 'link'), 'MATIC': ('polygon', 'matic'),
    'ARB': ('arbitrum', 'arb'), 'OP': ('optimism',),
    '_MACRO': ('fomc', 'federal reserve', 'fed rate', 'interest rate', 'cpi', 'consumer price', 'inflation',
               'nonfarm', 'nfp', 'employment', 'unemployment', 'jobless', 'gdp', 'gross domestic', 'recession',
               'pce', 'personal consumption', 'retail sales', 'treasury', 'bond yield', 'tariff', 'trade war',
               'sanctions', 'geopolitical', 'oil price', 'crude oil', 'dollar index', 'dxy', 's&p 500', 'nasdaq', 'dow jones'),
}
CONFIG_KEYS = ['news_sources', 'news_symbol_keywords', 'news_collector_enabled',
               'hyperliquid_selected_symbols', 'binance_selected_symbols']
NEWS_FIELDS = '''id, source_domain, source_url, title, summary, published_at, symbols, sentiment,
                 sentiment_source, ai_summary, fetched_at'''


@cache
def _engine(url):
    return create_engine(url, pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


def write_engine():
    url = os.environ.get('QUANT_NEWS_WRITE_DATABASE_URL')
    if not url:
        raise HTTPException(503, 'News writer is not configured')
    return _engine(url)


def article_symbols(raw):
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    return [symbol for symbol in raw if isinstance(symbol, str)] if isinstance(raw, list) else []


def _configuration():
    with read_engine().connect() as connection:
        rows = connection.execute(text('SELECT key,value FROM system_configs WHERE key = ANY(:keys)'),
                                  {'keys': CONFIG_KEYS}).all()
    values = {key: json.loads(value) for key, value in rows if value}
    feeds = values.get('news_sources', [{'adapter': 'rss_generic', 'url': url} for url in DEFAULT_FEEDS])
    watchlist = set()
    for key in ('hyperliquid_selected_symbols', 'binance_selected_symbols'):
        for item in values.get(key, []):
            symbol = item.get('symbol') if isinstance(item, dict) else item
            if isinstance(symbol, str) and symbol:
                watchlist.add(symbol.upper())
    return values.get('news_collector_enabled', True) is True, feeds, values.get('news_symbol_keywords', KEYWORDS), sorted(watchlist)


# 仅缓存单个新闻进程已成功同步的版本。重启后用订阅源当前批次重新核对。
_mirrored = OrderedDict()


def _mirror_fields(record):
    # ClickHouse stores UTC milliseconds. Compare the persisted precision after a restart or an uncertain insert.
    return [int(record[2].timestamp() * 1000), *record[3:-1]]


def _mirror_record(row, version):
    published = row['published_at'] or row['fetched_at']
    if published is None:
        return None
    published = published.replace(tzinfo=published.tzinfo or timezone.utc)
    key = sha256(row['source_url'].encode()).hexdigest()
    symbols = article_symbols(row['symbols'])
    sentiment = {'bullish': 1., 'bearish': -1., 'neutral': 0.}.get(row['sentiment'])
    fields = (row['source_domain'], row['source_url'], key, row['title'], row['summary'] or '',
              symbols, [], sentiment, 'unknown', row['ai_summary'] or '', row['sentiment_source'] or '')
    return key, published, published, *fields, version


def mirror_news(rows):
    records, pending = {}, {}
    for row in rows:
        record = _mirror_record(row, time.time_ns())
        if not record:
            continue
        key = record[0]
        version = digest(_mirror_fields(record))
        if pending.get(key, _mirrored.get(key)) == version:
            if key in _mirrored:
                _mirrored.move_to_end(key)
            continue
        records[key] = record
        pending[key] = version
    if not records:
        return
    client = get_clickhouse_client()
    cold = list(records)  # A classification worker may have published this version since our last observation.
    if cold:
        existing = client.query("""
            SELECT url_hash, argMax(tuple(toUnixTimestamp64Milli(published_at), source, url, url_hash,
                title, content, symbols, categories, sentiment_score, impact_level, ai_summary, sentiment_source), version)
            FROM market_news WHERE url_hash IN {keys:Array(String)} GROUP BY url_hash
        """, parameters={'keys': cold})
        for key, fields in existing.result_rows:
            if digest(list(fields)) == pending[key]:
                records.pop(key)
    if records:
        # Do not keep a stale cache entry if the server accepted the batch but the reply was lost.
        for key in records:
            _mirrored.pop(key, None)
        client.insert('market_news', list(records.values()), column_names=[
            'news_id', 'event_time', 'published_at', 'source', 'url', 'url_hash', 'title', 'content', 'symbols',
            'categories', 'sentiment_score', 'impact_level', 'ai_summary', 'sentiment_source', 'version',
        ])
    for key, version in pending.items():
        _mirrored[key] = version
        _mirrored.move_to_end(key)
    while len(_mirrored) > 2048:
        _mirrored.popitem(last=False)


def _known_articles(connection, keys):
    rows = connection.execute(text(f"""
        SELECT {NEWS_FIELDS} FROM news_articles
        WHERE source_domain = ANY(:domains) AND source_url = ANY(:urls)
    """), {'domains': list({key[0] for key in keys}), 'urls': [key[1] for key in keys]}).mappings()
    return {(r['source_domain'], r['source_url']): r for r in rows}


def _store(items, keywords, *, refresh_calendar=False, coverage=None):
    articles = {}
    for item in items:
        url = urlsplit(item.source_url)
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            continue
        domain = (item.source_domain or url.hostname).lower()[:255]
        articles.setdefault((domain, item.source_url), item)
    if not articles:
        return 0
    inserted = 0
    with write_engine().begin() as connection:
        # 复用原有唯一键。每源一次取回当前事实，包括已分类或上次同步失败的旧稿。
        rows = _known_articles(connection, articles)
        for key, item in articles.items():
            if key in rows and not refresh_calendar:
                continue
            domain, _ = key
            item_text = f'{item.title} {item.summary}'.casefold()
            symbols = item.symbols or [
                symbol for symbol, words in keywords.items()
                if any(word.casefold() in item_text for word in words)
            ]
            published = item.published_at or datetime.now(timezone.utc)
            published = published.replace(tzinfo=published.tzinfo or timezone.utc).astimezone(timezone.utc)
            on_conflict = '''DO UPDATE SET summary = EXCLUDED.summary, raw_data = EXCLUDED.raw_data, fetched_at = now()
                WHERE news_articles.raw_data IS DISTINCT FROM EXCLUDED.raw_data''' if refresh_calendar else 'DO NOTHING'
            result = connection.execute(text(f'''
                INSERT INTO news_articles
                    (source_domain, source_url, title, summary, published_at, symbols, sentiment,
                     sentiment_source, image_url, raw_data, classified)
                VALUES (:domain, :url, :title, :summary, :published, :symbols, :sentiment,
                        :sentiment_source, :image_url, :raw_data, :classified)
                ON CONFLICT (source_domain, source_url) {on_conflict} RETURNING {NEWS_FIELDS}
            '''), {'domain': domain, 'url': item.source_url, 'title': item.title[:500],
                   'summary': (item.summary or '')[:2000], 'published': published.replace(tzinfo=None),
                   'symbols': json.dumps(symbols) if symbols else None, 'sentiment': item.sentiment,
                   'sentiment_source': item.sentiment_source or ('keyword' if symbols else None),
                   'image_url': item.image_url, 'raw_data': item.raw_data,
                   'classified': bool(symbols and item.sentiment)}).mappings().one_or_none()
            if result is not None:
                rows[key] = result
                inserted += 1
        # 有并发插入时 ON CONFLICT 不返回原件。只对缺失键二次核对，旧稿不增加查询。
        missing = articles.keys() - rows.keys()
        if missing:
            rows.update(_known_articles(connection, missing))
    if coverage is not None:
        covered = articles.keys() & rows.keys()
        coverage.update(eligible=len(articles), stored=len(covered),
                        evidence={digest(key): [rows[key]['id'], sha256(key[1].encode()).hexdigest(),
                                                int(rows[key]['fetched_at'].replace(tzinfo=timezone.utc).timestamp())]
                                  for key in covered},
                        missing=sorted(digest(key) for key in articles.keys() - covered),
                        confirmed={digest(key) for key in covered})
    mirror_news(rows[key] for key in sorted(articles) if key in rows)
    return inserted


def source_id(feed):
    adapter = feed.get("adapter", "rss_generic")
    name = urlsplit(feed.get("url", "")).hostname or adapter
    return name, sha256((adapter + ":" + feed.get("url", "")).encode()).hexdigest()[:16]


def collection_health(owner):
    """The process heartbeat, last successful fetch, and last insert are independent observations."""
    from services.canonical_market.realtime_cache import read_cache
    now = int(time.time())
    worker = read_cache("quant:worker:news")
    enabled, feeds, _, _ = _configuration()
    mode = worker.get("collector", "unknown")
    with read_engine().connect() as conn:
        latest = dict(conn.execute(text("""
            SELECT source_domain, floor(extract(epoch FROM max(created_at)))::bigint
            FROM news_articles GROUP BY source_domain
        """)).all())
        report = conn.execute(text("""
            SELECT max(available_at) FROM macro_digest_versions WHERE owner_id=:owner AND available_at<=:now
        """), dict(owner=owner, now=now)).scalar()
        last = conn.execute(text("""
            SELECT state, error_code, created_at FROM ecosystem_agent_jobs
            WHERE owner_id=:owner AND agent_key='news' AND idempotency_key LIKE 'openmausbot:news:%'
              AND idempotency_key NOT LIKE 'openmausbot:news:classify:%'
            ORDER BY created_at DESC LIMIT 1
        """), dict(owner=owner)).mappings().first()
        schedule = conn.execute(text("""
            SELECT enabled, next_run_at FROM macro_agent_schedules WHERE owner_id=:owner
        """), dict(owner=owner)).mappings().first()
    sources = []
    for feed in feeds:
        if not feed.get("enabled", True):
            continue
        name, key = source_id(feed)
        status = worker.get("sources", {}).get(key, {}) if mode == "openmausbot" else {}
        # Keep the receipt map inside the worker and the scoped verifier.
        public = {k: v for k, v in status.items() if k != "coverage"}
        if status.get("coverage"):
            public["coverage"] = {k: v for k, v in status["coverage"].items() if k != "evidence"}
        sources.append(dict(source=name, last_article=latest.get(name), **public))
    last_insert = max((v for v in latest.values() if v), default=None)
    state = ("disabled" if not enabled else "unknown" if not mode or mode == "unknown" else
             "stale" if not last_insert or now-last_insert>86400 else
             "degraded" if any(s.get("failures") for s in sources) else
             "external" if mode == "external" else
             "checking" if not sources or not all(s.get("checked") for s in sources) else "current")
    return dict(state=state, collector=mode, worker_at=worker.get("timestamp"), last_insert=last_insert,
                sources=sources, last_report=report, job=dict(last) if last else None,
                schedule=dict(schedule) if schedule else None, as_of=now)


def _revision_coverage(evidence, originals, mirror, citations):
    """Keep changed rows pending until the feed observes that revision."""
    missing, absent, superseded, downstream, source_only = [], [], [], [], []
    confirmed, repeated, versions, links = {}, {}, {}, {}
    for key, (article, url, fetched) in sorted(evidence.items()):
        row = originals.get(article)
        if not row or not row["fetched_at"] or digest((row["source_domain"], row["source_url"])) != key:
            missing.append(key)
            continue
        if int(row["fetched_at"].replace(tzinfo=timezone.utc).timestamp()) != fetched:
            superseded.append(key)
            continue
        record = _mirror_record(row, 0)
        latest, duplicates = mirror.get(url, (None, 0))
        if not record or record[0] != url or latest != digest(_mirror_fields(record)):
            absent.append(key)
            continue
        confirmed[key] = str(article)
        versions[key] = latest
        if duplicates:
            repeated[key] = duplicates
        # Compare exactly the fields frozen in the macro input. A later AI
        # classification need not change the underlying source article.
        published = row["published_at"]
        fields = dict(id=str(article), source=row["source_domain"], url=row["source_url"],
                      title=row["title"], summary=(row["summary"] or "")[:450], available_at=fetched,
                      published_at=int(published.replace(tzinfo=timezone.utc).timestamp()) if published else None)
        cited = [(ref, at, fact) for ref, at, fact in citations.get(str(article), [])
                 if all(k in fact and fact[k] == value for k, value in fields.items()) and at >= fetched]
        classification = dict(symbols=article_symbols(row["symbols"]), sentiment=row["sentiment"],
                              classified=row["classified"])
        exact = next(((ref, at) for ref, at, fact in cited
                      if all(k in fact and fact[k] == v for k, v in classification.items())), None)
        if exact:
            downstream.append(key)
            links[key] = list(exact)
        elif cited:
            source_only.append(key)
    return dict(missing=missing, absent=absent, superseded=superseded, confirmed=confirmed, versions=versions,
                repeated=repeated, downstream=downstream, source_only=source_only, citations=links)


def publication_coverage(owner):
    """Correlate a real feed batch with its post-commit index, mirror and downstream receipts.
    Keep URLs, article content, and account identifiers out of the host issue ledger.
    """
    from services.canonical_market.realtime_cache import read_cache
    worker = read_cache("quant:worker:news")
    now = int(time.time())
    if worker.get("collector") != "openmausbot" or not 0 <= now - int(worker.get("timestamp", 0)) <= 300:
        return []
    enabled, feeds, _, _ = _configuration()
    if not enabled:
        return []
    active = {source_id(f)[1] for f in feeds if f.get("enabled", True)}
    statuses = {k: s for k, s in worker.get("sources", {}).items() if k in active and s.get("coverage")
                and s.get("error") in (None, "coverage", "mirror") and s.get("checked")}
    evidence_rows = [v for s in statuses.values() for v in s["coverage"].get("evidence", {}).values()
                     if isinstance(v, list) and len(v) == 3 and type(v[0]) is int and isinstance(v[1], str)]
    targets = {v[1] for v in evidence_rows}
    mirror, citations, originals = {}, {}, {}
    if targets:
        # Multiple revisions are legitimate. Detect physically repeated identical versions
        # without merging the table or equating a sentiment update with a duplicate.
        rows = get_clickhouse_client().query("""
            SELECT url_hash, argMax(tuple(toUnixTimestamp64Milli(published_at), source, url, url_hash,
                title, content, symbols, categories, sentiment_score, impact_level, ai_summary, sentiment_source), version),
                count() - uniqExact(tuple(published_at,source,url,title,content,symbols,
                   categories,sentiment_score,impact_level,ai_summary,sentiment_source)) AS repeated
            FROM market_news WHERE url_hash IN {keys:Array(String)} GROUP BY url_hash
        """, parameters={"keys": list(targets)}).result_rows
        mirror = {key: (digest(list(fields)), int(n)) for key, fields, n in rows}
        with read_engine().connect() as conn:
            originals = {r["id"]: r for r in conn.execute(text(f"""
                SELECT {NEWS_FIELDS}, classified FROM news_articles WHERE id=ANY(:ids)
            """), {"ids": list({v[0] for v in evidence_rows})}).mappings()}
            reports = conn.execute(text("""
                SELECT id, summary, facts, available_at FROM macro_digest_versions d
                WHERE owner_id=:owner AND available_at<=:now AND NOT EXISTS (
                    SELECT 1 FROM macro_digest_versions n WHERE n.owner_id=d.owner_id AND n.available_at<=:now
                      AND n.summary->'revision'->>'original'=d.id)
                ORDER BY available_at DESC, id DESC LIMIT 8
            """), dict(owner=owner, now=now)).mappings()
            for report in reports:
                summary = report["summary"]
                cited = set(map(str, summary.get("source_ids") or []))
                for event in summary.get("events") or []:
                    cited.update(map(str, event.get("source_ids") or []))
                for fact in report["facts"]:
                    article = str(fact.get("id"))
                    if article in cited and type(fact.get("available_at")) is int and 0 < fact["available_at"] <= report["available_at"]:
                        citations.setdefault(article, []).append((str(report["id"]), report["available_at"], fact))
    result = []
    for feed, status in statuses.items():
        coverage = status["coverage"]
        evidence = coverage.get("evidence", {})
        if len(evidence) != coverage["stored"] or any(not isinstance(v, list) or len(v) != 3 or
                type(v[0]) is not int or not isinstance(v[1], str) or type(v[2]) is not int for v in evidence.values()):
            continue
        checked = _revision_coverage(evidence, originals, mirror, citations)
        checked["missing"] = sorted(set(coverage["missing"]).union(checked["missing"]))
        result.append(dict(feed=feed, checked=status["checked"], eligible=coverage["eligible"],
                           **checked,
                           fetched={key: v[2] for key, v in evidence.items()},
                           last_change=status.get("last_change")))
    return result


def collect_pass(last_fetch, statuses=None, counts=None):
    enabled, feeds, keywords, watchlist = _configuration()
    if not enabled:
        return True
    if statuses is None:
        statuses = {}
    active = set()
    for feed in feeds:
        if not feed.get('enabled', True):
            continue
        name = feed.get('adapter', 'rss_generic')
        url = feed.get("url", "")
        _, key = source_id(feed)
        active.add(key)
        status = statuses.setdefault(key, {})
        now = time.monotonic()
        if key in last_fetch and now - last_fetch[key] < max(30, int(feed.get("interval_seconds", 300))):
            continue
        last_fetch[key] = now
        stage = "request"
        previous = status.pop("coverage", {})
        try:
            adapter = get_adapter(name)
            if adapter is None:
                raise ValueError("unknown_adapter")
            items = adapter.fetch(watchlist, {**feed.get("config", {}), "url": url, "_report_errors": True})
            stage = "storage"
            coverage = {"eligible": 0, "stored": 0, "missing": []}
            inserted = _store(items, keywords, refresh_calendar=name == "finnhub_calendar", coverage=coverage)
            checked = int(time.time())
            confirmed = coverage.pop("confirmed", set())
            status.update(checked=checked, received=len(items), inserted=inserted, coverage=coverage)
            if inserted:
                status["last_change"] = checked
            if coverage["missing"]:
                coverage.update(streak=previous.get("streak", 0) + 1, since=previous.get("since", checked))
                status.update(error="coverage", failures=status.get("failures", 0) + 1)
                continue
            coverage["streak"] = 0
            if previous.get("missing") and set(previous["missing"]) <= confirmed:
                coverage.update(recovered=checked, prior=previous["since"])
            elif previous.get("recovered"):
                coverage.update(recovered=previous["recovered"], prior=previous["prior"])
            status.update(success=checked, failures=0, error=None)
        except Exception as error:
            issue = getattr(error, "stage", stage)
            # A transport error neither proves nor clears a previous ingestion gap.
            if stage == "storage" and "evidence" in coverage:
                # PG has committed. Check the mirror independently even after an ambiguous write.
                coverage.pop("confirmed", None)
                if coverage["missing"]:
                    coverage.update(since=previous.get("since", int(time.time())))
                status.update(received=len(items), inserted=None, coverage=coverage)
                issue = "mirror"
            elif previous:
                status["coverage"] = previous
            status.update(checked=int(time.time()), error=issue, failures=status.get("failures", 0)+1)
            logger.error("News collection failed (%s, %s): %s", name, issue, type(error).__name__)
    # A disabled feed retains its reconciliation evidence, but is no longer a live outage.
    failed = sum(bool(statuses[key].get("failures")) for key in active)
    if counts is not None:
        counts.update(sources=len(active), failed_sources=failed)
    return not failed
