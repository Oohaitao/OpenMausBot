import sys
import unittest
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.news_publication import _dedupe_source_ids, _schema, _normalize_digest, _memory_lesson
from services.news_memory_outbox import _macro_fact
from services.news_factor_evidence import news_factor_asof
from investment.discovery import macro_events, macro_rows
from services.news.rss_adapter import FeedIssue, RSSAdapter
from services.news.base import NewsItem
from services.news_collection import _store, mirror_news


class RevisionEvidenceTests(unittest.TestCase):
    def test_old_mirror_or_an_older_citation_cannot_confirm_the_current_revision(self):
        from services.news_collection import _mirror_record, _mirror_fields, _revision_coverage, digest
        stamp = datetime(2026, 12, 21, 9, 0, 0, 125000, timezone.utc)
        at = int(stamp.timestamp())
        row = dict(id=1, source_domain="example.org", source_url="https://example.org/a",
                   title="Release", summary="Revision two", published_at=stamp, fetched_at=stamp,
                   symbols='["BTC"]', sentiment="neutral", ai_summary=None, classified=True, sentiment_source="ai")
        key = digest((row["source_domain"], row["source_url"]))
        url = _mirror_record(row, 1)[0]
        evidence = {key: [1, url, at]}
        fact = dict(id="1", source=row["source_domain"], url=row["source_url"], title=row["title"],
                    summary=row["summary"], published_at=at, available_at=at, symbols=["BTC"],
                    sentiment="neutral", classified=True)

        def check(mirror=row, original=row, cited=fact):
            version = digest(_mirror_fields(_mirror_record(mirror, 1)))
            return _revision_coverage(evidence, {1: original}, {url: (version, 2)}, {"1": [("report", at+1, cited)]})

        verified = check()
        self.assertEqual(verified["confirmed"], {key: "1"})
        self.assertEqual(verified["downstream"], [key])
        self.assertEqual(verified["citations"], {key: ["report", at+1]})
        self.assertEqual(verified["repeated"], {key: 2})
        self.assertNotIn("example.org", str(verified))
        self.assertNotIn(row["title"], str(verified))
        stale = check(mirror={**row, "summary": "Revision one"})
        self.assertEqual(stale["absent"], [key])
        self.assertFalse(stale["confirmed"] or stale["downstream"])
        self.assertFalse(check(cited={**fact, "summary": "Revision one"})["downstream"])
        self.assertFalse(check(cited={**fact, "available_at": at-1})["downstream"])
        revised = check(cited={**fact, "sentiment": "bullish"})
        self.assertEqual(revised["source_only"], [key])
        self.assertFalse(revised["downstream"])
        later = check(original={**row, "fetched_at": stamp.replace(minute=1)})
        self.assertEqual(later["superseded"], [key])
        self.assertFalse(later["confirmed"] or later["absent"])
        self.assertEqual(_revision_coverage(evidence, {}, {}, {})["missing"], [key])


def _contains_key(node, target):
    if isinstance(node, dict):
        if target in node:
            return True
        return any(_contains_key(v, target) for v in node.values())
    if isinstance(node, list):
        return any(_contains_key(item, target) for item in node)
    return False


class TestNewsPublicationSchema(unittest.TestCase):
    def test_news_pass_preserves_concurrent_errors_and_resets_counts_on_recovery(self):
        from news_worker import news_pass

        def degraded(_last, _statuses, counts):
            counts.update(sources=10, failed_sources=1)
            return False

        with patch("news_worker.collect_pass", side_effect=degraded) as collect, \
             patch("news_worker.dispatch_due_macro_schedules", return_value=True) as schedule, \
             patch("news_worker.run_digest_pass", return_value=True) as publish, \
             patch("news_worker.deliver_macro_memory", return_value=True) as memory:
            self.assertEqual(news_pass({}, {}, "openmausbot"),
                             dict(sources=10, failed_sources=1, failed_steps=0))
            publish.return_value = False
            schedule.side_effect = TimeoutError()
            with self.assertLogs("news_worker", level="ERROR"):
                self.assertEqual(news_pass({}, {}, "openmausbot"),
                                 dict(sources=10, failed_sources=1, failed_steps=2))
            self.assertEqual(memory.call_count, 2)
            publish.return_value = True
            schedule.side_effect = None
            self.assertEqual(news_pass({}, {}, "external"), dict(failed_steps=0))
            self.assertEqual(collect.call_count, 2)

    def test_news_health_separates_source_failures_from_process_errors_and_heartbeat_age(self):
        from services.service_health import news_worker_health
        # Older workers only reported one flag. Do not guess which stage failed.
        old = dict(timestamp=100, error=True, sources={"private": {"failures": 1}})
        self.assertEqual(news_worker_health(old, 120),
                         dict(status="unavailable", observedAt=100, counters={}))
        counts = dict(sources=3, failed_sources=1, failed_steps=0)
        heartbeat = dict(old, counts={**counts, "unrelated": 1})
        self.assertEqual(news_worker_health(heartbeat, 400),
                         dict(status="unavailable", observedAt=100, counters=counts))
        counts.update(failed_steps=1)
        self.assertEqual(news_worker_health(dict(old, counts=counts), 120)["counters"], counts)
        self.assertEqual(news_worker_health(dict(timestamp=110, error=False, counts=dict(failed_steps=0)), 120)["status"],
                         "available")
        for now in (99, 401):
            self.assertEqual(news_worker_health(heartbeat, now), dict(status="unknown", observedAt=100))
        for invalid in ({}, {"timestamp": "unknown"}, {"timestamp": -10}):
            self.assertEqual(news_worker_health(invalid, 120), dict(status="unknown"))

    def test_news_counts_exclude_disabled_and_removed_sources_without_erasing_history(self):
        from services.news_collection import collect_pass, source_id
        feed = {"url": "https://example.org/news"}
        disabled = {"url": "https://example.org/disabled", "enabled": False}
        key = source_id(feed)[1]
        statuses = {source_id(disabled)[1]: {"failures": 1}, "removed": {"failures": 3}, key: {"failures": 0}}
        counts = {}
        with patch("services.news_collection._configuration", return_value=(True, [feed, disabled], {}, [])), \
             patch("services.news_collection.time.monotonic", return_value=120):
            self.assertTrue(collect_pass({key: 100}, statuses, counts))
            self.assertEqual(counts, dict(sources=1, failed_sources=0))
            statuses[key]["failures"] = 3
            self.assertFalse(collect_pass({key: 100}, statuses, counts))
            self.assertEqual(counts, dict(sources=1, failed_sources=1))
            self.assertEqual(len(statuses), 3)

    def test_builtin_rss_supports_home_dual_stack_but_not_private_or_custom_targets(self):
        def fetch(url, *addresses):
            records = [(None, None, None, None, (ip, 443)) for ip in addresses]
            with patch("services.news.rss_adapter.getaddrinfo", return_value=records):
                return RSSAdapter().fetch([], {"url": url, "_report_errors": True})

        with patch("services.news.rss_adapter.requests.get") as get:
            response = get.return_value.__enter__.return_value
            response.status_code = 200
            response.iter_content.return_value = [b"<rss><channel></channel></rss>"]
            url = "https://crypto.news/feed"
            self.assertEqual(fetch(url, "198.18.0.22", "2001:2::67"), [])
            self.assertEqual(get.call_args.args[0], url + "/")
            self.assertFalse(get.call_args.kwargs["allow_redirects"])
            for other, ip in [(url, "127.0.0.1"), (url, "169.254.169.254"),
                              (url+"?other", "198.18.0.22"), ("https://198.18.0.22/", "198.18.0.22")]:
                with self.assertRaisesRegex(FeedIssue, "dns"):
                    fetch(other, ip)
            get.assert_called_once()

    @patch("services.news_collection._mirrored", new_callable=OrderedDict)
    @patch("services.news_collection.get_clickhouse_client")
    @patch("services.news_collection.write_engine")
    def test_repeated_feed_only_mirrors_changes_and_retries_unconfirmed_versions(self, engine, client, cache):
        items = [NewsItem("News", "https://example.org/" + str(i)) for i in range(2)]
        rows = [dict(source_url=a.source_url, source_domain=a.source_domain, published_at=datetime.now(timezone.utc),
                     title=a.title, summary="", symbols=None, sentiment=None, ai_summary=None, sentiment_source=None)
                for a in items]
        query = engine.return_value.begin.return_value.__enter__.return_value.execute
        query.return_value.mappings.return_value = rows
        insert = client.return_value.insert
        self.assertEqual(_store(items + items, {}), 0)
        self.assertEqual(len(insert.call_args.args[1]), 2)
        _store(items, {})
        self.assertEqual((query.call_count, insert.call_count), (2, 1))
        rows[1].update(ai_summary="新分类", sentiment_source="ai")
        insert.side_effect = [TimeoutError(), None]
        with self.assertRaises(TimeoutError):
            _store(items, {})
        _store(items, {})
        self.assertEqual((insert.call_count, len(insert.call_args.args[1])), (3, 1))
        self.assertEqual(insert.call_args.args[1][0][-3], "新分类")
        self.assertEqual(len(cache), 2)

    @patch("services.news_collection._mirrored", new_callable=OrderedDict)
    @patch("services.news_collection.get_clickhouse_client")
    def test_restart_and_lost_reply_compare_actual_mirror_before_sending(self, client, cache):
        db = client.return_value
        db.query.return_value.result_rows = []
        row = dict(source_url="https://example.org/news", source_domain="example.org",
                   published_at=datetime(2026, 12, 21, 9, 0, 0, 123456, timezone.utc), title="News",
                   summary="", symbols=None, sentiment=None, ai_summary=None, sentiment_source=None)
        db.insert.side_effect = [TimeoutError(), None]
        with self.assertRaises(TimeoutError):
            mirror_news([row])
        saved = db.insert.call_args.args[1][0]
        db.query.return_value.result_rows = [(saved[0], (int(row["published_at"].timestamp()*1000), *saved[3:-1]))]
        mirror_news([row])
        cache.clear()
        mirror_news([row, {**row, "source_url": "https://example.org/next"}])
        self.assertEqual(db.insert.call_count, 2)
        self.assertEqual([x[4] for x in db.insert.call_args.args[1]], ["https://example.org/next"])

    @patch("services.news_collection.mirror_news")
    @patch("services.news_collection.write_engine")
    def test_fetched_keys_must_have_originals_even_when_storage_returns_normally(self, engine, mirror):
        from services.news_collection import collect_pass, source_id
        feed = {"url": "https://example.org/feed"}
        items = [NewsItem("Old", "https://example.org/a"), NewsItem("New", "https://example.org/b")]
        rows = [dict(id=idx + 1, source_domain=item.source_domain, source_url=item.source_url, fetched_at=datetime(2026, 12, 21, 9, 0, tzinfo=timezone.utc)) for idx, item in enumerate(items)]
        db = engine.return_value.begin.return_value.__enter__.return_value
        db.execute.return_value.mappings.return_value = rows[:1]
        incoming = items + [items[0], NewsItem("Unusable", "invalid")]
        statuses = {}
        key = source_id(feed)[1]
        with patch("services.news_collection._configuration", return_value=(True, [feed], {}, [])), \
                patch("services.news_collection.get_adapter") as adapter:
            adapter.return_value.fetch.return_value = incoming
            absent = MagicMock()
            absent.mappings.return_value.one_or_none.return_value = None
            lookup = MagicMock()
            lookup.mappings.return_value = rows[:1]
            complete = MagicMock()
            complete.mappings.return_value = rows
            db.execute.side_effect = [lookup, absent, lookup, lookup, absent, lookup, complete, complete]
            for streak in (1, 2):
                self.assertFalse(collect_pass({}, statuses))
                sample = statuses[key]
                self.assertEqual(sample["error"], "coverage")
                self.assertEqual((sample["received"], sample["coverage"]["eligible"], sample["coverage"]["stored"]), (4, 2, 1))
                self.assertEqual(sample["coverage"]["streak"], streak)
                self.assertNotIn(items[1].source_url, str(sample))
            self.assertTrue(collect_pass({}, statuses))
            sample = statuses[key]
            self.assertEqual((sample["inserted"], sample["coverage"]["stored"], sample["coverage"]["streak"]), (0, 2, 0))
            self.assertTrue(collect_pass({}, statuses))
            self.assertFalse(sample["failures"])
            adapter.return_value.fetch.side_effect = TimeoutError()
            self.assertFalse(collect_pass({}, statuses))
            self.assertEqual(sample["error"], "request")
            self.assertEqual(sample["coverage"]["streak"], 0)
            self.assertIn("recovered", sample["coverage"])

    def test_macro_release_and_shared_lesson_are_bound_to_public_evidence(self):
        conn = MagicMock()
        row = dict(id="report", available_at=333, summary=dict(summary="通胀数据", source_ids=["7"]),
                   facts=[dict(id="7", source="agency", title="CPI", url="https://example.org/7",
                               published_at=125, available_at=167, symbols=["BTC"])])
        conn.execute.return_value.mappings.return_value = [row, row]
        item, = macro_events(macro_rows(conn, 1, 200, 400), {"BTCUSDT": {"base": "BTC"}}, 400)
        self.assertEqual((item["at"], item["available_at"], item["products"]), (125, 333, ["BTCUSDT"]))
        self.assertEqual(item["related"][0]["available_at"], 167)
        self.assertIsNone(_memory_lesson({"lesson": "核对发布时间"}))
        lesson = "Verify publication timestamps before comparing sources."
        self.assertEqual(_memory_lesson({"lesson": lesson}), lesson)
        payload = {"summary": dict(lesson=lesson, account="private")}
        self.assertIsNone(_macro_fact(payload))
        self.assertNotIn("private", _macro_fact(dict(payload, domain="shared")))

    def test_macro_factor_needs_published_evidence_and_visible_facts(self):
        definition = SimpleNamespace(id="factor", definition_hash="v1", parameters={"field": "age"})
        digest = SimpleNamespace(id="report", evidence_hash="hash")
        row = SimpleNamespace(id="snapshot", digest_id="report", digest_evidence_hash="hash",
                              definition_hash="v1", available_at=3600, expires_at=10800,
                              value=0, digest_facts=[{"available_at": 3600}])

        def read(report, at):
            conn = MagicMock()
            conn.execute.return_value.mappings.return_value.one_or_none.side_effect = [definition, report, row]
            return news_factor_asof(conn, 1, "NEWS_MACRO_EVENT_AGE_H", at)

        self.assertIsNone(read(None, 7200))
        self.assertEqual(read(digest, 7200)["value"], 1)
        self.assertEqual(read(digest, 10800)["reason"], "TTL_EXPIRED")
        row.digest_facts = []
        self.assertIsNone(read(digest, 7200))

    def test_schema_excludes_unique_items(self):
        schema = _schema([
            {"id": "101", "title": "CPI", "source": "reuters"},
            {"id": "102", "title": "FOMC", "source": "bloomberg"},
        ])
        self.assertFalse(_contains_key(schema, "uniqueItems"))
        self.assertEqual(schema["properties"]["source_ids"]["items"]["enum"], ["101", "102"])
        self.assertEqual(
            schema["properties"]["events"]["items"]["properties"]["source_ids"]["items"]["enum"],
            ["101", "102"],
        )

    def test_digest_uses_frozen_facts_and_separate_classification(self):
        facts = [{"id": "1", "symbols": ["BTC"]}, {"id": "2", "symbols": ["ETH"]}]
        self.assertNotIn("classifications", _schema(facts)["properties"])
        self.assertIn("classifications", _schema(facts, classification=True)["properties"])
        event = {"title": "政策变化", "source_ids": ["2", "2"]}
        record = {"events": [event, event], "invalidation": "一手来源更正", "dimensions": {"crypto": None},
                  "source_ids": ["1"]}
        digest = _normalize_digest(record, facts)
        self.assertEqual(digest["source_ids"], ["1", "2"])
        self.assertEqual([e["symbols"] for e in digest["events"]], [["ETH"]])
        with self.assertRaisesRegex(ValueError, "MACRO_SOURCE_REFERENCE_INVALID"):
            _normalize_digest(record, facts[:1])

    def test_dedupe_source_ids_preserves_order(self):
        self.assertEqual(_dedupe_source_ids(["102", "101", "102", "103", "101"]), ["102", "101", "103"])


if __name__ == "__main__":
    unittest.main()
