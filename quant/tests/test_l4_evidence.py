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

    def _full_verified_pair(self, pair_id, base_task, offset_ms=0, **overrides):
        freeze_digest = _write_obj(self.obj_dir, {"pair": pair_id, "method": "m1"})
        pair = {
            "id": pair_id,
            "method_id": "m1",
            "method_version": "v1",
            "freeze_at_ms": 2000 + offset_ms,
            "freeze_digest": freeze_digest,
            "freeze_receipt_id": f"fr-{pair_id}",
            "fee_bps": 5.0,
            "slippage_bps": 2.0,
            "cost_basis": "binance_um_commissionRate",
            "evidence_digest_verified": True,
            "pit_violation_count": 0,
            "quality_verified": True,
            "risk_verified": True,
            "quality_degraded": False,
            "risk_degraded": False,
            "full_cost_verified": True,
            "unknown_usage_a": 0,
            "unknown_usage_b": 0,
            "error_recurrence_old": 0.2,
            "error_recurrence_new": 0.1,
            "manual_resumes_old": 1,
            "manual_resumes_new": 0,
            "withdrawn": False,
            "superseded": False,
            "review_required": False,
            "loss_old": 100.0,
            "loss_new": 70.0,
            "task_a": {
                **base_task,
                "problem_id": f"pa-{pair_id}",
                "root_id": f"ra-{pair_id}",
                "input_digest": f"ia-{pair_id}",
                "observation_digest": f"oa-{pair_id}",
                "is_attention_child": False,
                "window_start_ms": offset_ms,
                "window_end_ms": 1000 + offset_ms,
                "cutoff_ms": 1000 + offset_ms,
            },
            "task_b": {
                **base_task,
                "problem_id": f"pb-{pair_id}",
                "root_id": f"rb-{pair_id}",
                "input_digest": f"ib-{pair_id}",
                "observation_digest": f"ob-{pair_id}",
                "is_attention_child": False,
                "window_start_ms": 2000 + offset_ms,
                "window_end_ms": 3000 + offset_ms,
                "started_at_ms": 2000 + offset_ms,
            },
        }
        pair.update(overrides)
        return pair

    def test_a05_strict_12_dimension_l4_gate_and_math_separation(self):
        self.assertEqual(vle.evaluate_non_overlapping_windows_and_gain()["verdict"], "PENDING_OBSERVATION")

        base_task = {
            "owner": 1, "agent": "chief", "policy": "obs", "pool": "p1", "trigger": "scan",
            "once": False, "observation_only": True, "research_mode": "std",
            "interval": 900, "lookback": 48, "fee_bps": 5, "slippage_bps": 2,
            "products": ["BTCUSDT"], "include": ["bars"], "required": ["bars"],
            "model_signature": "gpt-6.3-astra:high",
        }

        # 1. Bare {loss_old, loss_new} with omitted booleans MUST stay PENDING_OBSERVATION even though math gain > 0
        bare = vle.evaluate_non_overlapping_windows_and_gain([{
            "id": "bare-1",
            "freeze_at_ms": 2000,
            "loss_old": 100.0,
            "loss_new": 50.0,
            "task_a": {**base_task, "problem_id": "pa", "window_start_ms": 0, "window_end_ms": 1000},
            "task_b": {**base_task, "problem_id": "pb", "window_start_ms": 2000, "window_end_ms": 3000},
        }])
        self.assertTrue(bare["math_gain"]["positive"])
        self.assertFalse(bare["l4_accepted"])
        self.assertEqual(bare["verdict"], "PENDING_OBSERVATION")
        self.assertIn("frozen_method", bare["missing_evidence_dimensions"])
        self.assertIn("quality_and_risk", bare["missing_evidence_dimensions"])
        self.assertIn("not_withdrawn_or_invalidated", bare["missing_evidence_dimensions"])

        # 2. Single fully-verified pair -> insufficient sample size (PENDING_OBSERVATION)
        p1 = self._full_verified_pair("1", base_task, 0)
        single = vle.evaluate_non_overlapping_windows_and_gain([p1], objects_dir=self.obj_dir)
        self.assertEqual(single["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(single["valid_verified_pairs"], 1)
        self.assertEqual(single["reason"], "insufficient_sample_size")

        # 3. Two fully-verified independent non-overlapping pairs -> VALIDATED_POSITIVE_GAIN
        p2 = self._full_verified_pair("2", base_task, 10_000)
        good = vle.evaluate_non_overlapping_windows_and_gain(
            [p1, p2],
            objects_dir=self.obj_dir,
            market_scout={"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "missed_critical_events": 0},
        )
        self.assertEqual(good["verdict"], "VALIDATED_POSITIVE_GAIN")
        self.assertTrue(good["l4_accepted"])
        self.assertEqual(good["mean_d"], 30.0)
        self.assertTrue(good["market_scout_gate"]["passes"])

        # 4. Regression in error recurrence, manual intervention, or withdrawn flag -> REJECT_NEGATIVE_GAIN
        for bad_override in (
            {"error_recurrence_new": 0.5},
            {"manual_resumes_new": 2},
            {"withdrawn": True},
            {"quality_degraded": True},
            {"loss_old": 70.0, "loss_new": 95.0},
        ):
            bad_pair = self._full_verified_pair("bad", base_task, 20_000, **bad_override)
            res = vle.evaluate_non_overlapping_windows_and_gain([bad_pair], objects_dir=self.obj_dir)
            self.assertEqual(res["verdict"], "REJECT_NEGATIVE_GAIN", msg=str(bad_override))
            self.assertFalse(res["l4_accepted"])

        # 5. Incomparable cohort (model downgrade) -> REJECT_INCOMPARABLE
        incomp = vle.evaluate_non_overlapping_windows_and_gain([{
            **self._full_verified_pair("m", base_task, 30_000),
            "task_b": {**p1["task_b"], "model_signature": "cheaper-model"},
        }], objects_dir=self.obj_dir)
        self.assertEqual(incomp["verdict"], "REJECT_INCOMPARABLE")

    def test_a04_and_a05_ledger_frozen_methods_and_quality_analysis(self):
        base_ms = 1_798_300_000_000
        # Build two synthetic frozen method samples in ledger
        s1_hash = _write_obj(self.obj_dir, {
            "method": "meth-1", "version": "1", "signature": "sig-1", "criterion": "crit-1",
            "input": "inp-1", "observation": "obs-1", "question": "q1", "view": "v1",
            "start": 1000, "end": 2000, "cutoff": 2000, "stance": "adopt", "qualified": True,
            "negative": False, "identity": {"roots": ["r-a"]},
        })
        s2_hash = _write_obj(self.obj_dir, {
            "method": "meth-1", "version": "1", "signature": "sig-1", "criterion": "crit-1",
            "input": "inp-2", "observation": "obs-2", "question": "q2", "view": "v2",
            "start": 3000, "end": 4000, "cutoff": 4000, "stance": "adopt", "qualified": True,
            "negative": False, "identity": {"roots": ["r-b"]},
        })
        mandate = {
            "id": "m-a04",
            "owner": 1,
            "updated": base_ms + 20_000,
            "revisions": [{"version": 3, "at": base_ms}],
            "work": [
                {"id": "w1", "revision": 3, "state": "done"},
                {"id": "w2", "revision": 3, "state": "done"},
                {"id": "w2-child", "parent": "w2", "stage": "evidence", "revision": 3, "state": "done"},
            ],
            "views": [
                {
                    "id": "v1", "work": "w1", "at": base_ms, "revision": 3, "action": "wait",
                    "claim": "Wait for breakout", "invalidation": "Close below 49000",
                    "next": {"kind": "scan", "reason": "Keep watching"},
                    "outcome": {"status": "MARKET_ONLY", "findings": [{"state": "MARKET_ONLY", "observations": 1, "marketChange": 0.001}]},
                    "uses": [],
                },
                {
                    "id": "v2", "work": "w2", "at": base_ms + 5000, "revision": 3, "action": "wait",
                    "claim": "Revised", "invalidation": "Close above 50000",
                    "next": {"kind": "condition", "rule": {"metric": "close"}},
                    "assessments": [{"ref": "v1", "reason": "无实际成交且窗口短，仅有一个观察"}],
                    "uses": [
                        {"ref": "k1", "use": "adopt", "reason": "Reuse"},
                        {"ref": "k2", "use": "reject", "reason": "Regime changed"},
                    ],
                },
            ],
            "receipts": [
                {"id": "hm-inc", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "inconclusive", "ref": "v1", "at": base_ms + 5000},
                {"id": "hm-ref", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "refuted", "ref": "v1", "at": base_ms + 5000},
                {"id": "fm1", "work": "w1", "kind": "event", "action": "冻结研究方法", "status": "frozen", "result": s1_hash, "at": 2_500_000},
                {"id": "fm2", "work": "w2", "kind": "event", "action": "冻结研究方法", "status": "frozen", "result": s2_hash, "at": 4_500_000},
            ],
            "knowledge": [
                {"id": "k1", "at": base_ms, "state": "committed", "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
                {"id": "k2", "at": base_ms, "state": "committed", "view": "v1", "evidence": {"domain": "shared", "work": "w1"}},
            ],
            "studies": [],
        }
        fm = vle.verify_frozen_methods_from_ledger(mandate, self.obj_dir)
        self.assertEqual(fm["verified_samples"], 2)
        self.assertEqual(fm["independent_pair_count"], 1)

        qa = vle.analyze_historical_quality(mandate, self.obj_dir, base_ms + 60_000)
        self.assertEqual(qa["inconclusive_analysis"]["primary_sum"], 1)
        self.assertEqual(qa["inconclusive_analysis"]["primary_counts"]["评估机制问题"], 1)
        self.assertEqual(qa["refuted_analysis"]["total"], 1)
        self.assertEqual(qa["refuted_analysis"]["outcome_counts"]["识别错误"], 1)
        self.assertEqual(qa["citation_analysis"]["distinct_items"], 2)
        self.assertEqual(qa["citation_analysis"]["edge_label_counts"]["正确拒用"], 1)
        self.assertEqual(qa["citation_analysis"]["edge_label_counts"]["重复调查"], 1)
        self.assertEqual(qa["citation_analysis"]["pit_future_edges"], 0)

    def test_a07_data_change_guard_and_no_overlap_double_count(self):
        base_ms = 1_798_300_000_000
        s1 = _write_obj(self.obj_dir, {
            "as_of": 1000,
            "portfolio": {"balance_observed_at": 999, "venue_reported_equity": "100", "blockers": []},
            "instruments": [{"product": {"id": "BTC"}, "data": {"bars": [{"c": 1}], "book": [{"b": 1}], "derivatives": [], "news": [{"id": 1}], "factors": [], "signals": []}}],
        })
        s2 = _write_obj(self.obj_dir, {
            "as_of": 1200,
            "portfolio": {"balance_observed_at": 1199, "venue_reported_equity": "101", "blockers": []},
            "instruments": [{"product": {"id": "BTC"}, "data": {"bars": [{"c": 1}], "book": [{"b": 2}], "derivatives": [], "news": [{"id": 1}], "factors": [], "signals": []}}],
        })
        ev_dup = _write_obj(self.obj_dir, {
            "as_of": 1000,
            "instruments": [{"product": {"id": "BTC"}, "data": {"bars": [{"c": 1}]}}],
        })
        mandate = {
            "id": "m-a07",
            "owner": 1,
            "revisions": [{"version": 3, "at": base_ms}],
            "work": [
                {"id": "w1", "revision": 3, "state": "blocked", "trigger": "scan"},
                {"id": "w2", "revision": 3, "state": "done", "trigger": "attention", "event": "attention:3:q1"},
            ],
            "receipts": [
                {"id": "ts1", "work": "w1", "kind": "tool", "action": "snapshot", "status": "returned", "result": s1, "at": base_ms + 100},
                {"id": "ts2", "work": "w2", "kind": "tool", "action": "snapshot", "status": "returned", "result": s2, "at": base_ms + 200},
                {"id": "ev1", "work": "w1", "kind": "tool", "action": "evidence", "status": "returned", "result": ev_dup, "at": base_ms + 300},
                {"id": "m1", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 400, "elapsedMs": 100},
                {"id": "m2", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "m1", "status": "received", "at": base_ms + 600, "elapsedMs": 100},
                {"id": "m3", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 800, "elapsedMs": 100},
            ],
            "views": [],
            "knowledge": [],
            "studies": [],
        }
        usage = {
            "m1": {"investment": {"mandate": "m-a07", "work": "w1", "receipt": "m1"}, "input": 1000, "output": 0, "usageStatus": "complete", "at": base_ms + 500},
            "m2": {"investment": {"mandate": "m-a07", "work": "w1", "receipt": "m2"}, "input": 2000, "output": 0, "usageStatus": "complete", "at": base_ms + 700},
            "m3": {"investment": {"mandate": "m-a07", "work": "w2", "receipt": "m3"}, "input": 3000, "output": 0, "usageStatus": "complete", "at": base_ms + 900},
        }
        res = vle.analyze_100x_optimization(mandate, self.obj_dir, usage, base_ms, base_ms + 10_000)
        # Changed book/capital MUST NOT be counted as duplicate
        self.assertEqual(res["data_change_guards"]["changed_market_snapshots_not_dup"], 1)
        self.assertEqual(res["data_change_guards"]["dup_market_snapshots"], 0)
        self.assertEqual(res["data_change_guards"]["dup_capital_reads"], 0)
        self.assertEqual(res["data_change_guards"]["dup_evidence_same_as_of"], 1)
        self.assertEqual(res["data_change_guards"]["dup_news_reads"], 1)
        # No overlap double counting
        self.assertTrue(res["overlap_audit"]["union_le_total"])
        self.assertEqual(res["overlap_audit"]["overlap_correction_and_blocked"], 2000)
        b = res["bounds"]
        self.assertLessEqual(b["conservative_floor"]["avoidable_tokens"], b["reasonable_estimate"]["avoidable_tokens"])
        self.assertLessEqual(b["reasonable_estimate"]["avoidable_tokens"], b["theoretical_ceiling"]["avoidable_tokens"])


if __name__ == "__main__":
    unittest.main()
