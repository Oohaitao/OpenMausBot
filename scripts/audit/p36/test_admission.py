from copy import deepcopy
import unittest

from admission import KEY_ONLY, check_exclusion, usable_key
from guard import load, ROOT, stamp
from quality import A, B, PLAN


class AdmissionTest(unittest.TestCase):
    def setUp(self):
        self.report = load(ROOT/"quality-rejected.json")

    def test_one_excluded_minute_remains_unusable(self):
        check_exclusion(self.report, PLAN)
        self.assertEqual(stamp("2026-12-26T11:50:00Z"), KEY_ONLY)
        self.assertEqual([t for t in range(A, B, 60) if not usable_key(t)], [KEY_ONLY])
        for t in (A-60, B, KEY_ONLY+1, A+1, 0, None, float(A)):
            with self.subTest(t=t):
                self.assertFalse(usable_key(t))

    def test_no_other_minute_or_revision_can_be_excused(self):
        for patch in ({"minute": "2026-12-26T11:49:00Z"}, {"rowDigest": "0"*64},
                      {"reasons": ["invalidVersion"]}, {"ingestedMinusCloseMs": -399}):
            altered = deepcopy(self.report)
            altered["receiptFailures"][0].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                check_exclusion(altered, PLAN)
        for key in ("expected", "early", "conflict", "volumeError", "closedPairs", "paired"):
            altered = deepcopy(self.report)
            altered["totals"][key] += 1
            with self.subTest(key=key), self.assertRaises(ValueError):
                check_exclusion(altered, PLAN)
        self.report["receiptFailures"].pop()
        with self.assertRaises(ValueError):
            check_exclusion(self.report, PLAN)

    def test_reject_if_reclassified(self):
        for role in ("development", "holdout", "unselected"):
            changed = deepcopy(PLAN)
            row = next(w for w in changed["windows"] if stamp(w["start"]) <= KEY_ONLY < stamp(w["start"])+14400)
            row["role"] = role
            with self.subTest(role=role), self.assertRaises(ValueError):
                check_exclusion(self.report, changed)
