"""On-demand evidence from configured public RSS feeds. No collector, classification or writes."""
import re
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import timezone
from math import ceil
from threading import Lock
from time import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import BaseModel, Field

from services.evidence_hash import digest
from services.news.rss_adapter import OFFICIAL_RELEASES, RSSAdapter
from services.news_collection import _configuration


class Intelligence(BaseModel):
    query: str = Field(max_length=250)
    official: bool = False
    offset: int = Field(default=0, ge=0)
    as_of: int | None = Field(default=None, gt=0)


# 一批来源可供多个问题查询。冻结翻页只读已见版本，跨重启的原件由委托账本保存。
_batches = deque(maxlen=12)
_lock = Lock()
_page = 12


def _canonical(link):
    url = urlsplit(link)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password:
        return None
    query = parse_qsl(url.query, keep_blank_values=True)
    if any(k.lower() in {"token", "access_token", "key", "api_key", "apikey", "signature"} for k, _ in query):
        return None
    params = [(k, v) for k, v in query
              if not k.lower().startswith("utm_") and k.lower() not in ("fbclid", "gclid")]
    return urlunsplit((url.scheme, url.netloc.lower(), url.path, urlencode(params), ""))


def _fetch(url):
    # 只向已配置的公开源请求，查询词、持仓和资金池均留在本机。
    items = RSSAdapter().fetch([], {"url": url})
    # Do not label a third-party target embedded in an official feed as first-party.
    if url in OFFICIAL_RELEASES:
        host = urlsplit(url).hostname.removeprefix("www.")
        items = [item for item in items if (urlsplit(item.source_url).hostname or "").lower().removeprefix("www.") == host]
    return urlsplit(url).hostname, items, ceil(time())


def _batch(feeds):
    previous = {r["story_id"]: r for batch in _batches for r in batch["items"]}
    reports, headlines, sources, gaps = {}, {}, [], []
    with ThreadPoolExecutor(max_workers=min(12, len(feeds))) as pool:
        for feed, items, fetched in pool.map(_fetch, feeds):
            sources.append(dict(feed=feed, fetched_at=fetched, count=len(items)))
            if not items:
                gaps.append(f"{feed}:RSS_EMPTY_OR_UNAVAILABLE")
            for item in items:
                url = _canonical(item.source_url)
                if not url:
                    continue
                published = item.published_at
                if published and published.tzinfo is None:
                    published = published.replace(tzinfo=timezone.utc)
                at = ceil(published.timestamp()) if published else None
                if at and at > fetched:
                    continue
                story = digest(url)
                version = digest([story, item.title, item.summary, at])
                if version in reports:
                    seen = reports[version]
                    if feed not in seen["feeds"]:
                        seen["feeds"].append(feed)
                    seen["first_seen_at"] = min(seen["first_seen_at"], fetched)
                    seen["available_at"] = max(seen["first_seen_at"], at or 0)
                    continue
                prior = previous.get(story)
                first = prior["first_seen_at"] if prior and prior["id"] == version else fetched
                row = dict(id=version, story_id=story, source_url=item.source_url, source_domain=item.source_domain,
                           feed=feed, feeds=[feed], title=item.title, summary=item.summary,
                           published_at=at, first_seen_at=first, available_at=max(first, at or first), fetched_at=fetched)
                # 标题相同仅是重复报道线索，保留各自的发布者。内容变化不等于已确认更正。
                headline = " ".join(item.title.casefold().split())
                same = headlines.setdefault(headline, row)
                if same["story_id"] != story:
                    row["duplicate_of"] = same["id"]
                correction = bool(re.search(r"^(?:correction|corrected|retraction)\b|^(?:更正|勘误|撤稿)", headline))
                if correction:
                    row["correction"] = True
                if prior and prior["id"] != version:
                    row["supersedes"] = prior["id"]
                    if correction:
                        row["correction_of"] = prior["id"]
                elif prior:
                    for key in ("supersedes", "correction_of"):
                        if key in prior:
                            row[key] = prior[key]
                reports[version] = row
    return dict(as_of=ceil(time()), feeds=feeds, items=list(reports.values()), sources=sources, gaps=gaps)


def public_reports(request: Intelligence):
    enabled, configured, keywords, _ = _configuration()
    feeds = OFFICIAL_RELEASES if request.official else tuple(dict.fromkeys(f["url"] for f in configured if f.get("enabled", True)
                                and f.get("adapter", "rss_generic") == "rss_generic" and _canonical(f.get("url", ""))))
    result = dict(query=request.query, as_of=request.as_of, offset=request.offset, items=[], sources=[],
                  total=0, next_offset=None, fetched_at=None)
    if not enabled or not feeds:
        return dict(result, id=None, gaps=["RSS_DISABLED" if not enabled else "NO_ENABLED_RSS"])
    with _lock:
        batch = next((b for b in reversed(_batches) if b["feeds"] == feeds and
                      (request.as_of is None or b["as_of"] <= request.as_of)), None)
        if request.as_of is None and (not batch or time()-batch["as_of"] >= 60):
            batch = _batch(feeds)
            _batches.append(batch)
    if not batch:
        return dict(result, id=None, gaps=["NO_OBSERVATION_AT_CUTOFF"])

    query = request.query.strip()
    # Keywords are only applied to the local frozen response, never interpolated in a URL.
    terms = [query, *keywords.get(query.upper(), [])]
    if request.official:
        aliases = {"美联储": ["Federal Reserve", "FOMC"], "非农": ["Employment Situation", "payroll"],
                   "通胀": ["Consumer Price Index", "CPI", "inflation"], "欧洲央行": ["ECB", "European Central Bank"]}
        terms.extend(aliases.get(query, []))
    pattern = re.compile("|".join(r"(?<![a-z0-9])" + re.escape(t) + r"(?![a-z0-9])"
                                  if t.isascii() else re.escape(t) for t in terms if t), re.I)
    rows = [r for r in batch["items"] if pattern.search(r["title"]+" "+r["summary"])]
    rows.sort(key=lambda r: (r["published_at"] or r["first_seen_at"], r["id"]), reverse=True)
    end = request.offset + _page
    result.update(items=rows[request.offset:end], total=len(rows), next_offset=end if end < len(rows) else None,
                  as_of=request.as_of or batch["as_of"], fetched_at=batch["as_of"],
                  sources=batch["sources"], gaps=batch["gaps"])
    return dict(result, id=digest(result))
