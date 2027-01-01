"""Negative controls for the development-only protection audit."""
from decimal import Decimal as D
import unittest
from guard import ROOT, load
from management_audit import audit, decide_effect


class ManagementTest(unittest.TestCase):
    def test_no_credit_from_after_a_missing_answer(self):
        self.assertEqual(decide_effect(None), "unknown")
        self.assertEqual(decide_effect("0"), "equal")
        self.assertEqual(decide_effect("-0.000000001"), "worse")
        self.assertEqual(decide_effect("0.000000001"), "better")

    def test_all_known_paths_including_both_stopped_prefixes(self):
        data = audit()
        self.assertEqual(data, load(ROOT/"management-check.json"))
        self.assertFalse(data["holdoutAuthorized"])
        rows = data["trades"]
        self.assertEqual(len(rows),13)
        self.assertEqual(sum(len(x["tightenings"]) for x in rows),25)
        self.assertEqual(sum(x["exit"]=="exit" for x in rows),8)
        self.assertTrue(all(x["entryChecks"]==2 for x in rows))
        self.assertEqual(len(data["rejected"]),1)
        self.assertEqual(data["rejected"][0]["error"],"TAKE_PROFIT_DISTANCE_TOO_SMALL")
        self.assertEqual(len([x for x in rows if x["path"]=="learning-pair-1-4-v0"]),3)
        last = [x for x in rows if x["path"]=="paired-2-6-v2"]
        self.assertEqual([x["exit"] for x in last],["stop","exit"])
        self.assertEqual([x["minutes"] for x in last],[23,6])
        self.assertEqual([D(x["chosenMinusPriorPp"]) for x in last],
                         [D("-0.55049511"),D("-0.49899879471")])
        self.assertEqual(last[1]["wake"],"condition")
        fifth = [x for x in rows if x["path"]=="learning-pair-1-5-v0" and x["closedAt"]==176]
        self.assertEqual(len(fifth),1)
        self.assertEqual(fifth[0]["effect"],"unknown")
        self.assertIsNone(fifth[0]["chosenMinusPriorPp"])
        self.assertIsNone(fifth[0]["priorExit"])
        self.assertIsNone(fifth[0]["priorMinute"])
        self.assertIsNone(data["independentScore"])
