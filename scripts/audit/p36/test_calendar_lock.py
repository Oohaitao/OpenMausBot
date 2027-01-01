"""Clock-only regression checks. No request for market values."""
from copy import deepcopy
import unittest

from calendar_lock import CLOCK, WINDOW, build, check_clock, overlap, spaced, stamp


class CalendarLockTest(unittest.TestCase):
    def test_one_minute_overlap_touch_and_boundaries(self):
        self.assertFalse(overlap(0, WINDOW, WINDOW, WINDOW * 2))
        self.assertTrue(overlap(0, WINDOW, WINDOW - 60, WINDOW * 2))
        self.assertTrue(overlap(0, WINDOW, 120, 180))
        self.assertTrue(overlap(120, 180, 0, WINDOW))

    def test_clock_never_slides(self):
        a, b = check_clock(CLOCK)
        self.assertEqual(43200 * 60, b - a)
        for k, v in (("endExclusive", "2027-01-01T10:38:00Z"), ("symbol", "ETH"),
                     ("minutes", 43199), ("venue", "other"), ("tables", CLOCK["tables"][:1])):
            with self.subTest(k=k), self.assertRaises(ValueError):
                check_clock({**deepcopy(CLOCK), k: v})

    def test_spread_never_pads_or_replaces(self):
        for m in range(0, 186):
            indices = spaced(m)
            self.assertEqual(min(m, 12), len(set(indices)))
            if m <= 12:
                self.assertEqual(list(range(m)), indices)
            else:
                self.assertEqual([int(i*(m-1)/11) for i in range(12)], indices)

    def test_real_registered_exclusions_are_disjoint(self):
        result = build()
        a, b = check_clock(CLOCK)
        self.assertEqual(6, len(result["development"]))
        self.assertEqual(result["M"], sum(w["role"] in ("holdout", "unselected") for w in result["windows"]))
        self.assertEqual(min(12, result["M"]), result["N"])
        self.assertEqual(result["N"], len(result["holdout"]))
        self.assertEqual(179, len(result["windows"]))
        self.assertEqual(43200, sum(r["minutes"] for r in result["edges"]) + 240*len(result["windows"]))
        prev = a
        for w in result["windows"]:
            start = stamp(w["start"])
            self.assertTrue(prev <= start <= b - WINDOW)
            self.assertEqual(0, start % WINDOW)
            prev = start + WINDOW
            self.assertEqual(bool(w["reasons"]), w["role"] == "excluded")
            if w["role"] == "holdout":
                self.assertGreaterEqual(start, stamp(result["researchEndExclusive"]))
        self.assertTrue(any("P35_PROSPECT_SEALED" in w["reasons"] for w in result["windows"]))
        self.assertTrue(any("P35_FLOW" in w["reasons"] for w in result["windows"]))
        self.assertTrue(any("P35_RESERVE" in w["reasons"] for w in result["windows"]))
