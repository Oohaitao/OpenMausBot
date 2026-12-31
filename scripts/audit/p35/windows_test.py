"""No held-out values. Test the clock preflight and the past-only feature set."""
import unittest
import math

from reserve import (dates, schedule, choose, eligible, split, sample, past_stats,
                     profiles, pack, independent, stamp, raw)


class Clocks(unittest.TestCase):
    def test_calibration_context_validation_and_cuts(self):
        self.assertEqual(len(dates("context")), 24)
        self.assertEqual(len(dates("external")), 10)
        self.assertTrue(max(dates("context")) < min(dates("external")))
        with self.assertRaises(ValueError):
            dates("holdout")
        self.assertEqual(len(schedule()), 21)
        with self.assertRaises(ValueError):
            raw("2026-12", False)
        with self.assertRaises(ValueError):
            raw("2026-05", False)

    def test_complete_session_without_future_labels(self):
        start=schedule()[0]
        visible=set(range(start, start+480*60, 60))
        self.assertTrue(eligible(start, visible))
        for offset in [0, 179, 180, 240, 419, 429]:
            self.assertFalse(eligible(start, visible-{start+60*offset}))
        self.assertTrue(eligible(start, visible-{start+60*430}))
        self.assertFalse(eligible(start+1, visible))
        with self.assertRaises(ValueError):
            split(2)
        self.assertEqual(split(7),[0,0,0,1,1,2,2])
        self.assertEqual(choose(visible),[start])
        self.assertTrue(independent([start, start+28800]))
        self.assertFalse(independent([start, start+60*429]))
        self.assertFalse(independent([start, start]))

    def test_only_early_price_path_sets_the_prior(self):
        # Numerical boundary tests only. No generated data can be used by the reader.
        a=[1+i*.00002 for i in range(480)]
        b=a[:180]+list(reversed(a[180:]))
        self.assertEqual(sample(a)["state"],sample(b)["state"])
        self.assertNotEqual(sample(a)["end"],sample(b)["end"])
        self.assertEqual(sample(a)["state"],past_stats(a[:180]))
        with self.assertRaises(ValueError):
            past_stats(a)
        with self.assertRaises(ValueError):
            sample([math.nan]+a[1:])
        parts=profiles([sample(a),sample(b)])
        self.assertEqual(pack(parts,sample(a)["state"])["n"],2)
        self.assertLess(stamp("2026-11-25T00:00Z"),schedule()[0])
