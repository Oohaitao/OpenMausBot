"""Pure-function unit tests for the independent read-only L4 evidence verifier.

Never creates fake SQLite mandate databases or skips tests to fake passes.
Real-ledger read-only verification is executed explicitly via CLI against the
production mandate path.
"""
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from scripts import verify_l4_evidence as vle



class TestFrozenReview(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires the committed ledger")
    def test_registered_monitor_decisions_match_their_reuse_and_replacement(self):
        db = Path(os.environ["OMB_L4_AUDIT_DB"])
        m = vle.load_mandate_readonly(db)
        before = vle._parse_iso_ms("2026-12-31T10:25:00Z")
        from scripts import l4_decisions

        def read(key):
            return vle._read_verified_object(db.parent / "objects", key)[0]

        for number in (441, 442, 445, 446, 447, 448, 449, 450, 451, 452, 454):
            view = m["views"][number - 1]
            work = next(w for w in m["work"] if w["id"] == view["work"])
            rows = [r for r in m["receipts"] if r["work"] == work["id"] and r["at"] < before]
            scope = vle.provenance.mandate_scope(m)
            self.assertTrue(l4_decisions._decision(m, work, view, rows, before, read, scope))
            replacement = next((w for w in m["work"] if w.get("original") == view["id"] and w.get("wake")), None)
            transition = next(r for r in m["receipts"] if
                              (number != 442 and r in rows and r["status"] == "reused") or
                              (number == 442 and r["status"] == "cancelled" and r["at"] == replacement["at"]))
            self.assertFalse(l4_decisions._decision(dict(m, receipts=m["receipts"] + [transition]),
                                                    work, view, rows, before, read, scope))
        at = vle._parse_iso_ms("2026-12-31T10:08:00Z")
        trial = vle.l4_trials.audit(m, read, vle._parse_iso_ms("2026-12-30T20:00:00Z"), at)
        self.assertEqual((trial["compared"], trial["failed"], trial["pending"]), (15, 8, 1))

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires the committed ledger")
    def test_historical_problems_retain_revision_and_negative_methods_cannot_disappear(self):
        db = Path(os.environ["OMB_L4_AUDIT_DB"])
        results = vle.verify_l4_evidence(mandate_db=db, objects_dir=db.parent / "objects",
                                         usage_jsonl=[db.parent.parent / "usage/2026-12.jsonl"],
                                         from_utc="2026-12-20T00:00:00Z", until_utc="2026-12-29T00:00:00Z")
        cost = results["accounting"]
        self.assertEqual(cost["counts"]["distinct_original_problems"], 311)
        self.assertEqual(cost["counts"]["judged_original_problems"], 281)
        # Later-source children and withdrawn recall aliases cannot prove the original decision.
        self.assertEqual(cost["business_outcomes"]["verified"], 125)
        programs = results["frozen_methods_audit"]["programs"]
        self.assertEqual({k: v for k, v in programs.items() if k != "digest"},
                         dict(total=43, bound=43, datasets=43, results=41, verified=41))
        comparisons = results["frozen_methods_audit"]["comparisons"]
        self.assertEqual({k: v for k, v in comparisons.items() if k != "digest"},
                         dict(total=52, policy=52, inputs=52, groups=52, windows=52, reports=52, verified=49, settled=48,
                              notDue=0, beyondHead=0))
        research = results["frozen_methods_audit"]["research"]
        self.assertEqual({k: v for k, v in research.items() if k != "digest"},
                         dict(total=77, verified=73, paperLinked=55, unrooted=10, cancelled=2, frozen=43,
                              assignedMethods=43, paperMethods=40, unavailablePrior=2, eligibleSources=3))
        trials = results["frozen_methods_audit"]["trials"]
        self.assertEqual(trials["candidates"], 413)
        self.assertEqual(trials["unregistered"], 413)
        self.assertEqual(trials["compared"], 0)
        self.assertFalse(trials["complete"])
        self.assertEqual(results["method_gain_evaluation"]["verdict"], "REJECT_INCOMPARABLE")
        self.assertFalse(results["method_gain_evaluation"]["l4_accepted"])

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires original model inputs")
    def test_preinference_projection_and_completion_guard(self):
        db = Path(os.environ["OMB_L4_AUDIT_DB"])
        m = vle.load_mandate_readonly(db)
        t = vle.l4_trials

        def original(key):
            return vle._read_verified_object(db.parent / "objects", key)[0]

        # Exercise the sequence checker on a pure projection. Do not append a receipt to any ledger.
        work = {w["id"]: w for w in m["work"]}
        tested = 0
        for seal in m["receipts"]:
            if seal.get("action") != t.FREEZE or seal.get("status") != "frozen":
                continue
            w = work[seal["work"]]
            calls = [r for r in m["receipts"] if r["work"] == w["id"] and t._model(r)]
            if not calls or not calls[0].get("identityVersion") or not t._candidate(w):
                continue
            request = original(calls[0]["input"])
            packet = json.loads(request["messages"][1]["content"])
            if not packet.get("liveMode") or packet.get("evidenceDomain") is not None:
                continue
            agent = next(r["profile"]["agent"] for r in m["revisions"] if r["version"] == w["revision"])
            calls = [dict(r, agent=agent) for r in calls]
            first = calls[0]
            obs = original(w["snapshot"])
            request["messages"][1]["content"] = json.dumps(dict(packet, evidenceDomain="live"))
            first["input"] = vle._proof_hash(request)
            plan = t.plan(m, w, obs, first, request)
            mark = dict(at=first["at"], work=w["id"], action=t.LABEL, kind="event", status="registered",
                        input=first["input"], ref=w["snapshot"], result=vle._proof_hash(plan))

            def read(key):
                if key == mark["result"]:
                    return plan
                return request if key == first["input"] else original(key)

            def check(rows):
                return t._status(m, w, rows, read, 2**53 - 1)[0]

            self.assertEqual(check([mark, *calls, seal]), "compared")
            self.assertEqual(check([mark, *calls]), "pending")
            self.assertEqual(check([*calls, mark, seal]), "invalid")
            self.assertEqual(check([dict(mark, at=first["at"] + 1), *calls, seal]), "invalid")
            self.assertEqual(check([mark, *calls, dict(first, actualModel="other"), seal]), "failed")
            self.assertEqual(check([mark, *calls, dict(first, elapsedMs=-1), seal]), "failed")
            self.assertEqual(check([mark, *calls, dict(first, status="requested"), seal]), "failed")
            with self.assertRaises(ValueError):
                t.plan(m, w, obs, first, dict(request, reasoningEffort="different"))
            tested += 1
        self.assertGreater(tested, 0)

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires original research requests")
    def test_assignment_depends_on_the_actual_scope_source_and_model_turn(self):
        db = Path(os.environ["OMB_L4_AUDIT_DB"])
        m = vle.load_mandate_readonly(db)
        work = {w["id"]: w for w in m["work"]}
        turns = 0

        def read(key):
            return vle._read_verified_object(db.parent / "objects", key)[0]

        for frozen in m["receipts"]:
            if frozen.get("action") != vle._FROZEN_METHOD_ACTION:
                continue
            w, job = work[frozen["work"]], work[frozen["ref"]]
            if job["id"] == w.get("researchQuestion", {}).get("ref"):
                continue
            turns += 1
            model, packet, _ = vle.provenance._assignment(m, w, job["at"], read, first=False)
            self.assertTrue(vle.provenance._tool_question(m, w, job, read, first=False))
            if job["inputs"].get("source"):
                self.assertFalse(vle.provenance._source_matches(m, w, job, model, dict(packet, access={"sources": []}), read))
                self.assertFalse(vle.provenance._source_matches(m, w, job, dict(model, originals={}), packet, read))

            def changed(key):
                value = read(key)
                if key == model["input"]:
                    value["model"] = "other"
                return value

            with self.assertRaises(ValueError):
                vle.provenance._assignment(m, w, job["at"], changed, first=False)
        self.assertEqual(turns, 8)

    def test_recall_restrictions_follow_document_revision_fact_and_derived_lesson(self):
        scope = vle.provenance.recall_scope(
            [{"id": "w", "retiredRecall": [{"ref": "first", "key": "doc", "revision": "a", "invalid": "withdrawn"}],
              "recall": {"items": [
                  {"ref": "pinned", "external": {"kind": "document", "slug": "doc", "revision": "a"}},
                  {"ref": "new", "external": {"kind": "document", "slug": "doc", "revision": "b"}},
                  {"ref": "alias", "remote": "10", "external": {"kind": "fact"}},
                  {"ref": "private", "remote": "10"}]}}],
            [{"id": "next", "evidence": {"parents": ["lesson"]}},
             {"id": "lesson", "evidence": {"sources": ["alias"]}}],
            [{"id": "gone", "withdrawn": 1, "work": "hidden"}], [{"slug": "fact/10"}])
        self.assertTrue(all(scope.denied(k) for k in ("gone", "hidden", "pinned", "alias", "lesson", "next", "fact:10")))
        self.assertFalse(any(scope.denied(k) for k in ("new", "private", "w")))
        self.assertTrue(scope.suppressed({"recallSources": [{"key": "doc", "revision": "a", "ref": "other"}]}))
        self.assertFalse(scope.suppressed({"recallSources": [{"key": "doc", "revision": "b", "ref": "other"}]}))

    def test_unpaired_negative_or_declined_method_prevents_gain(self):
        for key, expected in (("negative_receipts", "REJECT_NEGATIVE_GAIN"),
                              ("rejected_receipts", "REJECT_INCOMPARABLE")):
            result = vle.evaluate_non_overlapping_windows_and_gain([], ledger_audit={key: 1})
            self.assertFalse(result["l4_accepted"])
            self.assertEqual(result["verdict"], expected)


    def test_all_point_in_time_edges_require_positive_untruncated_timestamps(self):
        def checks(row, name="derivatives", *, cutoff=10, **extra):
            issues = []
            inst = dict(data={name: [row]}, **extra)
            vle._audit_snapshot_pit({"instruments": [inst], "as_of": cutoff}, "snapshot", issues, [])
            return [i["check"] for i in issues]

        point = {"t": 9.1, "available_at": 9.3}
        for name in ("derivatives", "book", "news", "signals", "newSeries"):
            self.assertEqual(checks(point, name), [])
            for row in (dict(point, t=9.31), dict(point, available_at=10.1),
                        dict(point, flow_available_at=9.01), dict(point, t=True), None,
                        {"available_at": 9.3}, {"t": 9}, dict(point, t=0)):
                self.assertTrue(checks(row, name), name)
        for cutoff in (None, 0, float("nan"), True):
            self.assertTrue(checks(point, cutoff=cutoff))
        self.assertTrue(checks(point, "bars"))
        self.assertTrue(checks(point, "factors"))
        self.assertTrue(checks(dict(point, t=9.5, close_at=9.0)))
        self.assertTrue(checks(dict(point, close_at=9.1, taker_sell_volume=0), "bars"))
        self.assertTrue(checks(dict(point, close_at=9.2, flow_available_at=9.19), "bars"))
        self.assertTrue(checks(point, fx={}))
        self.assertTrue(checks(point, study_costs={"as_of": 10.1}))

    def test_json_numeric_boundaries_follow_original_comparison_encoding(self):
        encode = vle.l4_comparisons._dump
        self.assertEqual(encode([-0.0, 1.0, 1e-7, 1e-6, 1.234e-5, 1e20, 1e21]),
                         "[0,1,1e-7,0.000001,0.00001234,100000000000000000000,1e+21]")
        self.assertEqual(encode({"b": [True, None], "a": "例"}), '{"b":[true,null],"a":"例"}')
        for n in (float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                encode(n)

    def test_first_eligible_tool_owns_question_and_text_cannot_override_calls(self):
        first = {"name": "program", "arguments": '{"question":" A ","code":"1"}'}
        second = {"name": "program", "arguments": '{"question":"B","code":"2"}'}
        delegated = {"name": "delegate", "arguments": '{"question":"delegate"}'}
        report = '{"kind":"report","researchQuestion":"other"}'
        answer = dict(toolCalls=[delegated, first, second], text=report)
        self.assertEqual(vle.provenance.first_job(answer)["question"], "A")
        self.assertIsNone(vle.provenance.text_action(answer))
        self.assertEqual(vle.provenance.text_action(dict(text="```json\n" + report + "\n```"))["kind"], "report")
        text_job = dict(text='{"kind":"parallel","jobs":[{"kind":"study","question":" Q "}]}')
        self.assertEqual(vle.provenance.first_job(text_job)["question"], "Q")
        self.assertIsNone(vle.provenance.first_job(dict(toolCalls=[first, first])))
        self.assertEqual(vle.provenance.unique_index([{"id": 1}, {"id": 1}, {"id": 2}]), {2: {"id": 2}})

    def test_tool_chain_allows_only_matching_interrupted_and_reused_receipts(self):
        tool = {"status": "returned", "action": "program", "at": 20,
                "elapsedMs": 5, "input": "in", "result": "out"}
        interrupted = {"status": "interrupted", "at": 10, "input": "in"}
        reused = {"status": "reused", "action": "program", "at": 30,
                  "input": "in", "result": "out"}
        self.assertTrue(vle.provenance._valid_tool_chain(
            [interrupted, tool, reused], tool, "program", 40))
        self.assertFalse(vle.provenance._valid_tool_chain(
            [tool, dict(interrupted, at=21)], tool, "program", 40))
        self.assertFalse(vle.provenance._valid_tool_chain(
            [tool, {k: v for k, v in interrupted.items() if k != "at"}], tool, "program", 40))
        self.assertFalse(vle.provenance._valid_tool_chain(
            [tool, dict(reused, result="other")], tool, "program", 40))

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires the committed ledger")
    def test_effective_problems_use_original_assessments_not_memory_receipt_counts(self):
        db = Path(os.environ["OMB_L4_AUDIT_DB"])
        result = vle.verify_l4_evidence(mandate_db=db, objects_dir=db.parent / "objects",
                                        usage_jsonl=[db.parent.parent / "usage/2026-12.jsonl"],
                                        from_utc="2026-12-28T05:48:02.000Z", until_utc="2026-12-28T14:23:58.914Z")
        inventory = result["historical_inventory"]
        self.assertEqual(inventory["evaluations_total"], 241)
        self.assertEqual(inventory.get("assessments_by_result"), dict(supported=116, refuted=32, inconclusive=142))
        accounting = result["accounting"]
        self.assertEqual(accounting["counts"]["verified_effective_original_problems"], 22)
        self.assertEqual(accounting.get("business_outcomes", {}).get("verified"), 15)
        self.assertTrue(vle._is_sha256(accounting["business_outcomes"]["digest"]))

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires the committed ledger")
    def test_real_business_activity_excludes_passive_events_and_preserves_unknown_time(self):
        path = Path(os.environ["OMB_L4_AUDIT_DB"])
        m = vle.load_mandate_readonly(path)
        low = vle._parse_iso_ms("2026-12-28T05:48:02.000Z")
        high = vle._parse_iso_ms("2026-12-28T14:23:58.914Z")
        self.assertTrue(callable(getattr(vle, "audit_business_tools", None)))
        data = vle.audit_business_tools(m, path.parent / "objects", low, high)
        self.assertEqual(data, dict(receipts=249, active=220, passive=5, local=24, dispatches=3, confirmed=3,
                                    tripped=1, reconciled=1, rejected=1, failures=0, unverified=0,
                                    measured=217, measuredMs=343727, unmeasured=3, totalMs=None))

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "requires the committed ledger")
    def test_committed_questions_have_a_unique_pre_freeze_original(self):
        path = Path(os.environ["OMB_L4_AUDIT_DB"])
        root = path.parent / "objects"
        m = vle.load_mandate_readonly(path)
        low = vle._parse_iso_ms("2026-12-28T05:48:02.000Z")
        high = vle._parse_iso_ms("2026-12-28T14:23:58.914Z")
        pit = vle.audit_evidence_integrity_and_pit(m, root, low, high)
        self.assertEqual((pit["digest_valid"], pit["pit_violation_count"]), (1098, 1))
        self.assertEqual(pit["pit_violations"][0]["check"], "derivatives_time_after_available")
        works = {w["id"]: w for w in m["work"]}
        views = {v["id"]: v for v in m["views"]}
        questions = {q["id"]: q for q in m["questions"]}
        revisions = {r["version"]: r for r in m["revisions"]}
        counts = {}
        for r in m["receipts"]:
            if r["action"] not in (vle._FROZEN_METHOD_ACTION, vle._FROZEN_COMPARISON_ACTION) or not low <= r["at"] < high:
                continue
            w = works[r["work"]]
            sample, err = vle._read_verified_object(root, r["result"])
            self.assertIsNone(err)
            identity = sample["identity"] if "identity" in sample else sample["freeze"]["task"]

            def verify(work=w, ledger=m, frozen=identity, qs=questions, revs=revisions):
                return vle._verify_identity_against_work(frozen, ledger, work, views, qs, revs, root)

            self.assertEqual(verify(), [])
            rq = w.get("researchQuestion", {})
            key = rq.get("source", "initial")
            counts[key] = counts.get(key, 0) + 1
            if counts[key] > 1:
                continue
            for patch in ({"revision": -1}, {"topic": "other"}, {"event": ""}, {"manualRetry": True},
                          {"once": True}, {"parent": "other"}, {"observationOnly": True}, {"at": w["at"] + 0.1}):
                self.assertTrue(verify(dict(w, **patch)))
            self.assertTrue(verify(qs={}))
            self.assertTrue(verify(revs={}))
            self.assertTrue(verify(qs={w["question"]: dict(questions[w["question"]], mergedInto="other")}))
            self.assertTrue(verify(ledger=dict(m, receipts=m["receipts"] + [{"work": w["id"], "kind": "input"}])))
            for table, record in (("work", w), ("revisions", revisions[w["revision"]]),
                                  ("questions", questions[w["question"]]), ("views", views[w["original"]])):
                self.assertTrue(verify(ledger=dict(m, **{table: [record, *m[table]]})))
            if not rq:
                continue
            # A mutually consistent edit of the stored field and hash is not an original.
            self.assertTrue(verify(dict(w, researchQuestion=dict(rq, text="other")),
                                   frozen=dict(identity, question=vle._proof_hash("other"))))
            self.assertTrue(verify(dict(w, researchQuestion=dict(rq, ref="other"))))
            if key == "tool":
                job = works[rq["ref"]]
                self.assertTrue(verify(ledger=dict(m, work=m["work"] + [job])))
                tool = next(t for t in m["receipts"] if t.get("work") == job["id"] and t["kind"] == "tool")
                self.assertTrue(verify(ledger=dict(m, receipts=m["receipts"] + [tool])))
                for patch in ({"input": "0" * 64}, {"status": "failed"}, {"at": w["finished"] + 1}):
                    self.assertTrue(verify(ledger=dict(m, receipts=[
                        dict(t, **patch) if t is tool else t for t in m["receipts"]])))
        self.assertEqual(counts, {"tool": 55, "report": 1, "initial": 1})

    def test_ranked_window_excludes_self_and_breaks_no_ties(self):
        self.assertEqual(vle.order_counts([11, 8, 8, 1], 8), (1, 1, 1))
        self.assertEqual(vle.order_counts([11, 8, 8, 1], 11), (3, 0, 0))
        self.assertEqual(vle.order_counts([11, 8, 8, 1], 1), (0, 0, 3))

    def test_no_retroactive_lookup_freeze_and_no_post_answer_tools(self):
        self.assertTrue(vle.valid_reflection("retained", True, 10, 30, 40, [("model", 11, 29)], 3))
        self.assertTrue(vle.valid_reflection("skipped", True, 10, None, 40, [("model", 11, 29)], 3))
        self.assertFalse(vle.valid_reflection("retained", False, 10, 30, 40, [("model", 11, 29)], 3))
        self.assertFalse(vle.valid_reflection("retained", True, 10, 25, 40, [("model", 11, 29)], 3))
        self.assertFalse(vle.valid_reflection("retained", True, 10, 30, 40, [("read", 11, 29)], 3))
        self.assertFalse(vle.valid_reflection("retained", True, 10, 30, 40, [("model", 11, 29)], 7))
        self.assertFalse(vle.valid_reflection("retained", True, 10, 30, 40, [], 3))

    def test_independent_bar_range_requires_real_spacing_and_valid_dates(self):
        self.assertEqual(vle.study_window([90, 60, 30], 30), (0, 90))
        self.assertIsNone(vle.study_window([30, 90], 30))
        self.assertIsNone(vle.study_window([30, 30], 30))
        self.assertIsNone(vle.study_window([], 30))
        self.assertFalse(vle.utc_matches(10**25, "invalid"))
        self.assertFalse(vle.utc_matches(None, "invalid"))
        self.assertTrue(vle.utc_matches(1798355704, "2026-12-27T07:15:04.000Z"))

    def test_independent_returns_account_for_entry_delay_and_flat_signals(self):
        self.assertEqual(vle.study_sign("momentum", 90, 100), 1)
        self.assertEqual(vle.study_sign("reversal", 100, 90), 1)
        self.assertEqual(vle.study_sign("momentum", 90, 90), 0)
        self.assertEqual(vle.study_sign("drift", 100, 90), 1)

    def test_study_ranges_do_not_overlap_training_or_cross_the_cutoff(self):
        self.assertTrue(vle.valid_holdout_ranges([[50, 60], [60, 70]], 40, 70, 2))
        self.assertFalse(vle.valid_holdout_ranges([[40, 50]], 40, 70, 1))
        self.assertFalse(vle.valid_holdout_ranges([[50, 60], [55, 70]], 40, 70, 2))
        self.assertFalse(vle.valid_holdout_ranges([[50, 80]], 40, 70, 1))
        self.assertFalse(vle.valid_holdout_ranges([[50, 60]], 40, 70, 2))

    def test_review_claim_requires_due_evidence_and_a_disposition(self):
        cites = [{"ref": "prior", "use": "cite"}, {"ref": "reviewResult", "use": "adopt"}]
        assessment = dict(result="refuted", revision="b"*64)
        self.assertTrue(vle.valid_review_report(assessment, cites, "wait", True))
        self.assertFalse(vle.valid_review_report(assessment, cites, "wait", False))
        self.assertFalse(vle.valid_review_report(assessment, cites[:1], "wait", True))
        self.assertFalse(vle.valid_review_report(dict(result="refuted"), cites, "wait", True))
        self.assertFalse(vle.valid_review_report(dict(result="supported"), cites, "unresolved", False))
        pending = dict(result="inconclusive", gap="immature")
        self.assertTrue(vle.valid_review_report(pending, cites[:1], "unresolved", False))
        self.assertFalse(vle.valid_review_report(pending, cites, "unresolved", False))
        self.assertFalse(vle.valid_review_report(pending, cites[:1], "hold", False))


def _write_obj(obj_dir: Path, payload: dict) -> str:
    """Write a content-addressed JSON object matching JS JSON.stringify + SHA-256."""
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    digest = hashlib.sha256(raw).hexdigest()
    (obj_dir / digest).write_bytes(raw)
    return digest


def _make_identity(mandate: dict, w: dict, q_text: str, *, origin=None, topic=None, roots_override=None, scope_override=None) -> dict:
    rev = next(r for r in mandate["revisions"] if r["version"] == w["revision"])
    profile = rev["profile"]
    scope = scope_override if scope_override is not None else vle._proof_hash(
        [mandate["owner"], profile["agent"], mandate["domain"], profile["market"]["pool"], w["revision"]]
    )
    if roots_override is not None:
        roots = roots_override
    else:
        raw_roots = {x for x in [w.get("question"), w.get("topic"), *(w.get("anchors") or [])] if x}
        roots = sorted(vle._proof_hash([mandate["id"], r]) for r in raw_roots)
    ident = {
        "scope": scope,
        "work": w["id"],
        "roots": roots,
        "question": vle._proof_hash(vle._clean_query(q_text)),
        "event": vle._proof_hash(w["event"]),
        "started": w["at"],
        "mandate": mandate["id"],
    }
    if origin is not None:
        ident["origin"] = origin
    if topic is not None:
        ident["topic"] = topic
    return ident


def _make_c05_bundle(
    obj_dir: Path,
    mandate: dict,
    *,
    tag: str,
    start_sec: int,
    end_sec: int,
    cutoff_sec: int,
    work_at_ms: int,
    freeze_at_ms: int,
    parent_q_id: str,
    parent_q_text: str,
    job_task: str,
    criterion: str = "study_net_positive_n10_psr095_v1",
    stage: str = "research",
    stance: str = "adopt",
    qualified: bool = True,
    negative: bool = False,
    status: str = "frozen",
    method_hash: str = "meth-hash-1",
    version: str = "1",
    signature: str = "sig-1",
    topic: str | None = None,
    origin_work: str | None = None,
    origin_view: str | None = None,
    scope_override: str | None = None,
    roots_override: list[str] | None = None,
    view_corrections: list[dict] | None = None,
    dataset_key: str | None = None,
    tamper_job_artifact: bool = False,
):
    w_id = f"w-{tag}"
    j_id = f"j-{tag}"
    v_id = f"v-{tag}"
    ds_key = dataset_key or f"ds-{tag}"
    obs_hash = _write_obj(obj_dir, {
        "id": f"obs-{tag}",
        "as_of": cutoff_sec,
        "scope": {"pool": "p1", "interval": 900, "products": ["BTCUSDT"], "required": ["bars"]},
        "instruments": [{"product": {"id": "BTCUSDT"}, "data": {"bars": [{"t": start_sec, "close_at": end_sec, "available_at": end_sec}]}}],
    })
    if stage == "research":
        job_payload = {
            "product": {"id": "BTCUSDT"},
            "interval": 900,
            "horizon_bars": 4,
            "method": method_hash,
            "method_version": version,
            "input": ds_key,
            "work": j_id,
            "parent": w_id,
            "fee_bps_per_side": 5.0,
            "slippage_bps_per_side": 2.0,
            "cost_evidence": {"as_of": cutoff_sec, "fee_source": "binance_um", "slippage_source": "book_est"},
            "holdout": {"n": 12, "psr": 0.97, "after_fee_slippage": -0.01 if negative else 0.02},
            "sample_bounds": [start_sec, end_sec],
            "holdout_ranges": [[start_sec, end_sec]],
            "unknowns": ["FUNDING_SETTLEMENT_NOT_INCLUDED"],
            "at": work_at_ms + 1000,
        }
    else:
        job_payload = {
            "version": f"program/{version}",
            "code_hash": method_hash,
            "dataset_hash": ds_key,
            "result_hash": f"res-{tag}",
            "status": "COMPLETED",
            "runtime": {"py": "3.12"},
            "input": f"obs-{tag}",
            "as_of": cutoff_sec,
            "result": {"ok": 1},
            "nonfinite_values": 0,
            "independent_validation": False,
        }
    job_hash = _write_obj(obj_dir, job_payload)
    if tamper_job_artifact:
        (obj_dir / job_hash).write_text('{"tampered":true}', encoding="utf-8")

    uses = [{"ref": j_id, "use": stance, "reason": "Verified evidence"}]
    view_obj = {
        "id": v_id,
        "work": w_id,
        "at": work_at_ms + 5000,
        "revision": 3,
        "action": "wait",
        "snapshot": obs_hash,
        "uses": uses,
        "counter": "Price may reverse sharply",
        "invalidation": "Close below support",
    }
    if view_corrections:
        view_obj["corrections"] = view_corrections
    rep_hash = _write_obj(obj_dir, view_obj)

    w_obj = {
        "id": w_id,
        "revision": 3,
        "state": "done",
        "trigger": "scan",
        "event": f"scan:{tag}",
        "task": parent_q_text,
        "question": parent_q_id,
        "at": work_at_ms,
        "finished": work_at_ms + 6000,
        "artifact": rep_hash,
        "snapshot": obs_hash,
    }
    if topic:
        w_obj["topic"] = topic
    if origin_view:
        w_obj["original"] = origin_view
    j_obj = {
        "id": j_id,
        "parent": w_id,
        "revision": 3,
        "stage": stage,
        "state": "done",
        "task": job_task,
        "at": work_at_ms + 500,
        "finished": work_at_ms + 4000,
        "artifact": job_hash,
        "snapshot": obs_hash,
    }
    q_obj = {"id": parent_q_id, "text": parent_q_text}
    ident = _make_identity(
        mandate, w_obj, parent_q_text,
        origin=origin_work, topic=topic,
        roots_override=roots_override, scope_override=scope_override,
    )
    sample = {
        "rule": "same_method_distinct_input_v1",
        "method": method_hash,
        "version": version,
        "signature": signature,
        "criterion": criterion,
        "input": ds_key,
        "result": job_hash,
        "start": start_sec,
        "end": end_sec,
        "cutoff": cutoff_sec,
        "qualified": qualified,
        "negative": negative,
        "stance": stance,
        "work": w_id,
        "job": j_id,
        "question": vle._proof_hash(vle._clean_query(job_task)),
        "view": v_id,
        "report": rep_hash,
        "observation": obs_hash,
        "artifact": job_hash,
        "counter": vle._proof_hash(view_obj["counter"]),
        "invalidation": vle._proof_hash(view_obj["invalidation"]),
        "reason": vle._proof_hash("Verified evidence"),
        "identity": ident,
    }
    sample_hash = _write_obj(obj_dir, sample)
    receipt_obj = {
        "id": f"fm-{tag}",
        "work": w_id,
        "kind": "event",
        "action": "冻结研究方法",
        "status": status,
        "ref": j_id,
        "input": job_hash,
        "result": sample_hash,
        "at": freeze_at_ms,
    }
    mandate["questions"].append(q_obj)
    mandate["work"].extend([w_obj, j_obj])
    mandate["views"].append(view_obj)
    mandate["receipts"].append(receipt_obj)
    return {"work": w_obj, "job": j_obj, "view": view_obj, "receipt": receipt_obj, "sample": sample}


class TestVerifyL4Evidence(unittest.TestCase):
    def test_volume_at_a_named_close_never_uses_an_older_roll_or_a_missing_slot(self):
        bars = [dict(t=i * 900, close_at=(i + 1) * 900, available_at=(i + 1) * 900 + 6,
                     source="binance", quote_unit="USDT", v=i + 1) for i in range(21)]
        close = 21 * 900
        self.assertIsNone(vle.volume_at_close(bars, 900, close, close + 2))
        measured = vle.volume_at_close(bars, 900, close, close + 6)
        self.assertAlmostEqual(measured["ratio"], 21 / 20)
        self.assertAlmostEqual(measured["mean_ratio"], 2)
        self.assertIsNone(vle.volume_at_close(bars[:-2]+bars[-1:], 900, close, close+6))
        self.assertIsNone(vle.volume_at_close(bars+bars[-1:], 900, close, close+6))
        self.assertIsNone(vle.volume_at_close(bars[1:], 900, close, close+6)["mean_ratio"])
        for changes in ({"source": "other"}, {"quote_unit":"USD"}, {"v":0}, {"v":float("nan")}):
            broken = [*bars[:-2], {**bars[-2], **changes}, bars[-1]]
            self.assertIsNone(vle.volume_at_close(broken, 900, close, close+6))

    def test_manual_receipts_are_separate_and_unknown_costs_are_not_zero(self):
        t = vle._parse_iso_ms("2026-12-01T00:00:00Z")
        record = dict(id="read", at=t - 500, endedAt=t + 1, kind="model",
                      status="failed", usage=dict(input=12, output=4, cachedInput=5))
        d = dict(origin="manual_drill", mandate="owned", rootWork="a", runId="x", revision=3)
        row = dict(drill=dict(d, receipt="read"), turnId="read", input=12, output=4,
                   cachedInput=5, outcome=dict(status="error"), usageStatus="complete",
                   endedAt="2026-12-01T00:00:00Z", costUsd=0.25, costSource="estimated")
        runs = [dict(d, receipts=[record])]
        totals = vle.drill_spend("owned", runs, [row, dict(row)], t, t + 200)
        self.assertEqual(totals["requests"], 1)
        self.assertEqual(totals["duplicates"], 1)
        self.assertEqual(totals["unknownCost"], 1)
        self.assertEqual(totals["reportedMicros"], 0)
        self.assertEqual(totals["estimatedMicros"], 250000)
        self.assertEqual(totals["failed"], 1)
        self.assertEqual(totals["conflicts"], 0)
        self.assertEqual(vle.drill_spend("owned", runs, [row], t - 1000, t)["requests"], 0)
        self.assertEqual(vle.drill_spend("owned", runs, [], t, t + 200)["unmatched"], 1)
        for conflict in [dict(row, investment=dict(mandate="owned", receipt="read")),
                         dict(row, drill=dict(row["drill"], rootWork="b")), dict(row, turnId="other")]:
            bad = vle.drill_spend("owned", runs, [conflict], t, t + 200)
            self.assertEqual((bad["conflicts"], bad["unattributedTokens"]), (1, 16))

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.obj_dir = Path(self.tmp.name) / "objects"
        self.obj_dir.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def _base_mandate(self, mid: str = "m-1", base_ms: int = 1_798_300_000_000) -> dict:
        return {
            "id": mid,
            "owner": 1,
            "domain": "investment",
            "updated": base_ms + 90_000,
            "revisions": [{
                "version": 3,
                "at": base_ms,
                "profile": {"agent": "inv-lead", "market": {"pool": "p1"}},
            }],
            "questions": [],
            "work": [],
            "receipts": [],
            "views": [],
            "knowledge": [],
            "studies": [],
        }

    def test_latest_receipt_sql_and_usage_no_overwrite(self):
        self.assertIn("WHERE version <= ?", vle._LATEST_RECEIPT_SQL)

        samples = [
            # Exact turn duplicate with conflicting input -> first wins, conflict recorded
            {"instanceId": "i1", "turnId": "t1", "investment": {"mandate": "m-1", "work": "w1", "receipt": "r1"}, "input": 100, "output": 10, "at": 1000},
            {"instanceId": "i1", "turnId": "t1", "investment": {"mandate": "m-1", "work": "w1", "receipt": "r1"}, "input": 999, "output": 99, "at": 1000},
            # Distinct second turn sharing the same receipt -> both retained!
            {"instanceId": "i1", "turnId": "t2", "investment": {"mandate": "m-1", "work": "w1", "receipt": "r1"}, "input": 200, "output": 20, "at": 2000},
            # Missing receipt inside investment -> conflict
            {"investment": {"mandate": "m-1", "work": "w1"}, "input": 10, "output": 1, "at": 3000},
        ]
        idx, stats = vle.index_usage_samples(samples)
        self.assertEqual(len(idx["r1"]), 2)
        self.assertEqual(idx["r1"][0]["input"], 100)  # never overwritten by 999
        self.assertEqual(idx["r1"][1]["input"], 200)
        self.assertEqual(stats["exact_turn_duplicates"], 1)
        self.assertEqual(stats["multi_turn_receipt_links"], 1)
        self.assertEqual(stats["usage_conflicts"], 2)

    def test_accounting_dedupe_lineage_delivery_and_contamination(self):
        base_ms = 1_798_300_000_000
        good_snap = _write_obj(
            self.obj_dir,
            {
                "as_of": 1000,
                "instruments": [{
                    "data": {"bars": [{"close_at": 900, "available_at": 950}]},
                    "fx": {"observed_at": 980},
                    "study_costs": {"as_of": 990, "feeBps": 5, "slippageBps": 2, "realized": False},
                }],
            },
        )
        bad_hash = "a" * 64
        (self.obj_dir / bad_hash).write_text("tampered", encoding="utf-8")
        pit_bad = _write_obj(
            self.obj_dir,
            {"as_of": 1000, "instruments": [{"data": {"bars": [{"close_at": 900, "available_at": 1050}]}}]},
        )
        contam_obj = _write_obj(
            self.obj_dir,
            {"retrospective": True, "later_evidence": {"id": "later-1"}, "independent_validation": False},
        )

        mandate = self._base_mandate(base_ms=base_ms)
        mandate["work"] = [
            {"id": "w1", "revision": 3, "state": "blocked", "trigger": "scan", "question": "q1"},
            {"id": "w2", "revision": 3, "state": "done", "trigger": "attention", "event": "attention:3:q1", "finished": base_ms + 150_000},
            {"id": "w3", "revision": 3, "state": "running", "trigger": "scan", "question": "q3"},
        ]
        mandate["receipts"] = [
            {"id": "r1", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1000, "elapsedMs": 1025, "request": "req-1", "input": good_snap},
            {"id": "r1-dup", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1500, "elapsedMs": 500, "request": "req-1"},
            {"id": "r2", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "r1", "status": "received", "at": base_ms + 3000, "elapsedMs": 1020, "request": "req-2", "input": bad_hash},
            {"id": "eb1", "work": "w1", "kind": "event", "status": "blocked", "action": "判断未通过校验", "at": base_ms + 4000, "diagnosis": {"code": "reference"}, "input": pit_bad},
            {"id": "ec1", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 1/2 · reference", "at": base_ms + 2500, "diagnosis": {"code": "reference"}},
            {"id": "ea1", "work": "w2", "kind": "event", "status": "attention", "action": "原问题停滞", "ref": "eb1", "at": base_ms + 5000},
            {"id": "r3", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 6000, "elapsedMs": 1030, "request": "req-3", "result": contam_obj},
            {"id": "r4", "work": "w3", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 7000, "elapsedMs": 500, "request": "req-4"},
            # Valid delivery chain vs duplicate delivery
            {"id": "msg-1p", "work": "w2", "kind": "message", "action": "Telegram", "ref": "v1", "status": "pending", "channel": "tg", "message": "hello", "at": base_ms + 9100},
            {"id": "msg-1s", "work": "w2", "kind": "message", "action": "Telegram", "ref": "v1", "status": "sent", "channel": "tg", "message": "hello", "at": base_ms + 9200},
            {"id": "msg-2a", "work": "w3", "kind": "message", "action": "Telegram", "ref": "v3", "status": "sent", "channel": "tg", "message": "x", "at": base_ms + 9300},
            {"id": "msg-2b", "work": "w3", "kind": "message", "action": "Telegram", "ref": "v3", "status": "sent", "channel": "tg", "message": "x", "at": base_ms + 9400},
            # Memory evaluations
            {"id": "hm1", "work": "w1", "kind": "memory", "action": "核对原假设", "status": "inconclusive", "at": base_ms + 7000},
            {"id": "hm2", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "refuted", "at": base_ms + 8000},
        ]
        mandate["views"] = [
            {
                "id": "v1", "work": "w2", "at": base_ms + 9000, "action": "wait",
                "uses": [{"ref": "k1"}, {"ref": "k-rev"}],
                "corrections": [{"effect": "changed", "at": 1001}],
                "outcome": {"status": "MARKET_ONLY", "findings": [{"state": "MARKET_ONLY", "actualFill": None}]},
            },
            {"id": "v-wd", "work": "w2", "at": base_ms + 9500, "action": "wait", "withdrawn": True, "uses": []},
        ]
        mandate["knowledge"] = [
            {"id": "k1", "at": base_ms, "state": "committed", "evidence": {"layer": "MEDIUM_TERM", "work": "w1"}},
            {"id": "k-rev", "at": base_ms, "state": "committed", "reviewRequired": "proof-x", "evidence": {"layer": "MEDIUM_TERM", "work": "w1"}},
        ]

        usage_idx, _ = vle.index_usage_samples([
            {"investment": {"mandate": "m-1", "work": "w1", "receipt": "r1"}, "input": 1000, "output": 100, "cachedInput": None, "costUsd": None, "usageStatus": "complete", "startedAt": vle._format_utc(base_ms + 1025), "endedAt": vle._format_utc(base_ms + 2025), "promptBytes": {"sections": {"tools": 2468}}},
            {"investment": {"mandate": "m-1", "work": "w1", "receipt": "r2"}, "input": 1200, "output": 200, "cachedInput": 900, "costUsd": 0.05, "costSource": "reported", "usageStatus": "complete", "startedAt": vle._format_utc(base_ms + 3020), "endedAt": vle._format_utc(base_ms + 4020), "promptBytes": {"sections": {"tools": 2468}}},
            {"investment": {"mandate": "m-1", "work": "w2", "receipt": "r3"}, "input": 800, "output": 100, "cachedInput": None, "costUsd": None, "usageStatus": "complete", "startedAt": vle._format_utc(base_ms + 6030), "endedAt": vle._format_utc(base_ms + 7030), "promptBytes": {"sections": {"tools": 6641}}},
            {"investment": {"mandate": "m-1", "work": "w3", "receipt": "r4"}, "input": 500, "output": 50, "cachedInput": None, "costUsd": None, "usageStatus": "complete", "at": base_ms + 7500},
            {"investment": {"mandate": "m-1", "work": "w1", "receipt": "orphan-r"}, "input": 10, "output": 5, "usageStatus": "complete", "at": base_ms + 8000},
        ])

        acc = vle.recompute_window_accounting(mandate, usage_idx, base_ms, base_ms + 100_000)
        self.assertEqual(acc["total"]["requests"], 4)
        self.assertEqual(acc["total"]["tokens"], 1100 + 1400 + 900 + 550)
        self.assertEqual(acc["cost_dimensions"]["receipt_elapsed_ms"], 1025 + 1020 + 1030 + 500)
        self.assertEqual(acc["cost_dimensions"]["provider_elapsed_ms"], 1000 + 1000 + 1000 + 500)
        self.assertEqual(acc["cost_dimensions"]["elapsed_delta_ms"], 75)
        self.assertEqual(acc["counts"]["duplicate_request_keys"], 1)
        self.assertEqual(acc["counts"]["orphan_usage_in_window"], 1)
        self.assertEqual(acc["counts"]["cross_window_works"], ["w2"])  # w2.finished >= until_ms
        self.assertEqual(acc["counts"]["unfinished_works"], ["w3"])
        self.assertEqual(acc["counts"]["delivery_audit"], {"sent": 1, "silent": 0, "unconfirmed": 0, "duplicate": 1})
        self.assertEqual(acc["breakdown"]["correction_total_tokens"], 1400)
        self.assertEqual(acc["breakdown"]["blocked_work"]["tokens"], 2500)
        self.assertEqual(acc["breakdown"]["overlap_correction_and_blocked"]["tokens"], 1400)
        self.assertEqual(acc["breakdown"]["attention"]["tokens"], 900)
        self.assertEqual(acc["ratios"]["subsequent_total_requests"], 1)
        self.assertEqual(acc["ratios"]["subsequent_reported_requests"], 1)
        self.assertEqual(acc["ratios"]["subsequent_missing_cache_requests"], 0)
        self.assertEqual(acc["ratios"]["subsequent_cache_hits"], 1)
        self.assertEqual(acc["ratios"]["subsequent_cached_input"], 900)
        self.assertEqual(acc["ratios"]["subsequent_reported_input"], 1200)
        self.assertEqual(acc["ratios"]["subsequent_all_input"], 1200)
        self.assertEqual(acc["counts"]["judged_original_problems"], 1)
        self.assertEqual(acc["counts"]["verified_effective_original_problems"], 0)  # w2 crosses window & lacks assessedAt
        self.assertEqual(acc["counts"]["unverified_judged_original_problems"], 1)
        self.assertIsNone(acc["ratios"]["tokens_per_effective_problem"])
        self.assertEqual(acc["cost_dimensions"]["known_usd"], 0.05)
        self.assertEqual(acc["cost_dimensions"]["estimated_cost_requests"], 0)
        self.assertTrue(vle._usage_entries_conflict({"costUsd":0.1,"costSource":"estimated"},
                                                   {"costUsd":0.1,"costSource":"reported"}))
        self.assertTrue(acc["tool_bytes_constancy"]["w1"]["constant"])

        # Delivery chain helper checks
        self.assertEqual(vle._delivery_status([]), "none")
        self.assertEqual(
            vle._delivery_status([
                {"kind": "message", "status": "sent", "work": "w", "ref": "v", "action": "tg", "channel": "c", "message": "m", "at": 1},
                {"kind": "message", "status": "sending", "work": "w", "ref": "v", "action": "tg", "channel": "c", "message": "m", "at": 2},
            ]),
            "unconfirmed",
        )

        rec = vle.recompute_error_recurrence(mandate, base_ms, base_ms + 100_000)
        self.assertEqual(rec["by_code"]["reference"]["events"], 2)
        self.assertEqual(rec["by_code"]["reference"]["repeat_events"], 1)

        inv = vle.recompute_historical_inventory(mandate, base_ms + 100_000)
        self.assertEqual(inv["evaluations_by_status"], {"inconclusive": 1, "refuted": 1})
        self.assertEqual(inv["knowledge_cross_work_cited_committed"], 2)

        pit = vle.audit_evidence_integrity_and_pit(mandate, self.obj_dir, base_ms, base_ms + 100_000)
        self.assertEqual(pit["digest_valid"], 3)
        self.assertEqual(pit["digest_mismatched"], 1)
        self.assertEqual(pit["pit_violation_count"], 1)
        self.assertEqual(pit["pit_violations"][0]["check"], "bar_available_after_as_of")
        c = pit["contamination"]
        self.assertEqual(c["withdrawn_views_in_window"], 1)
        self.assertEqual(c["views_with_changed_corrections"], 1)
        self.assertEqual(c["retrospective_objects"], 1)
        self.assertEqual(c["later_evidence_objects"], 1)
        self.assertEqual(c["non_independent_validation_objects"], 1)
        self.assertEqual(c["withdrawn_or_review_required_knowledge_cited"], 1)

    def _make_bound_ledger(self, *, until_ms: int | None = None):
        """Build 4 independent C05 research samples -> 2 disjoint ledger-verified pairs."""
        m = self._base_mandate("m-bound")
        _make_c05_bundle(self.obj_dir, m, tag="p1a", start_sec=1000, end_sec=2000, cutoff_sec=2000, work_at_ms=2_000_000, freeze_at_ms=2_010_000, parent_q_id="q1a", parent_q_text="Regime alpha one", job_task="Job 1a")
        _make_c05_bundle(self.obj_dir, m, tag="p1b", start_sec=3000, end_sec=4000, cutoff_sec=4000, work_at_ms=4_000_000, freeze_at_ms=4_010_000, parent_q_id="q1b", parent_q_text="Regime beta two", job_task="Job 1b")
        _make_c05_bundle(self.obj_dir, m, tag="p2a", start_sec=5000, end_sec=6000, cutoff_sec=6000, work_at_ms=6_000_000, freeze_at_ms=6_010_000, parent_q_id="q2a", parent_q_text="Regime gamma three", job_task="Job 2a")
        _make_c05_bundle(self.obj_dir, m, tag="p2b", start_sec=7000, end_sec=8000, cutoff_sec=8000, work_at_ms=8_000_000, freeze_at_ms=8_010_000, parent_q_id="q2b", parent_q_text="Regime delta four", job_task="Job 2b")
        audit = vle.verify_frozen_methods_from_ledger(m, self.obj_dir, until_ms=until_ms)
        supp = {
            "quality_verified": True, "risk_verified": True, "quality_degraded": False, "risk_degraded": False,
            "full_cost_verified": True, "unknown_usage_a": 0, "unknown_usage_b": 0,
            "error_recurrence_old": 0.2, "error_recurrence_new": 0.1,
            "manual_resumes_old": 1, "manual_resumes_new": 0,
            "loss_old": 100.0, "loss_new": 70.0,
        }
        pairs = [{**lp, **supp} for lp in audit["gate_candidates"]]
        return m, audit, pairs

    def _full_verified_pair(self, pair_id, base_task, offset_ms=0, **overrides):
        freeze_digest = _write_obj(self.obj_dir, {"pair": pair_id, "method": "m1"})
        pair = {
            "id": pair_id, "method_id": "m1", "method_version": "v1",
            "freeze_at_ms": 2000 + offset_ms, "freeze_digest": freeze_digest, "freeze_receipt_id": f"fr-{pair_id}",
            "later_receipt_id": f"lr-{pair_id}", "fee_bps": 5.0, "slippage_bps": 2.0, "cost_basis": "binance_um",
            "evidence_digest_verified": True, "pit_violation_count": 0,
            "quality_verified": True, "risk_verified": True, "quality_degraded": False, "risk_degraded": False,
            "full_cost_verified": True, "unknown_usage_a": 0, "unknown_usage_b": 0,
            "error_recurrence_old": 0.2, "error_recurrence_new": 0.1,
            "manual_resumes_old": 1, "manual_resumes_new": 0,
            "withdrawn": False, "superseded": False, "review_required": False,
            "loss_old": 100.0, "loss_new": 70.0,
            "task_a": {**base_task, "problem_id": f"pa-{pair_id}", "root_id": f"ra-{pair_id}", "input_digest": f"ia-{pair_id}", "observation_digest": f"oa-{pair_id}", "is_attention_child": False, "window_start_ms": offset_ms, "window_end_ms": 1000 + offset_ms, "cutoff_ms": 1000 + offset_ms},
            "task_b": {**base_task, "problem_id": f"pb-{pair_id}", "root_id": f"rb-{pair_id}", "input_digest": f"ib-{pair_id}", "observation_digest": f"ob-{pair_id}", "is_attention_child": False, "window_start_ms": 2000 + offset_ms, "window_end_ms": 3000 + offset_ms, "started_at_ms": 2500 + offset_ms},
        }
        pair.update(overrides)
        return pair

    def test_matching_method_and_cost_are_one_independent_trial(self):
        _, audit, methods = self._make_bound_ledger()
        costs = []
        for i, method in enumerate(audit["gate_candidates"]):
            cost = {k: v for k, v in method.items() if k not in ("fee_bps", "slippage_bps", "cost_basis")}
            cost.update(id=f"cost-{i}", source="c06_frozen_comparison", method_id=vle.l4_trials.LOSS_VERSION,
                        policy_verified=True, method_version="cost-v1",
                        freeze_receipt_id=f"cost-a-{i}", later_receipt_id=f"cost-b-{i}",
                        freeze_digest=vle._proof_hash(["a", i]), later_freeze_digest=vle._proof_hash(["b", i]))
            for key in ("task_a", "task_b"):
                start = method[key]["started_at_ms"]
                cost[key] = {**method[key], "group": "g", "input_digest": f"cost-{key}-{i}",
                             "window_start_ms": start, "window_end_ms": start + 400_000}
            costs.append(cost)

        digest = vle._proof_hash(sorted(c[k] for c in costs for k in ("freeze_digest", "later_freeze_digest")))
        registration = dict(complete=True, compared=4, comparisonDigest=digest)

        checks = dict(total=4, policy=4, inputs=4, groups=4, windows=4, reports=4, verified=4, settled=4)

        def evaluate(rows, trials=registration, comparisons=checks):
            evidence = dict(gate_candidates=rows, trials=trials, comparisons=comparisons,
                            frozen_comparisons=dict(verified=4, digest=digest))
            return vle.evaluate_non_overlapping_windows_and_gain(rows, ledger_audit=evidence, require_joint=True)

        rows = [costs[1], *methods, costs[0]]
        for field in checks:
            veto = evaluate(rows, comparisons=dict(checks, **{field: 3}))
            self.assertFalse(veto["l4_accepted"])
            self.assertEqual(veto["reason"], "unverified_comparison_or_settlement")
        for incomplete in (None, dict(registration, complete=False), dict(registration, compared=3),
                           dict(registration, comparisonDigest=vle._proof_hash(["other"]))):
            veto = evaluate(rows, incomplete)
            self.assertFalse(veto["l4_accepted"])
            self.assertEqual(veto["reason"], "missing_or_unmatched_prospective_registration")
        mixed = dict(gate_candidates=rows, trials=registration, frozen_comparisons=dict(verified=4, digest=digest),
                     research=dict(frozen=4, eligibleSources=3))
        self.assertEqual(vle.evaluate_non_overlapping_windows_and_gain(rows, ledger_audit=mixed)["reason"],
                         "unverified_or_mixed_method_source")
        result = evaluate(rows)
        self.assertTrue(result["l4_accepted"], result["reason"])
        self.assertEqual(result["valid_verified_pairs"], 2)
        self.assertEqual(result["d_values"], [30, 30])
        self.assertEqual([p["comparison_id"] for p in result["pairs"]], ["cost-0", "cost-1"])
        self.assertEqual(result["duplicate_or_reused_pairs"], 0)
        self.assertFalse(evaluate(rows + [costs[0]])["l4_accepted"])
        self.assertFalse(evaluate(rows[:-1])["l4_accepted"])
        for patch in ({"task_b": costs[1]["task_b"]}, {"pit_violation_count": None},
                      {"later_freeze_digest": costs[0]["freeze_digest"]}, {"method_id": "other"},
                      {"withdrawn": True}, {"ledger_verified": False}, {"loss_new": 90}, {"policy_verified": False},
                      {"task_b": {**costs[0]["task_b"], "window_start_ms": 1}}):
            self.assertFalse(evaluate([*rows[:-1], {**costs[0], **patch}])["l4_accepted"], patch)
        missing = [{**m, "fee_bps": None} for m in methods]
        self.assertFalse(evaluate(missing + costs)["l4_accepted"])

    def test_a05_strict_12_dimension_l4_gate_and_math_separation(self):
        self.assertEqual(vle.evaluate_non_overlapping_windows_and_gain()["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(vle.evaluate_non_overlapping_windows_and_gain()["market_scout_gate"]["status"], "NOT_APPLICABLE")

        base_task = {
            "owner": 1, "agent": "chief", "policy": "obs", "pool": "p1", "trigger": "scan",
            "once": False, "observation_only": True, "research_mode": "std",
            "interval": 900, "lookback": 48, "fee_bps": 5, "slippage_bps": 2,
            "products": ["BTCUSDT"], "include": ["bars"], "required": ["bars"],
            "model_signature": "gpt-6.3-astra:high",
        }

        # 1. Bare {loss_old, loss_new} & forged full-True external JSON CANNOT pass without ledger binding
        p_ext1 = self._full_verified_pair("ext1", base_task, 0)
        p_ext2 = self._full_verified_pair("ext2", base_task, 10_000)
        ext_only = vle.evaluate_non_overlapping_windows_and_gain([p_ext1, p_ext2])
        self.assertTrue(ext_only["math_gain"]["positive"])
        self.assertFalse(ext_only["l4_accepted"])
        self.assertEqual(ext_only["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(ext_only["reason"], "unbound_external_math_reference_only")
        forged = vle.evaluate_non_overlapping_windows_and_gain([p_ext1, p_ext2], ledger_audit={"gate_candidates": []})
        self.assertFalse(forged["l4_accepted"])
        self.assertEqual(forged["unbound_pairs"], 2)
        self.assertEqual(forged["valid_verified_pairs"], 0)

        # 2. Empty cohort {} -> REJECT_INCOMPARABLE
        empty_coh = vle.evaluate_non_overlapping_windows_and_gain([{"id": "e1", "task_a": {}, "task_b": {}, "loss_old": 10, "loss_new": 5}])
        self.assertEqual(empty_coh["verdict"], "REJECT_INCOMPARABLE")

        # 3. Real ledger-bound non-Scout L4 pass (2 disjoint pairs; Scout is NOT_APPLICABLE)
        _m, audit, pairs = self._make_bound_ledger()
        self.assertEqual(len(pairs), 2)
        single = vle.evaluate_non_overlapping_windows_and_gain([pairs[0]], ledger_audit=audit, objects_dir=self.obj_dir)
        self.assertEqual(single["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(single["valid_verified_pairs"], 1)
        self.assertEqual(single["reason"], "insufficient_sample_size")

        good = vle.evaluate_non_overlapping_windows_and_gain(pairs, ledger_audit=audit, objects_dir=self.obj_dir)
        self.assertEqual(good["verdict"], "VALIDATED_POSITIVE_GAIN")
        self.assertTrue(good["l4_accepted"])
        self.assertEqual(good["market_scout_gate"]["status"], "NOT_APPLICABLE")
        self.assertIsNone(good["scout_expansion_allowed"])

        # 4. Duplicate pair CANNOT inflate valid_verified_pairs from 1 to 2
        dup = vle.evaluate_non_overlapping_windows_and_gain([pairs[0], pairs[0]], ledger_audit=audit, objects_dir=self.obj_dir)
        self.assertEqual(dup["valid_verified_pairs"], 1)
        self.assertEqual(dup["duplicate_or_reused_pairs"], 1)
        self.assertFalse(dup["l4_accepted"])

        # 5. Equal freeze_at == b.started_at_ms MUST fail strict `<`
        eq_audit = {"gate_candidates": [{
            **audit["gate_candidates"][0],
            "freeze_at_ms": 4_000_000,
            "task_b": {**audit["gate_candidates"][0]["task_b"], "window_start_ms": 4_000_000, "started_at_ms": 4_000_000},
        }]}
        eq_res = vle.evaluate_non_overlapping_windows_and_gain([{**pairs[0], "freeze_at_ms": 4_000_000}], ledger_audit=eq_audit, objects_dir=self.obj_dir)
        self.assertFalse(eq_res["l4_accepted"])
        self.assertEqual(eq_res["pairs"][0]["checks"]["non_overlapping_window"], "FAIL")

        # 6. Regression, expiry, withdrawal, contamination -> REJECT_NEGATIVE_GAIN
        for bad_override in (
            {"error_recurrence_new": 0.5},
            {"manual_resumes_new": 2},
            {"withdrawn": True},
            {"expired": True},
            {"expires_at_ms": 3_000_000},
            {"retrospective": True},
            {"later_evidence": {"id": "x"}},
            {"independent_validation": False},
            {"view_corrected": True},
            {"quality_degraded": True},
            {"loss_old": 70.0, "loss_new": 95.0},
        ):
            res = vle.evaluate_non_overlapping_windows_and_gain([{**pairs[0], **bad_override}], ledger_audit=audit, objects_dir=self.obj_dir)
            self.assertEqual(res["verdict"], "REJECT_NEGATIVE_GAIN", msg=str(bad_override))
            self.assertFalse(res["l4_accepted"])

        # 7. Scout expansion separation: blocks ONLY when Scout is involved
        scout_pending = vle.evaluate_non_overlapping_windows_and_gain(pairs, ledger_audit=audit, scout_expansion=True, objects_dir=self.obj_dir)
        self.assertEqual(scout_pending["verdict"], "PENDING_OBSERVATION")
        self.assertEqual(scout_pending["market_scout_gate"]["status"], "PENDING_OBSERVATION")
        self.assertFalse(scout_pending["scout_expansion_allowed"])

        scout_miss = vle.evaluate_non_overlapping_windows_and_gain(
            pairs, ledger_audit=audit, objects_dir=self.obj_dir,
            market_scout={"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "scans": 5, "critical_events": 3, "missed_critical_events": 1},
        )
        self.assertFalse(scout_miss["l4_accepted"])
        self.assertEqual(scout_miss["market_scout_gate"]["status"], "REJECT")

        scout_ok = vle.evaluate_non_overlapping_windows_and_gain(
            pairs, ledger_audit=audit, objects_dir=self.obj_dir,
            market_scout={"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "scans": 5, "critical_events": 3, "missed_critical_events": 0},
        )
        self.assertEqual(scout_ok["verdict"], "VALIDATED_POSITIVE_GAIN")
        self.assertTrue(scout_ok["scout_expansion_allowed"])

    def test_until_ms_and_disjoint_pairing_and_mandate_expiry(self):
        # 1. until_ms blocks future freeze receipts from polluting historical windows
        m, _audit, _pairs = self._make_bound_ledger()
        cut_audit = vle.verify_frozen_methods_from_ledger(m, self.obj_dir, until_ms=5_000_000)
        self.assertEqual(cut_audit["frozen_receipts_total"], 2)  # p2a/p2b excluded!
        self.assertEqual(cut_audit["independent_pair_count"], 1)

        # 2. 3 samples (s1, s2, s3) yield ONLY 1 disjoint pair without replacement (NOT 3!)
        m3 = self._base_mandate("m-three")
        for tag, s_sec, w_ms, q_txt in (
            ("s1", 1000, 2_000_000, "Three sample one"),
            ("s2", 3000, 4_000_000, "Three sample two"),
            ("s3", 5000, 6_000_000, "Three sample three"),
        ):
            _make_c05_bundle(self.obj_dir, m3, tag=tag, start_sec=s_sec, end_sec=s_sec + 1000, cutoff_sec=s_sec + 1000, work_at_ms=w_ms, freeze_at_ms=w_ms + 10_000, parent_q_id=f"q-{tag}", parent_q_text=q_txt, job_task=f"Job {tag}")
        self.assertEqual(vle.verify_frozen_methods_from_ledger(m3, self.obj_dir)["independent_pair_count"], 1)

        # 3. Expired mandate revision (profile.until <= freeze_at) is rejected
        m_exp = self._base_mandate("m-exp")
        m_exp["revisions"][0]["profile"]["until"] = 2_005_000
        _make_c05_bundle(self.obj_dir, m_exp, tag="e1", start_sec=1000, end_sec=2000, cutoff_sec=2000, work_at_ms=2_000_000, freeze_at_ms=2_010_000, parent_q_id="qe1", parent_q_text="Expired mandate q", job_task="Expired job")
        exp_audit = vle.verify_frozen_methods_from_ledger(m_exp, self.obj_dir)
        self.assertEqual(exp_audit["verified_samples"], 0)
        self.assertIn("mandate_revision_expired", exp_audit["invalid_samples"][0]["issues"])

    def test_market_scout_empty_sample_guard(self):
        # Empty / omitted critical_events or missed_critical_events or scans=0 MUST stay PENDING_OBSERVATION
        for spec in (
            None,
            {"s_cost": 10, "p_escalate": 0.1, "c_cost": 100},
            {"s_cost": 10, "p_escalate": 0.1, "c_cost": 100, "critical_events": 0, "missed_critical_events": 0},
            {"s_cost": 10, "p_escalate": 0.1, "c_cost": 100, "critical_events": 2},
            {"s_cost": 10, "p_escalate": 0.1, "c_cost": 100, "scans": 0, "critical_events": 2, "missed_critical_events": 0},
        ):
            out = vle._evaluate_scout_gate(spec, required=True)
            self.assertEqual(out["status"], "PENDING_OBSERVATION", msg=str(spec))
            self.assertIsNone(out["passes"], msg=str(spec))

        passed = vle._evaluate_scout_gate({"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "scans": 5, "critical_events": 3, "missed_critical_events": 0})
        self.assertEqual(passed["status"], "PASS")
        self.assertTrue(passed["passes"])

        missed = vle._evaluate_scout_gate({"s_cost": 10, "p_escalate": 0.2, "c_cost": 100, "scans": 5, "critical_events": 3, "missed_critical_events": 1})
        self.assertEqual(missed["status"], "REJECT")
        self.assertFalse(missed["passes"])

    def test_c05_frozen_method_real_format_and_identity_checks(self):
        # 1. Valid independent study_net_positive_n10_psr095_v1 pair
        m = self._base_mandate("m-c05")
        _make_c05_bundle(
            self.obj_dir, m, tag="a",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_010_000,
            parent_q_id="q-a", parent_q_text="Evaluate BTC breakout regime",
            job_task="Run research job A",
        )
        _make_c05_bundle(
            self.obj_dir, m, tag="b",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="q-b", parent_q_text="Assess ETH funding divergence",
            job_task="Run research job B",
        )
        audit = vle.verify_frozen_methods_from_ledger(m, self.obj_dir)
        self.assertEqual(audit["verified_samples"], 2)
        self.assertEqual(audit["invalid_samples"], [])
        self.assertEqual(audit["independent_pair_count"], 1)
        self.assertTrue(audit["independent_pairs"][0]["financial_return_proven"])

        # 2. Same identity.question with DIFFERENT top-level sample.question MUST NOT pair
        m_same_q = self._base_mandate("m-sameq")
        _make_c05_bundle(
            self.obj_dir, m_same_q, tag="a",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_010_000,
            parent_q_id="q-1", parent_q_text="Same underlying question!",
            job_task="Different child job text 1",
        )
        _make_c05_bundle(
            self.obj_dir, m_same_q, tag="b",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="q-2", parent_q_text="Same underlying question?",
            job_task="Different child job text 2",
        )
        self.assertEqual(vle.verify_frozen_methods_from_ledger(m_same_q, self.obj_dir)["independent_pair_count"], 0)

        # 3. Rejections: scope mismatch, origin == a.work, overlapping roots, b.started <= freeze_at,
        # cutoff*1000 > freeze_at, view correction, tampered job artifact
        m_bad = self._base_mandate("m-bad")
        bundle_a = _make_c05_bundle(
            self.obj_dir, m_bad, tag="a",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_500_000,
            parent_q_id="qa", parent_q_text="Question alpha",
            job_task="Job alpha",
        )
        # origin == a.work (not independent)
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="orig",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qo", parent_q_text="Question origin",
            job_task="Job origin", origin_work=bundle_a["work"]["id"], origin_view=bundle_a["view"]["id"],
        )
        # b.started <= freeze_at (2_400_000 <= 2_500_000) even though sample itself is valid
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="early",
            start_sec=2100, end_sec=2200, cutoff_sec=2300,
            work_at_ms=2_400_000, freeze_at_ms=2_410_000,
            parent_q_id="qe", parent_q_text="Question early",
            job_task="Job early",
        )
        # scope mismatch -> invalid sample
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="scope",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qs", parent_q_text="Question scope",
            job_task="Job scope", scope_override="wrong-scope",
        )
        # overlapping/tampered roots -> invalid sample
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="roots",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qr", parent_q_text="Question roots",
            job_task="Job roots", roots_override=["bad-root"],
        )
        # cutoff*1000 > freeze_at -> invalid sample
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="cut",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=3_900_000,
            parent_q_id="qc", parent_q_text="Question cutoff",
            job_task="Job cutoff",
        )
        # view correction with effect != "same" -> invalid sample
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="corr",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qcor", parent_q_text="Question corr",
            job_task="Job corr", view_corrections=[{"effect": "changed", "at": 4001}],
        )
        # tampered job artifact -> invalid sample
        _make_c05_bundle(
            self.obj_dir, m_bad, tag="tamp",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qt", parent_q_text="Question tamper",
            job_task="Job tamper", tamper_job_artifact=True,
        )
        bad_audit = vle.verify_frozen_methods_from_ledger(m_bad, self.obj_dir)
        # Neither `orig` nor `early` may pair with `a`!
        pairs_with_a = [pr for pr in bad_audit["independent_pairs"] if pr["earlier"] == "fm-a"]
        self.assertEqual(pairs_with_a, [])
        self.assertEqual(len(bad_audit["invalid_samples"]), 5)

        # 4. recomputable_output_only_v1 pair MUST stay PENDING_OBSERVATION in 12-dim gate
        m_prog = self._base_mandate("m-prog")
        _make_c05_bundle(
            self.obj_dir, m_prog, tag="pa",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_010_000,
            parent_q_id="qpa", parent_q_text="Program question A",
            job_task="Program job A", stage="program", criterion="recomputable_output_only_v1",
        )
        _make_c05_bundle(
            self.obj_dir, m_prog, tag="pb",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qpb", parent_q_text="Program question B",
            job_task="Program job B", stage="program", criterion="recomputable_output_only_v1",
        )
        prog_audit = vle.verify_frozen_methods_from_ledger(m_prog, self.obj_dir)
        self.assertEqual(prog_audit["independent_pair_count"], 1)
        self.assertFalse(prog_audit["independent_pairs"][0]["financial_return_proven"])
        gate_prog = vle.evaluate_non_overlapping_windows_and_gain(prog_audit["gate_candidates"], objects_dir=self.obj_dir)
        self.assertEqual(gate_prog["verdict"], "PENDING_OBSERVATION")
        self.assertFalse(gate_prog["l4_accepted"])

        # 5. Negative task-B and rejected task-B are preserved & never falsely pass
        m_neg = self._base_mandate("m-neg")
        _make_c05_bundle(
            self.obj_dir, m_neg, tag="na",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_010_000,
            parent_q_id="qna", parent_q_text="Neg question A", job_task="Neg job A",
        )
        _make_c05_bundle(
            self.obj_dir, m_neg, tag="nb",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qnb", parent_q_text="Neg question B", job_task="Neg job B",
            negative=True, qualified=False, status="negative",
        )
        neg_audit = vle.verify_frozen_methods_from_ledger(m_neg, self.obj_dir)
        self.assertEqual(neg_audit["independent_pair_count"], 1)
        self.assertTrue(neg_audit["independent_pairs"][0]["negative"])
        gate_neg = vle.evaluate_non_overlapping_windows_and_gain(neg_audit["gate_candidates"], objects_dir=self.obj_dir)
        self.assertEqual(gate_neg["verdict"], "REJECT_NEGATIVE_GAIN")
        self.assertFalse(gate_neg["l4_accepted"])

        m_rej = self._base_mandate("m-rej")
        _make_c05_bundle(
            self.obj_dir, m_rej, tag="ra",
            start_sec=1000, end_sec=2000, cutoff_sec=2000,
            work_at_ms=2_000_000, freeze_at_ms=2_010_000,
            parent_q_id="qra", parent_q_text="Rej question A", job_task="Rej job A",
        )
        _make_c05_bundle(
            self.obj_dir, m_rej, tag="rb",
            start_sec=3000, end_sec=4000, cutoff_sec=4000,
            work_at_ms=4_000_000, freeze_at_ms=4_010_000,
            parent_q_id="qrb", parent_q_text="Rej question B", job_task="Rej job B",
            stance="reject", status="rejected",
        )
        rej_audit = vle.verify_frozen_methods_from_ledger(m_rej, self.obj_dir)
        self.assertEqual(rej_audit["independent_pair_count"], 1)
        self.assertEqual(rej_audit["independent_pairs"][0]["b_stance"], "reject")
        gate_rej = vle.evaluate_non_overlapping_windows_and_gain(rej_audit["gate_candidates"], objects_dir=self.obj_dir)
        self.assertFalse(gate_rej["l4_accepted"])

    def test_c06_frozen_comparison_real_format_and_rejections(self):
        m = self._base_mandate("m-c06")
        for tag, rid, f_from, f_until, cut, w_at, f_at, settled_ms, q_txt in (
            ("c1", "samepref-1111", 1000, 2000, 1500, 1_500_000, 1_600_000, 2_100_000, "Compare window one"),
            ("c2", "samepref-2222", 3000, 4000, 3500, 3_500_000, 3_600_000, 4_100_000, "Compare window two"),
        ):
            wid, vid, qid = f"cw-{tag}", f"cv-{tag}", f"cq-{tag}"
            snap = _write_obj(self.obj_dir, {"as_of": cut, "instruments": [{"data": {"bars": [{"close_at": cut - 60, "available_at": cut - 10}]}}]})
            rep = _write_obj(self.obj_dir, {"id": vid, "work": wid})
            w = {"id": wid, "revision": 3, "state": "done", "trigger": "scan", "event": f"scan:{tag}", "question": qid, "task": q_txt, "at": w_at, "finished": w_at + 50_000, "artifact": rep, "snapshot": snap}
            v = {"id": vid, "work": wid, "at": w_at + 40_000, "snapshot": snap, "outcome": {"assessedAt": settled_ms}}
            ident = _make_identity(m, w, q_txt)
            freeze = {"policy": "pol-1-full-policy-id", "task": ident, "group": "grp-1", "input": f"inp-{tag}", "view": vid, "report": rep, "from": f_from, "until": f_until, "cutoff": cut, "required": ["bars"]}
            res_h = _write_obj(self.obj_dir, {"criteria": {"version": "cost-v1"}, "freeze": freeze})
            m["questions"].append({"id": qid, "text": q_txt})
            m["work"].append(w)
            m["views"].append(v)
            m["receipts"].append({"id": rid, "work": wid, "kind": "event", "action": "冻结独立对照口径", "status": "frozen", "ref": vid, "input": rep, "result": res_h, "at": f_at})

        # Add withdrawn view comparison -> must be rejected
        m["views"].append({"id": "cv-bad", "work": "cw-bad", "withdrawn": True, "at": 5_000_000})
        m["receipts"].append({"id": "cr-bad", "work": "cw-bad", "kind": "event", "action": "冻结独立对照口径", "status": "unverified", "ref": "cv-bad", "at": 5_000_000})

        audit = vle.verify_frozen_methods_from_ledger(m, self.obj_dir)
        fc = audit["frozen_comparisons"]
        self.assertEqual(fc["receipts_total"], 3)
        self.assertEqual(fc["verified"], 2)
        self.assertEqual(len(fc["invalid"]), 1)
        self.assertEqual(fc["paired_count"], 1)
        # Full receipt IDs & policy preserved (zero 8-char prefix collision!)
        pr = fc["pairs"][0]
        self.assertEqual(pr["earlier_receipt_id"], "samepref-1111")
        self.assertEqual(pr["later_receipt_id"], "samepref-2222")
        self.assertEqual(pr["policy"], "pol-1-full-policy-id")
        self.assertEqual(pr["pit_violation_count"], 0)
        cand = next(x for x in audit["gate_candidates"] if x["source"] == "c06_frozen_comparison")
        self.assertEqual(cand["id"], "c06-samepref-1111-samepref-2222")
        self.assertEqual(cand["pit_violation_count"], 0)

        # Missing snapshot -> pit_violation_count MUST stay None (never hardcoded 0!) -> MISSING in gate
        m_nosnap = self._base_mandate("m-c06-nosnap")
        for tag, rid, f_from, f_until, cut, w_at, f_at, settled_ms, q_txt in (
            ("n1", "ns-1111", 1000, 2000, 1500, 1_500_000, 1_600_000, 2_100_000, "No snap one"),
            ("n2", "ns-2222", 3000, 4000, 3500, 3_500_000, 3_600_000, 4_100_000, "No snap two"),
        ):
            wid, vid, qid = f"nw-{tag}", f"nv-{tag}", f"nq-{tag}"
            rep = _write_obj(self.obj_dir, {"id": vid, "work": wid})
            w = {"id": wid, "revision": 3, "state": "done", "trigger": "scan", "event": f"scan:{tag}", "question": qid, "task": q_txt, "at": w_at, "finished": w_at + 50_000, "artifact": rep}
            v = {"id": vid, "work": wid, "at": w_at + 40_000, "outcome": {"assessedAt": settled_ms}}
            ident = _make_identity(m_nosnap, w, q_txt)
            freeze = {"policy": "pol-ns", "task": ident, "group": "grp-1", "input": f"inp-{tag}", "view": vid, "report": rep, "from": f_from, "until": f_until, "cutoff": cut, "required": ["bars"]}
            res_h = _write_obj(self.obj_dir, {"criteria": {"version": "cost-v1"}, "freeze": freeze})
            m_nosnap["questions"].append({"id": qid, "text": q_txt})
            m_nosnap["work"].append(w)
            m_nosnap["views"].append(v)
            m_nosnap["receipts"].append({"id": rid, "work": wid, "kind": "event", "action": "冻结独立对照口径", "status": "frozen", "ref": vid, "input": rep, "result": res_h, "at": f_at})
        ns_audit = vle.verify_frozen_methods_from_ledger(m_nosnap, self.obj_dir)
        self.assertIsNone(ns_audit["gate_candidates"][0]["pit_violation_count"])
        ns_gate = vle.evaluate_non_overlapping_windows_and_gain(ns_audit["gate_candidates"], ledger_audit=ns_audit, objects_dir=self.obj_dir)
        self.assertEqual(ns_gate["pairs"][0]["checks"]["evidence_digest_verified"], "MISSING")
        self.assertFalse(ns_gate["l4_accepted"])

        # PiT-violating C06 snapshot -> rejected!
        m_pit = self._base_mandate("m-c06-pit")
        bad_snap = _write_obj(self.obj_dir, {"as_of": 1500, "instruments": [{"data": {"bars": [{"close_at": 1440, "available_at": 1600}]}}]})
        rep = _write_obj(self.obj_dir, {"id": "pv-1", "work": "pw-1"})
        w = {"id": "pw-1", "revision": 3, "state": "done", "trigger": "scan", "event": "scan:p1", "question": "pq-1", "task": "Bad PiT", "at": 1_500_000, "finished": 1_550_000, "artifact": rep, "snapshot": bad_snap}
        v = {"id": "pv-1", "work": "pw-1", "at": 1_540_000, "snapshot": bad_snap, "outcome": {"assessedAt": 2_100_000}}
        ident = _make_identity(m_pit, w, "Bad PiT")
        res_h = _write_obj(self.obj_dir, {"criteria": {"version": "cost-v1"}, "freeze": {"policy": "pol-p", "task": ident, "group": "grp-1", "input": "inp-p", "view": "pv-1", "report": rep, "from": 1000, "until": 2000, "cutoff": 1500, "required": ["bars"]}})
        m_pit["questions"].append({"id": "pq-1", "text": "Bad PiT"})
        m_pit["work"].append(w)
        m_pit["views"].append(v)
        m_pit["receipts"].append({"id": "pr-1", "work": "pw-1", "kind": "event", "action": "冻结独立对照口径", "status": "frozen", "ref": "pv-1", "input": rep, "result": res_h, "at": 1_600_000})
        pit_audit = vle.verify_frozen_methods_from_ledger(m_pit, self.obj_dir)
        self.assertIn("observation_pit_violation", pit_audit["frozen_comparisons"]["invalid"][0]["issues"])

    def test_full_chain_cost_includes_charged_failures_scout_cli_children_and_unknowns(self):
        m = self._base_mandate()
        wid = "sameprefix-parent"
        m["work"] = [{"id": wid, "revision": 3, "state": "done", "finished": 900},
                     {"id": "child", "parent": wid, "revision": 3, "stage": "research", "state": "done"}]
        calls = [{"status": "failed", "action": "负责人自纠"}, {"trigger": "scout", "kind": "event"},
                 {"source": "cli"}, {"work": "child"}, {}, {"status": "unknown"}]
        m["receipts"] = [{"id": str(i), "kind": "model", "work": wid, "status": "received",
                          "at": i * 100, "elapsedMs": 20, **call} for i, call in enumerate(calls, 1)]
        m["receipts"].append({"id": "in", "kind": "input", "work": wid, "at": 720})
        samples = [{"investment": {"receipt": str(i)}, "at": i * 100 + 20, "input": i, "output": 10,
                    "costUsd": 0.02, "costSource": "reported", "usageStatus": "partial" if i == 6 else "complete"} for i in range(1, 7)]
        samples[1].pop("costUsd")
        usage, _ = vle.index_usage_samples(samples)
        a = vle.recompute_window_accounting(m, usage, 0, 1000)
        self.assertEqual(a["total"]["requests"], 6)
        self.assertEqual(a["total"]["tokens"], 65)
        self.assertEqual(a["counts"]["unknown_usage"], 1)
        self.assertEqual(a["counts"]["manual_resumes"], 1)
        self.assertEqual(a["cost_dimensions"]["known_usd"], 0.10)
        self.assertEqual(a["cost_dimensions"]["unknown_cost_requests"], 1)
        samples[0]["costSource"] = "estimated"
        samples[3].pop("costSource")
        mixed, _ = vle.index_usage_samples(samples)
        dims = vle.recompute_window_accounting(m, mixed, 0, 1000)["cost_dimensions"]
        self.assertEqual(dims["estimated_usd"], 0.02)
        self.assertEqual(dims["known_usd"], 0.06)
        self.assertEqual(dims["unknown_cost_requests"], 3)
        self.assertEqual(a["cost_dimensions"]["provider_elapsed_ms"], 120)
        self.assertEqual(a["breakdown"]["correction_total_tokens"], 11)
        self.assertEqual(a["breakdown"]["failed"]["tokens"], 11)
        self.assertEqual(a["breakdown"]["scout"]["tokens"], 12)
        self.assertEqual(a["breakdown"]["cli"]["tokens"], 13)
        self.assertEqual(a["breakdown"]["auxiliary"]["tokens"], 14)
        self.assertEqual(a["ratios"]["subsequent_total_requests"], 0)
        self.assertEqual(a["by_work"][0]["tokens"], 65)

    def test_trial_costs_require_observed_costs_and_only_accept_external_downgrades(self):
        old = dict(tokens=80, usd=0.02, span=100, failures=1, tools=3, memory=1, manual=1, recurrences=1,
                   duplicates=1, unknown=0, risk=True, quality=True, scout=False, complete=True)
        new = {**old, "tokens": 40, "duplicates": 0, "manual": 0, "usd": 0.0}
        metrics = vle._trial_metrics(old, new)
        self.assertEqual((metrics["loss_old"], metrics["loss_new"]), (80, 40))
        self.assertTrue(metrics["full_cost_verified"])
        self.assertFalse(metrics["quality_degraded"])
        self.assertFalse(vle._trial_metrics(old, {**new, "duplicates": 1})["quality_degraded"])
        self.assertTrue(vle._trial_metrics(old, {**new, "duplicates": 2})["quality_degraded"])
        missing = vle._trial_metrics(old, {**new, "usd": None})
        self.assertFalse(missing["full_cost_verified"])
        self.assertIsNone(vle._trial_metrics(old, {**new, "unknown": 1})["loss_new"])
        self.assertTrue(vle._trial_metrics(old, {**new, "tools": 4})["quality_degraded"])
        self.assertTrue(vle._trial_metrics(old, {**new, "risk": False})["risk_degraded"])
        veto = vle._apply_external_limits(missing, {"full_cost_verified": True, "loss_new": 0, "risk_degraded": True})
        self.assertFalse(veto["full_cost_verified"])
        self.assertEqual(veto["loss_new"], 40)
        self.assertTrue(veto["risk_degraded"])

    def test_later_cancellation_does_not_move_a_completed_investigation_across_windows(self):
        start = 1_798_300_000_000
        m = self._base_mandate(base_ms=start)
        m["work"] = [
            dict(id="origin", revision=3, state="cancelled", finished=start+100),
            dict(id="review", revision=3, state="done", trigger="attention", finished=start+48),
        ]
        m["receipts"] = [
            dict(id="read", work="origin", kind="tool", status="returned", at=start+10),
            dict(id="block", work="origin", kind="event", status="blocked", at=start+15),
            dict(id="link", work="review", kind="event", status="attention", ref="block", at=start+21),
            dict(id="final", work="review", kind="event", status="recorded", ref="report", at=start+44),
        ]
        m["views"] = [dict(id="report", work="review", revision=3, at=start+44)]
        def crosses():
            return vle.recompute_window_accounting(m, {}, start, start+50)["counts"]["cross_window_works"]
        self.assertNotIn("origin", crosses())
        m["work"][1]["finished"] = start+50
        self.assertIn("origin", crosses())
        m["work"][1]["finished"] = start+48
        m["receipts"][2]["ref"] = "unrelated"
        self.assertIn("origin", crosses())
        m["receipts"][2]["ref"] = "block"
        m["receipts"].append(dict(id="late", work="origin", kind="tool", status="returned", at=start+51))
        self.assertIn("origin", crosses())

    def test_blocked_before_cancellation_keeps_earlier_charges_and_distinct_cache_states(self):
        start = 1_798_300_000_000
        m = self._base_mandate(base_ms=start)
        m["work"] = [
            {"id": key, "revision": 3, "state": "cancelled", "finished": start + 90}
            for key in ("work", "tool", "event")
        ]
        def call(at, tokens, cached=None):
            return {"id": str(at), "work": "work", "kind": "model", "status": "received", "at": start + at,
                    "usage": {"input": tokens, "output": 0, "cachedInput": cached}}

        m["receipts"] = [
            call(1, 10), call(20, 11, 0),
            {"id": "stop", "work": "work", "kind": "event", "status": "blocked", "at": start + 30},
            call(40, 12), call(50, 13, 5),
            {"id": "only", "work": "tool", "kind": "tool", "status": "returned", "at": start + 60},
            {"id": "cancel", "work": "event", "kind": "event", "status": "cancelled", "at": start + 65},
        ]
        partial = vle.recompute_window_accounting(m, {}, start, start + 30)
        self.assertEqual(partial["breakdown"]["blocked_work"]["tokens"], 0)
        acc = vle.recompute_window_accounting(m, {}, start + 10, start + 100)
        self.assertEqual(acc["breakdown"]["blocked_work"]["tokens"], 36)
        self.assertEqual(acc["breakdown"]["post_block"]["tokens"], 25)
        self.assertEqual(acc["breakdown"]["terminal_blocked"]["tokens"], 0)
        self.assertEqual(acc["counts"]["distinct_original_problems"], 2)
        self.assertEqual(acc["counts"]["tool_only_original_problems"], 1)
        stats = acc["ratios"]
        self.assertEqual(stats["subsequent_total_requests"], 3)
        self.assertEqual(stats["subsequent_cache_hits"], 1)
        self.assertEqual(stats["subsequent_zero_hit_requests"], 1)
        self.assertEqual(stats["subsequent_missing_cache_requests"], 1)
        m["receipts"][0]["status"] = "professional_provider_http_503"
        retry = vle.recompute_window_accounting(m, {}, start + 10, start + 100)
        self.assertEqual(retry["ratios"]["subsequent_total_requests"], 2)

    def test_c07_cache_missing_subsequent_and_verified_effective_problems(self):
        base_ms = 1_798_300_000_000
        until_ms = base_ms + 100_000
        mandate = self._base_mandate("m-c07", base_ms=base_ms)
        mandate["work"] = [
            {"id": "w-ok", "revision": 3, "state": "done", "trigger": "scan", "question": "q-ok", "finished": base_ms + 5000},
            {"id": "w-unver", "revision": 3, "state": "done", "trigger": "scan", "question": "q-unver", "finished": base_ms + 6000},
        ]
        mandate["receipts"] = [
            {"id": "m1", "work": "w-ok", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1000, "elapsedMs": 100},
            {"id": "m2", "work": "w-ok", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 2000, "elapsedMs": 100},
            {"id": "m3", "work": "w-ok", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 3000, "elapsedMs": 100},
            {"id": "s1", "work": "w-ok", "kind": "event", "status": "silent", "ref": "v-ok", "at": base_ms + 5100},
            {"id": "m4", "work": "w-unver", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 4000, "elapsedMs": 100},
        ]
        mandate["views"] = [
            # Proven effective: done + silent + settled before until_ms
            {"id": "v-ok", "work": "w-ok", "at": base_ms + 4900, "action": "wait", "reviewWindow": {"until": (base_ms + 10_000) // 1000}, "outcome": {"status": "MARKET_ONLY", "assessedAt": base_ms + 11_000, "findings": [{"state": "MARKET_ONLY"}]}},
            # Unverified: no delivery/silent, no settled outcome
            {"id": "v-unver", "work": "w-unver", "at": base_ms + 5900, "action": "wait"},
        ]
        usage, _ = vle.index_usage_samples([
            {"investment": {"mandate": "m-c07", "work": "w-ok", "receipt": "m1"}, "input": 1000, "output": 0, "cachedInput": None, "usageStatus": "complete", "at": base_ms + 1200},
            {"investment": {"mandate": "m-c07", "work": "w-ok", "receipt": "m2"}, "input": 2000, "output": 0, "cachedInput": 1000, "usageStatus": "complete", "at": base_ms + 2200},
            {"investment": {"mandate": "m-c07", "work": "w-ok", "receipt": "m3"}, "input": 3000, "output": 0, "cachedInput": None, "usageStatus": "complete", "at": base_ms + 3200},
            {"investment": {"mandate": "m-c07", "work": "w-unver", "receipt": "m4"}, "input": 1000, "output": 0, "cachedInput": None, "usageStatus": "complete", "at": base_ms + 4200},
        ])
        acc = vle.recompute_window_accounting(mandate, usage, base_ms, until_ms)
        r = acc["ratios"]
        # Subsequent requests: m2 (reported, hit) + m3 (missing!) -> total=2, reported=1, missing=1, hits=1
        self.assertEqual(r["subsequent_total_requests"], 2)
        self.assertEqual(r["subsequent_reported_requests"], 1)
        self.assertEqual(r["subsequent_missing_cache_requests"], 1)
        self.assertEqual(r["subsequent_cache_hits"], 1)
        self.assertEqual(r["subsequent_reported_input"], 2000)
        self.assertEqual(r["subsequent_all_input"], 5000)
        self.assertEqual(r["subsequent_cache_ratio"], 0.5)
        self.assertEqual(r["subsequent_cache_coverage_ratio"], 0.5)
        # Compat keys
        self.assertEqual(r["subsequent_cache_requests"], 1)
        self.assertEqual(r["subsequent_input_total"], 2000)
        # Problem denominators
        c = acc["counts"]
        self.assertEqual(c["judged_original_problems"], 2)
        self.assertEqual(c["delivered_or_silent_original_problems"], 1)
        self.assertEqual(c["settled_original_problems"], 1)
        self.assertEqual(c["verified_effective_original_problems"], 1)
        self.assertEqual(c["unverified_judged_original_problems"], 1)
        self.assertIsNone(r["tokens_per_effective_problem"])

        mandate["work"][1]["question"] = "q-ok"
        combined = vle.recompute_window_accounting(mandate, usage, base_ms, until_ms)
        self.assertEqual(combined["counts"]["verified_effective_original_problems"], 0)
        self.assertEqual(combined["counts"]["settled_original_problems"], 0)
        self.assertEqual(combined["counts"]["delivered_or_silent_original_problems"], 0)
        self.assertEqual(combined["counts"]["verified_effective_judgments"], 1)
        self.assertEqual(combined["counts"]["unsettled_judgments"], 1)
        self.assertEqual(r["tokens_per_judged_problem"], 3500)

    def test_a04_quality_analysis_no_misattribution_or_time_travel(self):
        base_ms = 1_798_300_000_000
        cutoff_ms = base_ms + 60_000
        snap_old = _write_obj(self.obj_dir, {"as_of": 1000, "instruments": []})
        snap_new = _write_obj(self.obj_dir, {"as_of": 1200, "instruments": []})
        tampered_hash = "b" * 64
        (self.obj_dir / tampered_hash).write_text('{"tampered":1}', encoding="utf-8")

        mandate = self._base_mandate("m-a04", base_ms=base_ms)
        mandate["work"] = [
            {"id": "w1", "revision": 3, "state": "done", "at": base_ms},
            # w2 has an arbitrary child evidence job on a NEW snapshot (NOT duplicate investigation!)
            {"id": "w2", "revision": 3, "state": "done", "at": base_ms + 4000},
            {"id": "w2-child", "parent": "w2", "stage": "evidence", "revision": 3, "state": "done", "at": base_ms + 4100, "snapshot": snap_new},
            # w3 has a child evidence job duplicating the EXACT SAME snapshot as k1's origin view (provable duplicate!)
            {"id": "w3", "revision": 3, "state": "done", "at": base_ms + 7000},
            {"id": "w3-child", "parent": "w3", "stage": "evidence", "revision": 3, "state": "done", "at": base_ms + 7100, "snapshot": snap_old},
            # w4 follows up via feedbackRef and revises topic with explicit fb_ref in topicHistory.refs
            {"id": "w4", "revision": 3, "state": "done", "at": base_ms + 10_000, "feedbackRef": "work/w2/view/v2/v3/v1"},
            # w5 cites k_sup_later (superseded AFTER v5.at -> must NOT leak backward!)
            {"id": "w5", "revision": 3, "state": "done", "at": base_ms + 12_000},
            # w6 cites k_sup_prior (already superseded BEFORE v6.at -> MUST be 错误复用 / 正确拒用!)
            {"id": "w6", "revision": 3, "state": "done", "at": base_ms + 25_000},
            # w7 is supported with unrelated global study (must NOT become 有效复用!)
            {"id": "w7", "revision": 3, "state": "done", "at": base_ms + 30_000},
            # w8 refutes v2 and explicitly implicates k_imp -> MUST be 错误复用!
            {"id": "w8", "revision": 3, "state": "done", "at": base_ms + 35_000},
        ]
        mandate["views"] = [
            {
                "id": "v1", "work": "w1", "at": base_ms, "revision": 3, "action": "wait",
                "snapshot": snap_old, "subjects": [{"id": "t1", "owner": 1}],
                "claim": "Wait for breakout", "invalidation": "Close below 49000",
                "next": {"kind": "scan", "reason": "Keep watching"},
                "outcome": {"status": "MARKET_ONLY", "assessedAt": base_ms + 2000, "findings": [{"state": "MARKET_ONLY", "observations": 1, "marketChange": 0.001}]},
                "uses": [],
            },
            {
                "id": "v2", "work": "w2", "at": base_ms + 5000, "revision": 3, "action": "wait",
                "subjects": [{"id": "t1", "owner": 1}],
                "claim": "Revised", "invalidation": "Close above 50000",
                "next": {"kind": "condition", "rule": {"metric": "close"}},
                "assessments": [{"ref": "v1", "reason": "无实际成交且窗口短，仅有一个观察"}],
                "uses": [
                    {"ref": "k1", "use": "adopt", "reason": "Reuse"},
                    {"ref": "k2", "use": "reject", "reason": "Uncorroborated reject"},
                    {"ref": "k-imp", "use": "adopt", "reason": "Later implicated"},
                ],
            },
            {
                "id": "v3", "work": "w3", "at": base_ms + 8000, "revision": 3, "action": "wait",
                "uses": [{"ref": "k1", "use": "adopt", "reason": "Re-fetched same snap"}],
            },
            {
                "id": "v4", "work": "w4", "at": base_ms + 11_000, "revision": 3, "action": "wait",
                "change": "Tightened hypothesis",
                "uses": [{"ref": "work/w2/view/v2/v3/v1", "use": "adopt", "reason": "Applied lesson"}],
            },
            {
                "id": "v5", "work": "w5", "at": base_ms + 13_000, "revision": 3, "action": "wait",
                "uses": [{"ref": "k-later", "use": "adopt", "reason": "Before supersede"}],
            },
            {
                "id": "v6", "work": "w6", "at": base_ms + 26_000, "revision": 3, "action": "wait",
                "uses": [
                    {"ref": "k-later", "use": "adopt", "reason": "After supersede"},
                    {"ref": "k-prior", "use": "reject", "reason": "Corroborated reject"},
                ],
            },
            {
                "id": "v7", "work": "w7", "at": base_ms + 31_000, "revision": 3, "action": "wait",
                "uses": [{"ref": "k1", "use": "adopt", "reason": "Global study exists"}],
            },
            {
                "id": "v8", "work": "w8", "at": base_ms + 36_000, "revision": 3, "action": "wait",
                "assessments": [{"ref": "v2", "refs": ["k-imp"], "reason": "k-imp failed"}],
                "uses": [],
            },
            # Post-cutoff view MUST NOT leak into cutoff_ms analysis
            {
                "id": "v-post", "work": "w1", "at": cutoff_ms + 5000, "revision": 3, "action": "wait",
                "uses": [{"ref": "k1", "use": "adopt", "reason": "Post-cutoff"}],
            },
        ]
        mandate["receipts"] = [
            {"id": "hm-inc", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "inconclusive", "ref": "v1", "result": tampered_hash, "at": base_ms + 5000},
            {"id": "hm-ref-v1", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "refuted", "ref": "v1", "at": base_ms + 5000},
            {"id": "hm-sup-v7", "work": "w7", "kind": "memory", "action": "核对原假设", "status": "supported", "ref": "v7", "at": base_ms + 32_000},
            {"id": "hm-ref-v2", "work": "w8", "kind": "memory", "action": "核对原假设", "status": "refuted", "ref": "v2", "at": base_ms + 36_000},
            # Post-cutoff refutation must NOT leak
            {"id": "hm-ref-post", "work": "w1", "kind": "memory", "action": "核对原假设", "status": "refuted", "ref": "v7", "at": cutoff_ms + 6000},
        ]
        mandate["topicHistory"] = [
            {"id": "t1", "owner": 1, "work": "w1", "version": 1, "updated": base_ms + 100, "hypothesis": "old", "reason": "init", "refs": []},
            {"id": "t1", "owner": 1, "work": "w4", "version": 2, "updated": base_ms + 11_000, "hypothesis": "new", "reason": "revised", "refs": ["work/w2/view/v2/v3/v1"]},
        ]
        mandate["knowledge"] = [
            {"id": "k1", "at": base_ms, "state": "committed", "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
            {"id": "k2", "at": base_ms, "state": "committed", "view": "v0", "evidence": {"domain": "shared", "work": "w1"}},
            {"id": "k-imp", "at": base_ms, "state": "committed", "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
            # Same-work knowledge created in w2 referencing v1 -> refuted LESSON NOTE, NOT auto-修订方法!
            {"id": "k-note", "at": base_ms + 5100, "state": "committed", "view": "v2", "evidence": {"domain": "account", "work": "w2", "method": "refuted:v1", "sources": ["v1"]}},
            # Superseded at base_ms + 20_000 (AFTER v5 at +13_000, BEFORE v6 at +26_000)
            {"id": "k-later", "at": base_ms, "state": "superseded", "supersededBy": "k-repl", "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
            {"id": "k-repl", "at": base_ms + 20_000, "state": "committed", "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
            # Already superseded at base_ms + 1000 (BEFORE v6 at +26_000)
            {"id": "k-prior", "at": base_ms, "state": "superseded", "supersededAt": base_ms + 1000, "view": "v1", "evidence": {"domain": "account", "work": "w1"}},
        ]
        # Global study exists, but MUST NOT turn unrelated citations into 有效复用!
        mandate["studies"] = [{"id": "s-global", "at": base_ms}]

        qa = vle.analyze_historical_quality(mandate, self.obj_dir, cutoff_ms)
        # Digest check verified tampered object in A04
        self.assertEqual(qa["object_integrity"]["mismatched"], 1)
        # No hardcoded note_on_42_vs_43 or 133/2468B leaks
        self.assertNotIn("note_on_42_vs_43", qa["citation_analysis"])
        self.assertNotIn("recommended_fixes_for_codex", qa)
        self.assertNotIn("133", json.dumps(qa["observed_gaps"], ensure_ascii=False))

        # Task 1: inconclusive separates provable structural facts vs text inferences
        inc = qa["inconclusive_analysis"]
        self.assertEqual(inc["primary_sum"], 1)
        self.assertIn("评估机制问题", inc["evidence_separation"]["text_inferred_counts"])
        self.assertIn("缺少时间周期", inc["evidence_separation"]["provable_structural_counts"])

        # Task 2: refuted evaluations (v1 has direct follow-up topic revision WITH fb_ref -> 修订方法;
        # v2 has NO knowledge/revision -> 无法证明; neither leaks post-cutoff hm-ref-post)
        ref = qa["refuted_analysis"]
        self.assertEqual(ref["total"], 2)
        self.assertEqual(ref["observable_facts"]["same_work_refuted_note_knowledge"], 1)
        t_v1 = next(t for t in ref["traces"] if t["orig_view"] == "v1")
        t_v2 = next(t for t in ref["traces"] if t["orig_view"] == "v2")
        self.assertEqual(t_v1["direct_refuted_note"], 1)
        self.assertTrue(t_v1["followup_direct_ref"])
        self.assertIn("修订方法", t_v1["labels"])
        self.assertNotIn("修订方法", t_v2["labels"])
        self.assertIn("无法证明", t_v2["labels"])

        # Task 3: strict citation labels (NO false 重复调查/错误复用/正确拒用/有效复用, NO time travel!)
        cite = qa["citation_analysis"]
        ec = cite["edge_label_counts"]
        obs = cite["observable_facts"]
        self.assertEqual(cite["total_edges"], 8)  # v-post excluded!
        self.assertEqual(ec["有效复用"], 0)  # global study ignored!
        self.assertEqual(ec["重复调查"], 1)  # ONLY v3->k1 (same snapshot), NOT v2->k1 (new snapshot)!
        self.assertEqual(ec["正确拒用"], 1)  # ONLY v6->k-prior (already superseded), NOT v2->k2 (uncorroborated)!
        self.assertEqual(ec["错误复用"], 2)  # v6->k-later (after supersede) + v2->k-imp (directly implicated)!
        self.assertEqual(ec["无法判断"], 4)  # v2->k1, v2->k2, v5->k-later (before supersede!), v7->k1
        self.assertEqual(obs["explicit_reject_edges"], 2)
        self.assertEqual(obs["edges_in_works_with_child_jobs"], 4)
        self.assertEqual(obs["edges_with_direct_child_overlap"], 1)
        self.assertEqual(obs["edges_with_direct_refutation_link"], 1)
        self.assertEqual(obs["edges_citing_already_invalidated_k"], 2)
        self.assertEqual(cite["pit_future_edges"], 0)

    def test_a04_same_work_knowledge_alone_never_labels_method_revised(self):
        base_ms = 1_798_300_000_000
        mandate = self._base_mandate("m-a04-note", base_ms=base_ms)
        mandate["work"] = [
            {"id": "w1", "revision": 3, "state": "done", "at": base_ms},
            {"id": "w2", "revision": 3, "state": "done", "at": base_ms + 4000},
        ]
        mandate["views"] = [
            {"id": "v1", "work": "w1", "at": base_ms, "revision": 3, "action": "wait", "uses": []},
            {"id": "v2", "work": "w2", "at": base_ms + 5000, "revision": 3, "action": "wait", "uses": []},
        ]
        mandate["receipts"] = [
            {"id": "hm-ref", "work": "w2", "kind": "memory", "action": "核对原假设", "status": "refuted", "ref": "v1", "at": base_ms + 5000},
        ]
        mandate["knowledge"] = [
            {"id": "k-note", "at": base_ms + 5100, "state": "committed", "view": "v2", "evidence": {"domain": "account", "work": "w2", "method": "refuted:v1", "sources": ["v1"]}},
        ]
        qa = vle.analyze_historical_quality(mandate, self.obj_dir, base_ms + 60_000)
        ref = qa["refuted_analysis"]
        self.assertEqual(ref["observable_facts"]["same_work_refuted_note_knowledge"], 1)
        self.assertEqual(ref["outcome_counts"]["修订方法"], 0)
        self.assertEqual(ref["outcome_counts"]["无法证明"], 1)

    def test_a07_four_tier_evidence_separation_and_data_change_guard(self):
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
        mandate = self._base_mandate("m-a07", base_ms=base_ms)
        mandate["work"] = [
            {"id": "w1", "revision": 3, "state": "blocked", "trigger": "scan", "question": "q1"},
            {"id": "w2", "revision": 3, "state": "done", "trigger": "attention", "event": "attention:3:q1"},
            {"id": "w3", "revision": 3, "state": "done", "trigger": "scan", "question": "q2"},
        ]
        mandate["receipts"] = [
            {"id": "ts1", "work": "w1", "kind": "tool", "action": "snapshot", "status": "returned", "result": s1, "at": base_ms + 100},
            {"id": "ts2", "work": "w2", "kind": "tool", "action": "snapshot", "status": "returned", "result": s2, "at": base_ms + 200},
            {"id": "ev1", "work": "w1", "kind": "tool", "action": "evidence", "status": "returned", "result": ev_dup, "at": base_ms + 300},
            {"id": "m1", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 400, "elapsedMs": 100},
            {"id": "ec1", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 1/2 · reference", "ref": "m1", "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 550},
            {"id": "m2", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "m1", "status": "received", "at": base_ms + 600, "elapsedMs": 100},
            {"id": "ec2", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 2/2 · reference", "ref": "m2", "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 750},
            {"id": "m2b", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 2/2", "ref": "m2", "status": "received", "at": base_ms + 800, "elapsedMs": 100},
            {"id": "eb1", "work": "w1", "kind": "event", "status": "blocked", "action": "判断未通过校验", "ref": "m2b", "at": base_ms + 900},
            {"id": "ea1", "work": "w2", "kind": "event", "status": "attention", "action": "原问题停滞", "ref": "eb1", "at": base_ms + 950},
            {"id": "m3", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1000, "elapsedMs": 100},
            {"id": "m4", "work": "w3", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 1200, "elapsedMs": 100},
        ]
        usage, _ = vle.index_usage_samples([
            {"investment": {"mandate": "m-a07", "work": "w1", "receipt": "m1"}, "input": 1000, "output": 0, "usageStatus": "complete", "at": base_ms + 500},
            {"investment": {"mandate": "m-a07", "work": "w1", "receipt": "m2"}, "input": 2000, "output": 0, "usageStatus": "complete", "at": base_ms + 700},
            {"investment": {"mandate": "m-a07", "work": "w1", "receipt": "m2b"}, "input": 2500, "output": 0, "usageStatus": "complete", "at": base_ms + 850},
            {"investment": {"mandate": "m-a07", "work": "w2", "receipt": "m3"}, "input": 3000, "output": 0, "usageStatus": "complete", "at": base_ms + 1100},
            {"investment": {"mandate": "m-a07", "work": "w3", "receipt": "m4"}, "input": 1500, "output": 0, "usageStatus": "complete", "at": base_ms + 1300},
        ])
        res = vle.analyze_100x_optimization(mandate, self.obj_dir, usage, base_ms, base_ms + 10_000)
        self.assertEqual(res["data_change_guards"]["changed_market_snapshots_not_dup"], 1)
        self.assertEqual(res["data_change_guards"]["dup_market_snapshots"], 0)
        self.assertEqual(res["data_change_guards"]["dup_capital_reads"], 0)
        self.assertEqual(res["data_change_guards"]["dup_evidence_same_as_of"], 1)
        self.assertEqual(res["data_change_guards"]["dup_news_reads"], 1)
        self.assertTrue(res["overlap_audit"]["union_le_total"])
        self.assertEqual(res["overlap_audit"]["overlap_correction_and_blocked"], 4500)

        tiers = res["evidence_tiers"]
        self.assertEqual(tiers["actually_saved"]["avoidable_tokens"], 0)
        # Coarse reference/refs retries cannot be proven avoidable ex-ante -> 0!
        self.assertEqual(tiers["provably_avoidable"]["avoidable_tokens"], 0)
        self.assertEqual(tiers["provably_avoidable"]["avoidable_requests"], 0)
        self.assertTrue(tiers["provably_avoidable"]["coarse_reference_refs_insufficient_for_ex_ante_proof"])
        hf = tiers["candidate_savings"]["hindsight_failed_corrections"]
        self.assertEqual(hf["avoidable_tokens"], 4500)
        self.assertEqual(hf["coarse_repeat_subset_tokens"], 2500)
        s1_t = tiers["conditional_scenarios"]["s1_avoid_all_protocol_corrections"]
        s2_t = tiers["conditional_scenarios"]["s2_prevent_block_and_attention_cascade"]
        self.assertEqual(s1_t["avoidable_tokens"], 4500)
        self.assertEqual(s2_t["avoidable_tokens"], 7500)
        self.assertTrue(s1_t["preserves_all_original_problems"])
        self.assertTrue(s2_t["preserves_all_original_problems"])
        self.assertEqual(s2_t["remaining_tokens"], 2500)  # retains w1(1000) + w3(1500)
        self.assertFalse(tiers["unproven_estimates"]["retired_invalid_union_ceiling"]["valid"])

    def test_a07_counterexamples_coarse_ref_hindsight_and_successful_recovery(self):
        base_ms = 1_798_305_700_000
        # W1 counterexample: unknown_ref -> memory_stance -> memory_stance (blocked)
        r_unknown = _write_obj(self.obj_dir, {"reason": "Use only shown evidence or read the original from available."})
        r_stance = _write_obj(self.obj_dir, {"reason": "Use the supplied directory and access lists. Read originals before citing missing details."})

        m_w1 = self._base_mandate("m-a07-w1", base_ms=base_ms)
        m_w1["work"] = [{"id": "w1", "revision": 3, "state": "blocked", "trigger": "scan", "question": "q1"}]
        m_w1["receipts"] = [
            {"id": "m1", "work": "w1", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 100},
            {"id": "e1", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 1/2 · reference", "ref": "m1", "result": r_unknown, "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 200},
            {"id": "m2", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "m1", "status": "received", "at": base_ms + 250},
            {"id": "e2", "work": "w1", "kind": "event", "status": "correcting", "action": "自纠 2/2 · reference", "ref": "m2", "result": r_stance, "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 300},
            {"id": "m3", "work": "w1", "kind": "model", "source": "api", "action": "负责人自纠 2/2", "ref": "m2", "status": "received", "at": base_ms + 350},
            {"id": "eb", "work": "w1", "kind": "event", "status": "blocked", "action": "判断未通过校验 · reference · refs", "ref": "m3", "at": base_ms + 400},
        ]
        u_w1, _ = vle.index_usage_samples([
            {"investment": {"mandate": "m-a07-w1", "work": "w1", "receipt": "m1"}, "input": 16867, "output": 0, "usageStatus": "complete", "at": base_ms + 150},
            {"investment": {"mandate": "m-a07-w1", "work": "w1", "receipt": "m2"}, "input": 18231, "output": 0, "usageStatus": "complete", "at": base_ms + 280},
            {"investment": {"mandate": "m-a07-w1", "work": "w1", "receipt": "m3"}, "input": 19379, "output": 0, "usageStatus": "complete", "at": base_ms + 380},
        ])
        res_w1 = vle.analyze_100x_optimization(m_w1, self.obj_dir, u_w1, base_ms, base_ms + 10_000)
        self.assertEqual(res_w1["evidence_tiers"]["actually_saved"]["avoidable_tokens"], 0)
        self.assertEqual(res_w1["evidence_tiers"]["provably_avoidable"]["avoidable_tokens"], 0)
        self.assertEqual(res_w1["evidence_tiers"]["candidate_savings"]["hindsight_failed_corrections"]["coarse_repeat_subset_tokens"], 19379)
        m3_audit = [d for d in res_w1["self_correction_outcome_audit"]["details"] if d["receipt_prefix"] == "m3"][0]
        self.assertTrue(m3_audit["coarse_label_insufficient"])
        self.assertFalse(m3_audit["same_reason_as_prev"])
        self.assertEqual(m3_audit["outcome"], "hindsight_failed")
        self.assertFalse(m3_audit["ex_ante_provable"])

        # W2 counterexample: two identical memory_stance failures, then 自纠 2/2 (17060) SUCCEEDS
        m_w2 = self._base_mandate("m-a07-w2", base_ms=base_ms)
        m_w2["work"] = [{"id": "w2", "revision": 3, "state": "done", "trigger": "scan", "question": "q2"}]
        m_w2["views"] = [{"id": "v_ok", "withdrawn": False}]
        m_w2["receipts"] = [
            {"id": "d1", "work": "w2", "kind": "model", "source": "api", "action": "负责人判断", "status": "received", "at": base_ms + 100},
            {"id": "c1", "work": "w2", "kind": "event", "status": "correcting", "action": "自纠 1/2 · reference", "ref": "d1", "result": r_stance, "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 200},
            {"id": "d2", "work": "w2", "kind": "model", "source": "api", "action": "负责人自纠 1/2", "ref": "d1", "status": "received", "at": base_ms + 250},
            {"id": "c2", "work": "w2", "kind": "event", "status": "correcting", "action": "自纠 2/2 · reference", "ref": "d2", "result": r_stance, "diagnosis": {"code": "reference", "field": "refs"}, "at": base_ms + 300},
            {"id": "d3", "work": "w2", "kind": "model", "source": "api", "action": "负责人自纠 2/2", "ref": "d2", "status": "received", "at": base_ms + 350},
            {"id": "ok", "work": "w2", "kind": "event", "status": "recorded", "action": "保存判断", "ref": "v_ok", "at": base_ms + 400},
        ]
        u_w2, _ = vle.index_usage_samples([
            {"investment": {"mandate": "m-a07-w2", "work": "w2", "receipt": "d1"}, "input": 14564, "output": 0, "usageStatus": "complete", "at": base_ms + 150},
            {"investment": {"mandate": "m-a07-w2", "work": "w2", "receipt": "d2"}, "input": 16068, "output": 0, "usageStatus": "complete", "at": base_ms + 280},
            {"investment": {"mandate": "m-a07-w2", "work": "w2", "receipt": "d3"}, "input": 17060, "output": 0, "usageStatus": "complete", "at": base_ms + 380},
        ])
        res_w2 = vle.analyze_100x_optimization(m_w2, self.obj_dir, u_w2, base_ms, base_ms + 10_000)
        self.assertEqual(res_w2["evidence_tiers"]["actually_saved"]["avoidable_tokens"], 0)
        self.assertEqual(res_w2["evidence_tiers"]["provably_avoidable"]["avoidable_tokens"], 0)
        self.assertEqual(res_w2["self_correction_outcome_audit"]["successful_recovery"]["tokens"], 17060)
        self.assertEqual(res_w2["self_correction_outcome_audit"]["successful_recovery"]["requests"], 1)
        hf_w2 = res_w2["evidence_tiers"]["candidate_savings"]["hindsight_failed_corrections"]
        self.assertEqual(hf_w2["avoidable_tokens"], 16068)
        self.assertEqual(hf_w2["avoidable_requests"], 1)
        s1_w2 = res_w2["evidence_tiers"]["candidate_savings"]["s1_avoid_all_protocol_corrections"]
        self.assertEqual(s1_w2["includes_successful_recovery_tokens"], 17060)


if __name__ == "__main__":
    unittest.main()
