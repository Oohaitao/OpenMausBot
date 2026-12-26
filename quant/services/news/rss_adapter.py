"""
Generic RSS feed news source adapter.

Works with any standard RSS 2.0 / Atom feed. Used for CoinJournal,
CoinTelegraph, Decrypt, Bitcoin.com, BeInCrypto, Crypto.News, etc.
Symbol tagging is done via keyword matching (not from the feed itself).
"""
import logging
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from ipaddress import ip_address, ip_network
from socket import gaierror, getaddrinfo
from typing import List, Optional
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

import requests

from .base import NewsItem, NewsSourceAdapter

logger = logging.getLogger(__name__)

REQUEST_TIMEOUT = 15
DEFAULT_FEEDS = (
    'https://www.coindesk.com/arc/outboundfeeds/rss/',
    'https://cointelegraph.com/rss',
    'https://decrypt.co/feed',
    'https://crypto.news/feed/',
    'https://news.bitcoin.com/feed/',
    'https://feeds.bbci.co.uk/news/business/rss.xml',
    'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
    'https://www.cnbc.com/id/100003114/device/rss/rss.html',
    'https://feeds.feedburner.com/TheHackersNews',
    'https://www.wired.com/feed/tag/ai/latest/rss',
)
# Fixed first-party release endpoints for explicit evidence requests only.
# They are never added to the background collector's subscription list.
OFFICIAL_RELEASES = (
    'https://www.federalreserve.gov/feeds/press_all.xml',
    'https://www.bls.gov/feed/news_release/cpi.rss',
    'https://www.bls.gov/feed/news_release/empsit.rss',
    'https://www.ecb.europa.eu/rss/press.html',
)
# Home 网关的双栈虚拟地址只适用于内置的 HTTPS 原址。自定义源仍须解析到公网。
_GATEWAY_RANGES = (ip_network("198.18.0.0/15"), ip_network("2001:2::/48"))


def _allowed_address(url, address):
    ip = ip_address(address)
    return ip.is_global or (url in DEFAULT_FEEDS + OFFICIAL_RELEASES and any(ip in network for network in _GATEWAY_RANGES))


# Common RSS namespace prefixes
NS_MEDIA = "http://search.yahoo.com/mrss/"
NS_ATOM = "http://www.w3.org/2005/Atom"

# Regex to extract first <img src="..."> from HTML content
_IMG_SRC_RE = re.compile(r'<img[^>]+src=["\']([^"\']+)["\']', re.IGNORECASE)


def _extract_image_url(el) -> Optional[str]:
    """
    Extract thumbnail/preview image URL from an RSS/Atom element.

    Priority order (most reliable first):
    1. <media:content url="..."> or <media:thumbnail url="...">
    2. <enclosure url="..." type="image/*">
    3. <img src="..."> inside <description> or <content:encoded>
    """
    # 1. media:content / media:thumbnail
    for tag in [f"{{{NS_MEDIA}}}content", f"{{{NS_MEDIA}}}thumbnail"]:
        media_el = el.find(tag)
        if media_el is not None:
            url = media_el.get("url", "").strip()
            if url:
                return url

    # 2. <enclosure> with image type
    enclosure = el.find("enclosure")
    if enclosure is not None:
        enc_type = enclosure.get("type", "")
        enc_url = enclosure.get("url", "").strip()
        if enc_url and ("image" in enc_type or not enc_type):
            return enc_url

    # 3. Fallback: extract <img> from description/content:encoded HTML
    for field_name in ["description", "{http://purl.org/rss/1.0/modules/content/}encoded"]:
        html_content = el.findtext(field_name) or ""
        if html_content:
            match = _IMG_SRC_RE.search(html_content)
            if match:
                return match.group(1)

    return None


def _strip_html(text: str) -> str:
    """Remove HTML tags and normalize whitespace."""
    if not text:
        return ""
    cleaned = unescape(text)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = re.sub(
        r"The post .*? appeared first on .*", "", cleaned,
        flags=re.IGNORECASE
    )
    return re.sub(r"\s+", " ", cleaned).strip()


def _parse_rss_date(date_str: str) -> Optional[datetime]:
    """Parse RSS date formats (RFC 822 and ISO 8601)."""
    if not date_str:
        return None
    try:
        parsed = parsedate_to_datetime(date_str.strip())
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except Exception:
        pass
    # Try ISO 8601 fallback
    try:
        return datetime.fromisoformat(
            date_str.strip().replace("Z", "+00:00")
        )
    except Exception:
        return None


class FeedIssue(Exception):
    def __init__(self, stage):
        super().__init__(stage)
        self.stage = stage


class RSSAdapter(NewsSourceAdapter):
    source_type = "rss"

    def fetch(
        self, symbols: List[str], config: dict
    ) -> List[NewsItem]:
        def failed(stage):
            if config.get("_report_errors"):
                raise FeedIssue(stage)
            return []

        url = config.get("url", "")
        if not url:
            logger.warning("[RSS] No URL configured, skipping")
            return failed("request")

        try:
            # 两个既有订阅的正式地址带末尾斜线，不跟随任意重定向。
            if url in ("https://crypto.news/feed", "https://news.bitcoin.com/feed"):
                url += "/"
            endpoint = urlsplit(url)
            if endpoint.scheme not in ("http", "https") or not endpoint.hostname or endpoint.username or endpoint.password:
                return failed("request")
            addresses = getaddrinfo(endpoint.hostname, endpoint.port)
            if not addresses or any(not _allowed_address(url, item[4][0]) for item in addresses):
                return failed("dns")
            with requests.get(url, timeout=REQUEST_TIMEOUT, allow_redirects=False, stream=True,
                              headers={"User-Agent": "OpenMausBot NewsCollector"}) as response:
                if response.status_code != 200:
                    logger.warning("[RSS] HTTP %s", response.status_code)
                    return failed("http")
                body = bytearray()
                for chunk in response.iter_content(65_536):
                    body.extend(chunk)
                    if len(body) > 2_097_152:
                        return failed("request")

            root = ET.fromstring(body)
            items = []
            if root.find("channel") is None and root.tag.split("}")[-1] != "feed":
                return failed("parse")

            # RSS 2.0 format
            channel = root.find("channel")
            if channel is not None:
                for item_el in channel.findall("item"):
                    item = self._parse_rss_item(item_el)
                    if item:
                        items.append(item)
            else:
                # Atom format fallback
                ns = {"atom": "http://www.w3.org/2005/Atom"}
                for entry in root.findall("atom:entry", ns):
                    item = self._parse_atom_entry(entry, ns)
                    if item:
                        items.append(item)

            logger.info("[RSS] fetched %d articles", len(items))
            return items

        except gaierror:
            return failed("dns")
        except FeedIssue:
            raise
        except Exception as e:
            logger.error("[RSS] Error fetching: %s", type(e).__name__)
            return failed("parse" if isinstance(e, ET.ParseError) else "request")

    def _parse_rss_item(self, el) -> Optional[NewsItem]:
        """Parse a single RSS 2.0 <item> element."""
        title = _strip_html(el.findtext("title") or "")
        if not title:
            return None

        link = (el.findtext("link") or "").strip()
        if not link:
            return None

        summary = _strip_html(el.findtext("description") or "")
        published_at = _parse_rss_date(el.findtext("pubDate") or "")
        image_url = _extract_image_url(el)

        return NewsItem(
            title=title,
            source_url=link,
            summary=summary[:1000] if summary else "",
            published_at=published_at,
            image_url=image_url,
        )

    def _parse_atom_entry(self, el, ns: dict) -> Optional[NewsItem]:
        """Parse a single Atom <entry> element."""
        title = _strip_html(
            el.findtext("atom:title", namespaces=ns) or ""
        )
        if not title:
            return None

        link_el = el.find("atom:link", ns)
        link = link_el.get("href", "") if link_el is not None else ""
        if not link:
            return None

        summary_el = el.findtext("atom:summary", namespaces=ns)
        summary = _strip_html(summary_el or "")
        published_at = _parse_rss_date(
            el.findtext("atom:published", namespaces=ns)
            or el.findtext("atom:updated", namespaces=ns)
            or ""
        )
        image_url = _extract_image_url(el)

        return NewsItem(
            title=title,
            source_url=link,
            summary=summary[:1000] if summary else "",
            published_at=published_at,
            image_url=image_url,
        )
