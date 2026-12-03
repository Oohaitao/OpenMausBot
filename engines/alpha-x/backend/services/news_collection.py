"""Collect normalized public news into the existing Alpha-X stores."""
import json
import logging
import os
import time
from datetime import datetime, timezone
from functools import cache
from hashlib import sha256
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy import create_engine, text

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine, source_pool_options
from services.news.registry import get_adapter


logger = logging.getLogger(__name__)
DEFAULT_FEEDS = (
    'https://www.coindesk.com/arc/outboundfeeds/rss/',
    'https://cointelegraph.com/rss',
    'https://decrypt.co/feed',
    'https://crypto.news/feed',
    'https://news.bitcoin.com/feed',
    'https://feeds.bbci.co.uk/news/business/rss.xml',
    'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
    'https://www.cnbc.com/id/100003114/device/rss/rss.html',
    'https://feeds.feedburner.com/TheHackersNews',
    'https://www.wired.com/feed/tag/ai/latest/rss',
)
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


def mirror_news(rows):
    records = []
    for row in rows:
        published = row['published_at'] or row['fetched_at']
        if published is None:
            continue
        published = published.replace(tzinfo=published.tzinfo or timezone.utc)
        key = sha256(row['source_url'].encode()).hexdigest()
        symbols = article_symbols(row['symbols'])
        sentiment = {'bullish': 1., 'bearish': -1., 'neutral': 0.}.get(row['sentiment'])
        records.append((key, published, published, row['source_domain'], row['source_url'], key, row['title'],
                        row['summary'] or '', symbols, [], sentiment, 'unknown',
                        row['ai_summary'] or '', row['sentiment_source'] or '', time.time_ns()))
    if records:
        get_clickhouse_client().insert('market_news', records, column_names=[
            'news_id', 'event_time', 'published_at', 'source', 'url', 'url_hash', 'title', 'content', 'symbols',
            'categories', 'sentiment_score', 'impact_level', 'ai_summary', 'sentiment_source', 'version',
        ])


def _store(items, keywords, *, refresh_calendar=False):
    keys = set()
    with write_engine().begin() as connection:
        for item in items:
            url = urlsplit(item.source_url)
            if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
                continue
            domain = (item.source_domain or url.hostname).lower()
            key = (domain, item.source_url)
            if key in keys:
                continue
            keys.add(key)
            item_text = f'{item.title} {item.summary}'.casefold()
            symbols = item.symbols or [
                symbol for symbol, words in keywords.items()
                if any(word.casefold() in item_text for word in words)
            ]
            published = item.published_at or datetime.now(timezone.utc)
            published = published.replace(tzinfo=published.tzinfo or timezone.utc).astimezone(timezone.utc)
            on_conflict = '''DO UPDATE SET summary = EXCLUDED.summary, raw_data = EXCLUDED.raw_data, fetched_at = now()
                WHERE news_articles.raw_data IS DISTINCT FROM EXCLUDED.raw_data''' if refresh_calendar else 'DO NOTHING'
            connection.execute(text(f'''
                INSERT INTO news_articles
                    (source_domain, source_url, title, summary, published_at, symbols, sentiment,
                     sentiment_source, image_url, raw_data, classified)
                VALUES (:domain, :url, :title, :summary, :published, :symbols, :sentiment,
                        :sentiment_source, :image_url, :raw_data, :classified)
                ON CONFLICT (source_domain, source_url) {on_conflict}
            '''), {'domain': domain[:255], 'url': item.source_url, 'title': item.title[:500],
                   'summary': (item.summary or '')[:2000], 'published': published.replace(tzinfo=None),
                   'symbols': json.dumps(symbols) if symbols else None, 'sentiment': item.sentiment,
                   'sentiment_source': item.sentiment_source or ('keyword' if symbols else None),
                   'image_url': item.image_url, 'raw_data': item.raw_data, 'classified': bool(symbols and item.sentiment)})
        rows = [connection.execute(text(f'''
            SELECT {NEWS_FIELDS} FROM news_articles WHERE source_domain = :domain AND source_url = :url
        '''), {'domain': domain[:255], 'url': url}).mappings().one() for domain, url in sorted(keys)]
    mirror_news(rows)


def collect_pass(last_fetch):
    enabled, feeds, keywords, watchlist = _configuration()
    if not enabled:
        return True
    success = True
    for feed in feeds:
        if not feed.get('enabled', True):
            continue
        name = feed.get('adapter', 'rss_generic')
        adapter = get_adapter(name)
        if adapter is None:
            logger.warning('Unsupported news adapter: %s', name)
            success = False
            continue
        url = feed.get('url', '')
        key = (name, url)
        now = time.monotonic()
        if key in last_fetch and now - last_fetch[key] < max(30, int(feed.get('interval_seconds', 300))):
            continue
        last_fetch[key] = now
        try:
            _store(adapter.fetch(watchlist, {**feed.get('config', {}), 'url': url}), keywords,
                   refresh_calendar=name == 'finnhub_calendar')
        except Exception as error:
            logger.error('News collection failed (%s): %s', name, type(error).__name__)
            success = False
    return success
