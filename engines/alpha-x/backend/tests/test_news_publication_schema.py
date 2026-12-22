import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.news_publication import _dedupe_source_ids, _schema, _normalize_digest
from services.news_memory_outbox import _macro_fact
from investment.discovery import _macro_events
from unittest.mock import MagicMock


def _contains_key(node, target):
    if isinstance(node, dict):
        if target in node:
            return True
        return any(_contains_key(v, target) for v in node.values())
    if isinstance(node, list):
        return any(_contains_key(item, target) for item in node)
    return False


class TestNewsPublicationSchema(unittest.TestCase):
    def test_macro_release_and_shared_lesson_are_bound_to_public_evidence(self):
        conn = MagicMock()
        row = dict(id="report", available_at=333, summary=dict(summary="通胀数据", source_ids=["7"]),
                   facts=[dict(id="7", source="agency", title="CPI", url="https://example.org/7",
                               published_at=125, available_at=167, symbols=["BTC"])])
        conn.execute.return_value.mappings.return_value = [row, row]
        item, = _macro_events(conn, 1, {"BTCUSDT": {"base": "BTC"}}, 200, 400)
        self.assertEqual((item["at"], item["available_at"], item["products"]), (125, 333, ["BTCUSDT"]))
        self.assertEqual(item["related"][0]["available_at"], 167)
        payload = {"summary": dict(lesson="核对发布时间", account="private")}
        self.assertIsNone(_macro_fact(payload))
        self.assertNotIn("private", _macro_fact(dict(payload, domain="shared")))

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
