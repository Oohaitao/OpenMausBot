"""Pure rules only. These labels and intervals never form a ledger or an audit source."""
from pathlib import Path
import sys
import os
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import t09_cohorts as cohorts


def slot(key, n, group="one"):
    t = n * 10
    who = dict(work=key, started=t*1000, question=key, event=key, roots=[key],
               scope="scope", mandate="scope")
    method = dict(job=key, input="input"+key, observation="obs"+key, method="m", signature="s",
                  version="v", criterion="criterion", start=t-4, end=t, cutoff=t,
                  at=t*1000+1000, seal="method"+key)
    cost = {"from": t, "until": t+3, "settledAt": (t+4)*1000, "at": t*1000+2000,
            "snapshot": "snapshot"+key, "input": "cost"+key, "view": key, "report": key,
            "seal": "seal"+key, "group": "cost", "required": ["item"]}
    return dict(key=key, who=who, method=method, cost=cost, group=group, binding=key)


class Selection(unittest.TestCase):
    def test_shared_origin_or_a_later_work_as_an_earlier_origin(self):
        for first, second in (("prior", "prior"), ("b", "different")):
            a, b = slot("a", 1), slot("b", 2)
            a["who"]["origin"], b["who"]["origin"] = first, second
            self.assertEqual(cohorts.pairs([a, b]), [])

    def test_first_compatible_not_best_and_no_replacement(self):
        a, b, c, d = (slot(k, i) for i, k in enumerate("abcd", 1))
        b["method"]["version"] = "unrelated"
        c["method"].update(negative=True, stance="reject", qualified=False)
        c["metrics"] = {"accepted": False, "quality": False, "tokens": None}
        self.assertEqual(cohorts.pairs([d, b, a, c]), [["a", "c"]])

    def test_earliest_eligible_after_shared_root(self):
        a, b, c = (slot(k, i) for i, k in enumerate("abc", 1))
        b["who"]["roots"].append("a")
        self.assertEqual(cohorts.pairs([c, b, a]), [["a", "c"]])
        self.assertEqual(cohorts.pairs([b, a]), [])

    def test_never_pair_across_registrations(self):
        self.assertEqual(cohorts.pairs([slot("a", 1, None), slot("b", 2, None)]), [])
        self.assertEqual(cohorts.pairs([slot("a", 1), slot("b", 2, "two")]), [])

    def test_new_signature_only_requires_equality_within_each_pair(self):
        a, b, c, d = (slot(k, i) for i, k in enumerate("zyab", 1))
        for row in (c, d):
            row["method"].update(version=2, criterion="other", method="new", signature="extra")
            row["cost"].update(required=[], group="new")
        self.assertEqual(cohorts.pairs([a, d, c, b]), [["a", "b"], ["z", "y"]])

    def test_cross_pair_reuse_rejected_for_both_sides(self):
        for part, key, source in [
            ("who", "roots", "roots"), ("who", "question", "question"), ("who", "event", "event"),
            ("who", "origin", "work"), ("method", "input", "input"), ("cost", "input", "input"),
            ("method", "observation", "observation"), ("cost", "snapshot", "snapshot"),
            ("method", "job", "job"), ("cost", "view", "view"), ("cost", "report", "report"),
            ("method", "seal", "seal"), ("cost", "seal", "seal"),
        ]:
            for side in (2, 3):
                with self.subTest(part=part, key=key, side=side):
                    rows = [slot(k, i) for i, k in enumerate("abcd", 1)]
                    rows[side][part][key] = rows[0][part][source]
                    self.assertEqual(cohorts.pairs(rows), [["a", "b"]])

    def test_no_cross_category_alias_within_input_or_snapshot_family(self):
        for part, key, other, field in [
            ("method", "input", "cost", "input"), ("cost", "input", "method", "input"),
            ("method", "observation", "cost", "snapshot"), ("cost", "snapshot", "method", "observation"),
        ]:
            with self.subTest(key=key, part=part):
                a, b = slot("a", 1), slot("b", 2)
                b[part][key] = a[other][field]
                self.assertEqual(cohorts.pairs([a, b]), [])

    def test_noncomparable_cost_or_method_left_in_queue(self):
        for part, key in [("cost", "group"), ("cost", "required"), ("method", "criterion"),
                          ("method", "method"), ("method", "version"), ("method", "signature")]:
            with self.subTest(key=key):
                a, b, c = (slot(k, i) for i, k in enumerate("abc", 1))
                b[part][key] = c[part][key] = "other"
                self.assertEqual(cohorts.pairs([a, b, c]), [["b", "c"]])

    def test_no_late_settlement_or_overlapping_window(self):
        for side, part, key, value in [
            (0, "cost", "settledAt", 20000), (0, "cost", "settledAt", 12999),
            (1, "cost", "settledAt", 22999), (1, "cost", "from", 12),
            (1, "method", "start", 10), (0, "method", "at", 16001),
            (0, "method", "end", 11), (0, "method", "at", 9999),
            (1, "cost", "at", 23000), (0, "cost", "at", 9999),
            (1, "method", "start", True), (1, "method", "start", -1),
        ]:
            with self.subTest(part=part, key=key, value=value):
                rows = [slot("a", 1), slot("b", 2)]
                rows[side][part][key] = value
                self.assertEqual(cohorts.pairs(rows), [])
        a, b = slot("a", 1), slot("b", 2)
        b["method"]["start"] = 12
        self.assertEqual(cohorts.pairs([a, b]), [])
        b["method"]["start"] = 13
        self.assertEqual(cohorts.pairs([a, b]), [])
        b["method"]["start"] = 14
        b["cost"]["from"] = 13
        self.assertEqual(cohorts.pairs([a, b]), [])
        b["cost"]["from"] = 14
        self.assertEqual(cohorts.pairs([a, b]), [["a", "b"]])

    def test_different_pairs_reserve_prior_windows(self):
        for part, field, when in [("method", "start", 20), ("method", "start", 23), ("cost", "from", 22)]:
            rows = [slot(k, i) for i, k in enumerate("abcd", 1)]
            rows[2][part][field] = when
            self.assertEqual(cohorts.pairs(rows), [["a", "b"]])

    def test_older_waiting_row_may_precede_an_already_reserved_pair(self):
        a, b, c, d = (slot(k, i) for i, k in enumerate("abcd", 1))
        a["method"]["version"] = d["method"]["version"] = "other"
        self.assertEqual(cohorts.pairs([a, b, c, d]), [["a", "d"], ["b", "c"]])

    def test_duplicates_stop_the_run(self):
        a, b = slot("a", 1), slot("b", 2)
        with self.assertRaises(ValueError):
            cohorts.pairs([a, {**b, "key": "a"}])
        b["who"]["work"] = "a"
        with self.assertRaises(ValueError):
            cohorts.pairs([a, b])


class Proofs(unittest.TestCase):
    def test_revision_requires_changed_close_as_of_and_identical_supplement(self):
        later = {"close_at": 25, "available_at": 26, "c": 2}
        change = dict(effect="changed", at=26, close=25, product="x")
        revision = dict(original={"close_at": 25, "c": 1}, later=later, product="x",
                        basis="basis", asOf=26, interval=5)
        outcome = dict(assessedAt=26000, evidence="basis")
        scope = dict(interval=5, pool="pool")
        obs = dict(id="source", as_of=26, scope=scope)
        supplement = dict(origin="source", as_of=26, scope=scope,
                          instruments=[dict(product={"id": "x"}, data={"bars": [later]})])
        self.assertTrue(cohorts.revision_matches(outcome, change, revision, obs, supplement))
        for anchor, correction, proof, evidence in [
            (dict(assessedAt=26001), {}, {}, {}), ({}, {"effect": "same"}, {}, {}),
            ({}, {"at": 27}, dict(asOf=27), {}), ({}, {}, dict(basis="other"), {}),
            ({}, {}, dict(original=later), {}), ({}, {}, dict(product="y"), {}),
            ({}, {}, dict(later=dict(later, available_at=27)), {}),
            ({}, {}, {}, dict(origin="other")), ({}, {}, {}, dict(as_of=27)),
            ({}, {}, {}, dict(instruments=[])), ({}, {}, {}, dict(scope=dict(scope, pool="other"))),
            ({}, {}, dict(later=dict(later, c=3)), {}),
        ]:
            with self.subTest(proof=proof, evidence=evidence):
                self.assertFalse(cohorts.revision_matches(outcome | anchor, change | correction, revision | proof,
                                                          obs, supplement | evidence))

    def test_only_non_citation_supplements_after_change_count(self):
        child = dict(id="child", stage="evidence", at=2000, artifact="a")
        used = [dict(ref="child", use="adopt")]
        self.assertTrue(cohorts.cited_supplement(child, ["child"], used, 2))
        self.assertFalse(cohorts.cited_supplement(child, ["child"], used, 3))
        self.assertFalse(cohorts.cited_supplement(child, [], used, 2))
        self.assertFalse(cohorts.cited_supplement(child, ["child"], [dict(ref="child", use="cite")], 2))
        self.assertFalse(cohorts.cited_supplement(dict(child, stage="other"), ["child"], used, 2))

    def test_unknown_cost_stays_unknown_with_rejected_samples(self):
        cost = dict(tokens=12, unknown=0, usd=None, span=500, tools=4, memory=1,
                    failures=2, manual=1, duplicates=3, recurrences=2, quality=True, risk=True, complete=True)
        sample = dict(stance="adopt", qualified=True, negative=False)
        self.assertEqual(cohorts.metrics(cost, sample, "frozen", False), dict(
            tokens=12, usdHex=None, elapsedMs=500, tools=4, memoryCalls=1, failures=2, manual=1,
            duplicates=3, recurrences=2, quality=True, freshCounterexample=False, accepted=True, negative=False))
        rejected = cohorts.metrics(dict(cost, unknown=1, usd=0.5), dict(sample, stance="reject"), "rejected", True)
        self.assertIsNone(rejected["tokens"])
        self.assertEqual(rejected["usdHex"], "3fe0000000000000")
        self.assertTrue(rejected["quality"])
        self.assertTrue(rejected["freshCounterexample"])
        self.assertFalse(rejected["accepted"])
        self.assertFalse(rejected["negative"])
        for overrides in (dict(quality=False), dict(risk=None), dict(complete=False)):
            self.assertFalse(cohorts.metrics(cost | overrides, sample, "frozen", True)["quality"])
        for status, extra in (("negative", {}), ("frozen", dict(negative=True))):
            values = cohorts.metrics(cost, sample | extra, status, False)
            self.assertFalse(values["accepted"])
            self.assertTrue(values["negative"])
        for extra in (dict(span=-1), dict(usd=float("nan")), dict(tokens=True)):
            with self.assertRaises(ValueError):
                cohorts.metrics(cost | extra, sample, "frozen", False)

    def test_no_prefix_based_verification_without_full_set_check(self):
        rows = [{"id": "abcdefgh1", "result": "a"}, {"id": "ijklmnop1", "result": "b"}]
        invalid = [{"receipt": "abcdefgh"}]
        self.assertEqual(cohorts.verified_rows(rows, invalid, 1), [rows[1]])
        for bad, issues, count in [
            (rows, invalid, 2), (rows, [{"receipt": "notthere"}], 1),
            (rows, invalid + invalid, 0), (rows + [{"id": "abcdefgh2"}], invalid, 2),
        ]:
            with self.assertRaises(ValueError):
                cohorts.verified_rows(bad, issues, count)

    def test_invalid_cli_window_or_open_end_rejected(self):
        self.assertEqual(cohorts.window(["10", "20"], 20), (10, 20))
        for args in ([], ["1"], ["1", "1"], ["1", "21"], ["+1", "2"], ["1.0", "2"],
                     ["-1", "2"], ["1", "2", "3"]):
            with self.assertRaises(ValueError):
                cohorts.window(args, 20)


class Binding(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "Requires the production mandate")
    def test_rebuilds_method_scope_and_windows_from_the_original_observation(self):
        m = cohorts.verifier.load_mandate_readonly(cohorts.database())
        read = cohorts.Originals(m).read
        jobs = {w["id"]: w for w in m["work"]}
        count = 0
        for row in m["receipts"]:
            if (row.get("action") != cohorts.verifier._FROZEN_METHOD_ACTION
                    or not 1797724800000 <= row["at"] < 1798502400000):
                continue
            sample = read(row["result"])
            method = cohorts.method_fields(m, jobs[row["ref"]], read)
            self.assertTrue(all(sample.get(k) == v for k, v in method.items()))
            self.assertTrue({"method", "version", "signature", "start", "end", "input"} <= method.keys())
            count += 1
        self.assertEqual(count, 43)

    def test_missing_or_ambiguous_diagnosis_is_not_an_independent_recurring_failure(self):
        self.assertTrue(cohorts.classified({"code": "invalid_json"}))
        for item in (None, {}, {"code": "reference"}, {"code": "unknown"}, {"code": ""}):
            self.assertFalse(cohorts.classified(item))

    @unittest.skipUnless(os.environ.get("OMB_L4_AUDIT_DB"), "Requires the production mandate")
    def test_actual_cost_seals_are_checked_without_retroactive_registration(self):
        proof = cohorts.audit(1797724800000, 1798502400000)
        self.assertEqual(len(proof["candidates"]), 413)
        self.assertTrue(all(r["reason"] == "unregistered" for r in proof["candidates"]))
        self.assertEqual(proof["pairs"], [])
        links = proof.get("comparisons", [])
        self.assertEqual(len(links), 52)
        self.assertEqual(sum(item[1] == "noMethod" for item in links), 16)
        self.assertEqual(sum(item[1] == "ambiguous" for item in links), 7)
        self.assertEqual(sum(item[1] == "bound" for item in links), 2)
        self.assertEqual(proof.get("groups"), [])
        self.assertEqual(proof["completeGroups"], 0)
        self.assertEqual(proof.get("accounting", {}).get("requests"), 2058)
        self.assertTrue(cohorts.verifier._is_sha256(proof["verifiedDigest"]))
        tools = proof["tools"]
        self.assertEqual(tools["active"] + tools["passive"] + tools["local"], tools["receipts"])
        if proof["version"] == 6571:
            self.assertEqual((tools["active"], tools["passive"], tools["local"]), (2907, 5, 91))
        else:
            self.assertGreaterEqual(tools["passive"], 5)
        self.assertIsNone(proof["tools"]["totalMs"])

    def test_all_reasons_preserve_precedence(self):
        for status in ("unregistered", "failed", "pending", "invalid"):
            self.assertEqual(cohorts.reason(status, 0, False, False, False), status)
        for count, verified, settled, complete, expected in [
            (0, False, False, False, "noMethod"), (2, False, False, False, "ambiguous"),
            (1, False, False, False, "unverified"), (1, True, False, False, "unsettled"),
            (1, True, True, False, "incomplete"), (1, True, True, True, "bound"),
        ]:
            self.assertEqual(cohorts.reason("compared", count, verified, settled, complete), expected)

    def test_separate_historical_links_from_registered_cost_binding(self):
        evidence = slot("b", 1)
        evidence.update(refs=["seal", "methodb", "cost", "sealb", 14000], metrics={"quality": False})
        raw = dict(key="key", reason="unregistered", status="unregistered", group=None, metrics=None, binding=None)
        group = "a"*64
        records = [(0, raw, {"id": "a"}, None), (1, dict(raw, status="compared", group=group, key="b"),
                                                     {"id": "b"}, evidence["cost"]["seal"])]
        candidates, bound = cohorts.build_candidates(records, {"a": ("bound", evidence), "b": ("bound", evidence)})
        self.assertEqual(candidates[0], raw)
        self.assertEqual(len(bound), 1)
        self.assertEqual(bound[0]["group"], group)
        self.assertEqual(set(candidates[1]), set(raw))
        self.assertEqual(candidates[1]["reason"], "bound")
        self.assertNotIn("who", candidates[1])
        evidence["who"]["work"] = "a"
        with self.assertRaises(ValueError):
            cohorts.build_candidates(records, {"b": ("bound", evidence)})

    def test_joint_verdict_retains_missing_metrics_and_losses(self):
        data = [slot(key, i) for i, key in enumerate("abcd", 1)]
        for i, row in enumerate(data):
            row["metrics"] = dict(tokens=20-i, usdHex="3ff0000000000000", elapsedMs=50, tools=1, memoryCalls=1,
                                  failures=0, manual=0, duplicates=0, recurrences=0, accepted=True, negative=False,
                                  quality=True, freshCounterexample=True)
        def progress(items):
            return cohorts.score_groups(items, data, cohorts.pairs(data))[0]
        self.assertTrue(progress(data)["improved"])
        self.assertEqual(cohorts.complete_groups([progress(data)], 4, True), 1)
        self.assertEqual(cohorts.complete_groups([progress(data)], 5, True), 0)
        self.assertEqual(cohorts.complete_groups([progress(data)], 4, False), 0)
        self.assertFalse(progress([*data, {"group": "one", "key": "x"}])["improved"])
        for change, verdict in [({"usdHex": None}, "pending"), ({"freshCounterexample": False}, "pending"),
                                ({"quality": False}, "negative"), ({"failures": 1}, "negative"),
                                ({"tokens": 20}, "negative"), ({"accepted": False}, "pending")]:
            before = data[-1]["metrics"].copy()
            data[-1]["metrics"].update(change)
            self.assertEqual(progress(data)[verdict], 1)
            self.assertFalse(progress(data)["improved"])
            data[-1]["metrics"] = before

    def test_ledger_digest_mismatch_fails_even_with_no_eligible_rows(self):
        empty = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"
        comp = dict(receipts_total=0, verified=0, invalid=[], digest=empty)
        totals = dict(frozen_receipts_total=0, verified_samples=0, sample_digest=empty, invalid_samples=[],
                      frozen_comparisons=comp)
        self.assertEqual(cohorts.membership([], totals, None), (set(), set()))
        for change in (dict(sample_digest="invalid"), dict(frozen_comparisons=dict(comp, digest="invalid"))):
            with self.assertRaises(ValueError):
                cohorts.membership([], totals | change, None)

    def test_research_eligibility_respects_negative_or_incomplete_holdout(self):
        study = dict(cost_evidence={"as_of": 3, "slippage_source": "s", "fee_source": "f"},
                     holdout={"psr": 0.95, "n": 10, "after_fee_slippage": 0.1}, unknowns=[],
                     holdout_ranges=[[5, 8], [8, 9]], sample_bounds=[2, 9], training={"end": 5},
                     fee_bps_per_side=0, slippage_bps_per_side=0)
        self.assertEqual(cohorts.study_flags(study, 10), (True, False))
        for change in (dict(holdout_ranges=[[4, 8]]), dict(holdout_ranges=[[5, 8], [7, 9]]),
                       dict(unknowns=["unknown"]), dict(holdout=dict(study["holdout"], n=9)),
                       dict(cost_evidence=dict(study["cost_evidence"], as_of=11))):
            self.assertEqual(cohorts.study_flags(study | change, 10), (False, False))
        loss = dict(study["holdout"], after_fee_slippage=-0.1)
        self.assertEqual(cohorts.study_flags(dict(study, holdout=loss), 10), (False, True))

    def test_delivery_must_have_exactly_one_proof(self):
        self.assertTrue(cohorts.delivered(1, "none"))
        self.assertTrue(cohorts.delivered(0, "sent"))
        for silent, receipt in ((1, "sent"), (0, "none"), (2, "none"), (0, "unconfirmed"), (0, "duplicate")):
            self.assertFalse(cohorts.delivered(silent, receipt))

    def test_no_shift_to_an_earlier_month_when_window_starts_at_a_boundary(self):
        from datetime import datetime, timezone
        dec, jan = (int(datetime(y, m, 1, tzinfo=timezone.utc).timestamp()*1000)
                    for y, m in ((2026, 12), (2027, 1)))
        self.assertEqual([p.name for p in cohorts.usage_files({"receipts": []}, dec, jan)], ["2026-12.jsonl"])


if __name__ == "__main__":
    unittest.main()
