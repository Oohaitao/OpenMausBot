import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.news_publication import _dedupe_source_ids, _schema


def _contains_key(node, target):
    if isinstance(node, dict):
        if target in node:
            return True
        return any(_contains_key(v, target) for v in node.values())
    if isinstance(node, list):
        return any(_contains_key(item, target) for item in node)
    return False


class TestNewsPublicationSchema(unittest.TestCase):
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

    def test_dedupe_source_ids_preserves_order(self):
        self.assertEqual(_dedupe_source_ids(["102", "101", "102", "103", "101"]), ["102", "101", "103"])


if __name__ == "__main__":
    unittest.main()
