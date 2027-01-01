"""Current seven-limit accounting checks and negative controls for the admission verdict."""
import unittest
from decimal import Decimal as D

from current_score_check import control
from guard import ROOT, load
from paired_close import classify, budget
from paired_clocks import first_wake
from replay import DEV, replay_guard, load_window


class ReserveCloseTest(unittest.TestCase):
    def test_cash_and_missing_sensitivity(self):
        record=control()
        self.assertEqual(record,load(ROOT/"current-score-check.json"))
        self.assertEqual(record["unknownRequests"],1)
        self.assertFalse(record["holdoutAuthorized"])
        for key in ("v0","v2"):
            full=record["originalLegs"]["legs"][key]["base"]
            other=record["cashPair"]["legs"][key]["base"]
            self.assertEqual(full["windows"][0],other["windows"][0])
            self.assertNotEqual(D(full["windows"][1]["netPct"]),0)
            self.assertEqual(D(other["windows"][1]["netPct"]),0)
            self.assertEqual(other["netPct"],other["windows"][0]["netPct"])
            self.assertGreater(D(full["drawdownPct"]),0)
            self.assertGreater(D(full["feePct"]),0)
        self.assertIsNone(record["independentScore"])

    def test_no_use_of_missing_verdict_or_mismatched_decision(self):
        r=load(ROOT/"paired-2-3-verdict.json")
        self.assertEqual(classify(r,[]),"NO_RETAINED_REVISION")
        self.assertEqual(classify(r|dict(disposition="retired"),[]),"RETIRED")
        proposed=r|dict(disposition="verify",firstLinked=3)
        self.assertEqual(classify(proposed,[]),"UNSUPPORTED_RETENTION")
        self.assertEqual(classify(proposed,[dict(decision=1)]),"UNSUPPORTED_RETENTION")
        self.assertEqual(classify(proposed,[dict(decision=3)]),"CHECK_SUPPORT_BEFORE_FREEZE")
        with self.assertRaisesRegex(ValueError,"REUSED_OR_FAILED_CALL"):
            budget(["formation-2","formation-2"])
        with self.assertRaisesRegex(ValueError,"MISSING_CLAIM"):
            budget(["learning-pair-1-5-v2"])

    def test_raw_alert_cannot_be_extended_beyond_the_window(self):
        with replay_guard(learning=True):
            tape=load_window(DEV[2])
            self.assertIsNone(first_wake(tape,60,None)["event"])
            for bad in ("2026-12-02T21:00:00Z","2026-12-03T00:00:00Z"):
                with self.assertRaisesRegex(ValueError,"WAKE_BOUNDS"):
                    first_wake(tape,60,dict(at=bad))

    def test_scheduled_review_does_not_imply_a_price_trigger(self):
        import json
        from guard import PRIVATE
        from paired_clocks import exit_facts
        raw=load(PRIVATE/"formation-2"/"review-0.request")
        record=json.loads(raw["body"]["messages"][1]["content"])["record"]
        with replay_guard(learning=True):
            evidence,=exit_facts(load_window(DEV[1]),record)
        self.assertTrue(evidence["executed"])
        self.assertTrue(evidence["deadlineReached"])
        self.assertFalse(evidence["conditionMet"])

    def test_later_review_used_the_alert_and_both_counterfactual_clocks(self):
        from paired_close import next_evidence
        key="paired-2-6"
        rec=load(ROOT/(key+"-check.json"))
        clocks,exits=next_evidence(5,key,rec)
        self.assertEqual([(r["decision"],r["reference"]["minute"],r["chosen"]["minute"]) for r in clocks],
                         [(3,82,85),(12,140,140)])
        self.assertTrue(all(not r["chosen"]["triggered"] and r["sameDeadline"] and
                            r["unobservedAlternativeReturn"] is None for r in clocks))
        self.assertEqual([r["latestObservedHighOneTickBelow"] for r in clocks],[69,129])
        self.assertEqual(len(exits["revised"]),1)
        self.assertTrue(exits["revised"][0]["conditionMet"])
        self.assertFalse(exits["revised"][0]["deadlineReached"])
        self.assertEqual(exits["revised"][0]["flowSign"],1)
        verdict=load(ROOT/(key+"-verdict.json"))
        self.assertEqual(classify(verdict,clocks),"NO_RETAINED_REVISION")
        self.assertFalse(verdict["holdoutAuthorized"])

    def test_standing_plans_are_unedited_on_both_cost_paths(self):
        from paired_protection import audit
        p=audit()
        self.assertEqual(p,load(ROOT/"paired-2-protection.json"))
        self.assertEqual(p["windows"][0]["v0"],[])
        self.assertEqual(p["windows"][0]["v2"],[])
        self.assertEqual(p["windows"][1]["v0"],[])
        for item in p["windows"][1]["v2"]:
            expected=("take","stop") if item["action"]=="protect" else ("time","exit")
            self.assertEqual((item["prior"]["reason"],item["chosen"]["reason"]),expected)
            self.assertLess(D(item["chosenMinusPriorPp"]),0)
