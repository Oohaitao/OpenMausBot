from copy import deepcopy
import unittest
from extension_calendar import ADDED, partition, register
from guard import ROOT, load
from quality import PLAN


class ExtensionCalendarTest(unittest.TestCase):
    def test_only_owner_scope(self):
        record = register()
        self.assertEqual(record,load(ROOT/"extension-calendar.json"))
        self.assertFalse(record["holdoutAuthorized"])
        self.assertFalse(set(PLAN["holdout"]) & set(ADDED))
        self.assertEqual(len(set(record["holdout"])),12)
        self.assertEqual((record["M"],record["minimumChanged"]),(17,3))

    def test_rejects_converted_or_missing_dates(self):
        for target in (ADDED[0],ADDED[1],PLAN["holdout"][-1]):
            bad = deepcopy(PLAN)
            row=next(w for w in bad["windows"] if w["start"]==target)
            row["reasons"]=["EARLIER_USE"]
            with self.assertRaises(ValueError):
                partition(bad)
        bad = deepcopy(PLAN)
        next(w for w in bad["windows"] if w["start"]==ADDED[0])["role"]="holdout"
        with self.assertRaises(ValueError):
            partition(bad)
