"""Check that only sealed rounds can be compared, without modifying original files or GBrain."""
import unittest
from access import START
from check_cash import PRIVATE
from coverage_grid import DAY, registered
from guard import guarded, load
from pair_report import action, label
from practice_host import PracticeEngine
from quality import check_site
from replay import ACTIVE


class Pair(unittest.TestCase):
    def test_comparison_not_available_from_a_prefix(self):
        with registered(),guarded() as policy:
            check_site()
            token=ACTIVE.set(True)
            try:
                h=PracticeEngine(policy)
                p=h.open(START,START+DAY)
                for i in range(10):
                    path=PRIVATE/f"daily-1-2026-12-02-r1-d{i}"/"decision.json"
                    item=load(path)
                    out=h.handle("answer",event=p["event"]["id"],asOf=p["now"],**item["data"])
                    self.assertEqual(out["result"],item["result"])
                    self.assertTrue(action(item))
                    p=out["point"]
                with self.assertRaisesRegex(ValueError,"UNSEALED_INTERVAL"):
                    h.open(START,START+DAY,resume=True)
                for op in ("review","reviewTool"):
                    with self.assertRaisesRegex(ValueError,"REVIEW_NOT_CLOSED"):
                        h.handle(op,day=START)
                with self.assertRaisesRegex(ValueError,"INCOMPLETE_INTERVAL"):
                    h.handle("finish",asOf=p["now"])
                self.assertEqual(label(p["now"]),"01:30")
                self.assertIsNone(h.main)
            finally:
                ACTIVE.reset(token)
