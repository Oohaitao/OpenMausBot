"""Clock-only checks. No future data or answers."""
import unittest
from flow_windows import calendar, choose, schedule, TICKS, bounds
from verify import stamp


class ClockTest(unittest.TestCase):
    def test_all_four_hour_blocks_and_no_overlap(self):
        self.assertEqual(len(calendar()),10)
        self.assertEqual(calendar()[0],stamp("2026-12-13T08:00Z"))
        self.assertEqual(calendar()[-1]+14400,stamp("2026-12-15T00:00Z"))
        for t in calendar():
            for step in (0,1):
                close,known,activate,exit_at,end=bounds(t,step)
                self.assertEqual(known-close,30)
                self.assertEqual(activate-known,120)
                self.assertLess(activate,exit_at)
                self.assertLess(exit_at,end)
                self.assertLess(end,t+14400)
                self.assertEqual(t//28800,end//28800)
        with self.assertRaises(ValueError):
            bounds(calendar()[0],2)

    def test_coverage_excludes_late_updates_and_missing_quotes(self):
        t=calendar()[0]
        f={i:i+5 for i in range(t+15,t+7201,15)}
        q=set(range(t+74*60,t+240*60,60))
        self.assertTrue(choose(t,f,q)["selected"])
        self.assertFalse(choose(t,dict(f)|{t+5400:t+5431},q)["selected"])
        self.assertFalse(choose(t,dict(f)|{t+7200:t+7231},q)["selected"])
        self.assertFalse(choose(t,f,q-{t+90*60})["selected"])
        self.assertEqual(TICKS,480)

    def test_calendar_on_real_clock_records(self):
        data=schedule()
        self.assertEqual([r["selected"] for r in data["candidates"]],[True,True,False,False,False,False]+[True]*4)
        self.assertEqual(data["blocks"],[0,0,1,1,2,2])
