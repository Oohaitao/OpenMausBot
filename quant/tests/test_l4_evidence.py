"""Unit tests for the independent read-only L4 evidence verifier (A03)."""
import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from scripts import verify_l4_evidence as vle


def _write_mandate_db(db_path: Path, mandate: dict) -> None:
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE head (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL,
            updated INTEGER NOT NULL, works INTEGER NOT NULL, receipts INTEGER NOT NULL,
            cursors INTEGER NOT NULL, baseline TEXT
        ) STRICT;
        CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE work (pos INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL) STRICT;
        CREATE TABLE cursor (pos INTEGER PRIMARY KEY REFERENCES work(pos), value TEXT NOT NULL) STRICT;
        CREATE TABLE receipt (
            pos INTEGER NOT NULL, version INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(pos, version)
        ) STRICT;
        PRAGMA user_version=1;
        """
    )
    works = mandate["work"]
    receipts = mandate["receipts"]
    conn.execute(
        "INSERT INTO head VALUES(1,?,?,?,?,?,?,?,?)",
        (
            mandate["id"],
            1,
            mandate["revisions"][-1]["version"],
            mandate["updated"],
            len(works),
            len(receipts),
            0,
            "baseline-test",
        ),
    )
    for k, v in mandate.items():
        if k in ("work", "receipts", "updated"):
            continue
        conn.execute("INSERT INTO state VALUES(?,?)", (k, json.dumps(v)))
    for i, w in enumerate(works):
        conn.execute("INSERT INTO work VALUES(?,?,?)", (i, w["id"], json.dumps(w)))
    for i, r in enumerate(receipts):
        conn.execute("INSERT INTO receipt VALUES(?,?,?)", (i, 1, json.dumps(r)))
    conn.commit()
    conn.close()


def _write_obj(obj_dir: Path, payload: dict) -> str:
    raw = json.dumps(payload, sort_keys=True).encode("utf-8")
    digest = hashlib.sha256(raw).hexdigest()
    (obj_dir / digest).write_bytes(raw)
    return digest


class TestVerifyL4Evidence(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.obj_dir = self.root / "objects"
        self.obj_dir.mkdir()
        self.db_path = self.root / "mandate.sqlite"
        self.usage_path = self.root / "usage.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def test_accounting_dedupe_lineage_recurrence_and_readonly(self):
        base_ms = 1_798_300_000_000
        good_snap = _write_obj(
            self.obj_dir,
            {
                "as_of": 1000,
                "instruments": [
                    {
                        "data": {"bars": [{"close_at": 900, "available_at": 950}]},
                        "fx": {"observed_at": 980},
                        "study_costs": {"as_of": 990, "feeBps": 5, "slippageBps": 2, "realized": False},
                    }
                ],
            },
        )
        # Tampered object: write wrong content under hash name
        bad_hash = "a" * 64
        (self.obj_dir / bad_hash).write_text("tampered", encoding="utf-8")
        # Look-ahead PiT violation
        pit_bad = _write_obj(
            self.obj_dir,
            {
                "as_of": 1000,
                "instruments": [
                    {"data": {"bars": [{"close_at": 900, "available_at": 1050}]}}
                ],
            },
        )

        mandate = {
            "id": "m-1",
            "owner": 1,
            "updated": base_ms + 90_000,
            "revisions": [{"version": 3, "at": base_ms}],
            "work": [
                {"id": "w1", "revision": 3, "state": "blocked", "trigger": "scan", "question": "q1"},
                {"id": "w2", "revision": 3, "state": "done", "trigger": "attention", "event": "attention:3:q1"},
            ],
            "receipts": [
                {"id": "r1", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1000, "elapsedMs": 1000, "request": "req-1", "input": good_snap},
                # Duplicate request key must be deduped
                {"id": "r1-dup", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1500, "elapsedMs": 500, "request": "req-1"},
                {"id": "r2", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "r1", "status": "received", "at": base_ms + 3000, "elapsedMs": 1000, "request": "req-2", "input": bad_hash},
                {"id": "eb1", "work": "w1", "kind": "event", "status": "blocked", "action": "判断未通过校验", "at": base_ms + 4000, "diagnosis": {"code": "reference"}, "input": pit_bad},
                {"id": "ec1", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 1/2 · reference", "at": base_ms + 2500, "diagnosis": {"code": "reference"}},
                {"id": "ea1", "work": "w2", "kind": "event", "status": "attention", "action": "原问题停滞", "ref": "eb1", "at": base_ms + 5000},
                {"id": "r3", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 6000, "elapsedMs": 1000, "request": "req-3"},
                # Outside window (triggers cross-window flagging on w2)
                {"id": "r3-late", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 200_000, "elapsedMs": 1000, "request": "req-4"},
                # Memory evaluations
                {"id": "hm1", "work": "w1", "kind": "memory", "action": "核对原假设", "status": "inconclusive", "at": base_ms + 7000},
                {"id": "hm2", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "refuted", "at": base_ms + 8000},
            ],
            "views": [
                {
                    "id": "v1",
                    "work": "w2",
                    "at": base_ms + 9000,
                    "action": "wait",
                    "uses": [{"ref": "k1"}],
                    "outcome": {"status": "MARKET_ONLY", "findings": [{"state": "MARKET_ONLY", "actualFill": None}]},
                }
            ],
            "knowledge": [
                {"id": "k1", "at": base_ms, "state": "committed", "evidence": {"layer": "MEDIUM_TERM", "work": "w1"}},
            ],
            "studies": [],
        }
        _write_mandate_db(self.db_path, mandate)
        before_bytes = self.db_path.read_bytes()

        usage_rows = [
            {"investment": {"mandate": "m-1", "work": "w1", "receipt": "r1"}, "input": 1000, "output": 100, "cachedInput": None, "costUsd": None, "usageStatus": "complete", "at": base_ms + 2000, "promptBytes": {"sections": {"tools": 2468}}},
            {"investment": {"mandate": "m-1", "work": "w1", "receipt": "r2"}, "input": 1200, "output": 200, "cachedInput": 900, "costUsd": 0.05, "usageStatus": "complete", "at": base_ms + 4000, "promptBytes": {"sections": {"tools": 2468}}},
            {"investment": {"mandate": "m-1", "work": "w2", "receipt": "r3"}, "input": 800, "output": 100, "cachedInput": None, "costUsd": None, "usageStatus": "complete", "at": base_ms + 7000, "promptBytes": {"sections": {"tools": 6641}}},
            {"investment": {"mandate": "m-1", "work": "w2", "receipt": "r3-late"}, "input": 900, "output": 100, "cachedInput": 700, "costUsd": None, "usageStatus": "complete", "at": base_ms + 201_000},
        ]
        self.usage_path.write_text("\n".join(json.dumps(x) for x in usage_rows), encoding="utf-8")

        report = vle.verify_l4_evidence(
            mandate_db=self.db_path,
            objects_dir=self.obj_dir,
            usage_jsonl=[self.usage_path],
            from_utc=vle._format_utc(base_ms),
            until_utc=vle._format_utc(base_ms + 100_000),
        )
        # DB untouched (strict read-only URI)
        self.assertEqual(self.db_path.read_bytes(), before_bytes)

        acc = report["accounting"]
        self.assertEqual(acc["total"]["requests"], 3)
        self.assertEqual(acc["total"]["tokens"], 1100 + 1400 + 900)
        self.assertEqual(acc["breakdown"]["correction_total_tokens"], 1400)
        self.assertEqual(acc["breakdown"]["blocked_work"]["tokens"], 2500)
        self.assertEqual(acc["breakdown"]["overlap_correction_and_blocked"]["tokens"], 1400)
        self.assertEqual(acc["breakdown"]["attention"]["tokens"], 900)
        self.assertEqual(acc["counts"]["effective_original_problems"], 1)  # w2 traces back to q1!
        self.assertEqual(acc["counts"]["cross_window_works"], ["w2"])
        self.assertEqual(acc["ratios"]["subsequent_cache_hits"], 1)
        self.assertEqual(acc["ratios"]["subsequent_cached_input"], 900)
        self.assertEqual(acc["cost_dimensions"]["known_usd"], 0.05)
        self.assertEqual(acc["cost_dimensions"]["unknown_cost_requests"], 2)
        self.assertTrue(acc["tool_bytes_constancy"]["w1"]["constant"])

        rec = report["error_recurrence"]["window"]
        self.assertEqual(rec["by_code"]["reference"]["events"], 2)
        self.assertEqual(rec["by_code"]["reference"]["repeat_events"], 1)

        inv = report["historical_inventory"]
        self.assertEqual(inv["evaluations_by_status"], {"inconclusive": 1, "refuted": 1})
        self.assertEqual(inv["knowledge_cross_work_cited_committed"], 1)

        pit = report["integrity_and_pit"]
        self.assertEqual(pit["digest_valid"], 2)
        self.assertEqual(pit["digest_mismatched"], 1)
        self.assertEqual(pit["pit_violation_count"], 1)
        self.assertEqual(pit["pit_violations"][0]["check"], "bar_available_after_as_of")

    def test_non_overlapping_window_and_gain_gates(self):
        # Empty -> PENDING_OBSERVATION
        self.assertEqual(vle.evaluate_non_overlapping_windows_and_gain()["verdict"], "PENDING_OBSERVATION")

        base_task = {
            "owner": 1, "agent": "chief", "policy": "obs", "pool": "p1", "trigger": "scan",
            "once": False, "observation_only": True, "research_mode": "std",
            "interval": 900, "lookback": 48, "fee_bps": 5, "slippage_bps": 2,
            "products": ["BTCUSDT"], "include": ["bars"], "required": ["bars"],
            "model_signature": "gpt-6.3-astra:high",
        }
        # Positive validated gain
        good = vle.evaluate_non_overlapping_windows_and_gain(
            [{
                "id": "pair-1",
                "freeze_at_ms": 2000,
                "loss_old": 100.0,
                "loss_new": 70.0,
                "task_a": {**base_task, "problem_id": "pa", "window_start_ms": 0, "window_end_ms": 1000},
                "task_b": {**base_task, "problem_id": "pb", "window_start_ms": 2000, "window_end_ms": 3000, "started_at_ms": 2000},
            }],
            market_scout={"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "missed_critical_events": 0},
        )
        self.assertEqual(good["verdict"], "VALIDATED_POSITIVE_GAIN")
        self.assertEqual(good["mean_d"], 30.0)
        self.assertTrue(good["market_scout_gate"]["passes"])

        # Negative gain -> REJECT_NEGATIVE_GAIN
        neg = vle.evaluate_non_overlapping_windows_and_gain(
            [{
                "id": "pair-neg",
                "freeze_at_ms": 2000,
                "loss_old": 70.0,
                "loss_new": 95.0,
                "task_a": {**base_task, "problem_id": "pa", "window_start_ms": 0, "window_end_ms": 1000},
                "task_b": {**base_task, "problem_id": "pb", "window_start_ms": 2000, "window_end_ms": 3000, "started_at_ms": 2000},
            }],
            market_scout={"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "missed_critical_events": 1},
        )
        self.assertEqual(neg["verdict"], "REJECT_NEGATIVE_GAIN")
        self.assertFalse(neg["market_scout_gate"]["passes"])

        # Incomparable model change -> REJECT_INCOMPARABLE
        incomp = vle.evaluate_non_overlapping_windows_and_gain([{
            "id": "pair-model",
            "freeze_at_ms": 2000,
            "loss_old": 100.0,
            "loss_new": 40.0,
            "task_a": {**base_task, "problem_id": "pa", "window_start_ms": 0, "window_end_ms": 1000},
            "task_b": {**base_task, "problem_id": "pb", "window_start_ms": 2000, "window_end_ms": 3000, "model_signature": "cheaper-model"},
        }])
        self.assertEqual(incomp["verdict"], "REJECT_INCOMPARABLE")

        # Overlapping window -> NOT validated
        overlap = vle.evaluate_non_overlapping_windows_and_gain([{
            "id": "pair-ov",
            "freeze_at_ms": 2000,
            "loss_old": 100.0,
            "loss_new": 70.0,
            "task_a": {**base_task, "problem_id": "pa", "window_start_ms": 0, "window_end_ms": 2500},
            "task_b": {**base_task, "problem_id": "pb", "window_start_ms": 2000, "window_end_ms": 3000},
        }])
        self.assertEqual(overlap["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(overlap["non_overlapping_pairs"], 0)


if __name__ == "__main__":
    unittest.main()
