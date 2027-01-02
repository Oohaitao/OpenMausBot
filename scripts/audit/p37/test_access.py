import unittest
from access import (BLOCKED, CADENCE, END, KEY_ONLY, PRODUCT, START, allowed, bars, history,
                    market_tool, static_profile)
from guard import guarded, stamp
from quality import check_site


class Access(unittest.TestCase):
    def test_locked(self):
        self.assertEqual((END-START)//60,43200)
        self.assertFalse(allowed(START-60,START+60))
        self.assertFalse(allowed(END-60,END+60))
        self.assertFalse(allowed(KEY_ONLY,KEY_ONLY+60))
        for a,b,_ in BLOCKED:
            self.assertFalse(allowed(a,b))
            self.assertFalse(allowed(a-60,a+60))
            self.assertFalse(allowed(b-60,b+60))
            with self.assertRaisesRegex(ValueError,"FORBIDDEN_RANGE"):
                history(a,b)
        self.assertTrue(allowed(START+57600, START+86400))
        self.assertFalse(allowed(START, stamp("2026-12-16T00:00:00Z")))

    def test_real_prefix(self):
        a=START+57600
        now=a+3600
        with guarded() as policy:
            check_site()
            self.assertEqual(static_profile(policy)["interval"], CADENCE)
            visible=history(a,now)
            self.assertEqual(len(bars(visible,now,900,6)),4)
            self.assertEqual(len(bars(visible,now,420,60)),8)
            self.assertEqual(bars(visible,now,7200,2),[])
            with self.assertRaises(ValueError):
                bars(visible,now-60,60,30)
            fields=dict(kind="fields",product=PRODUCT,group="bars",fields=["v","c"],limit=2)
            result=market_tool(visible,now,fields)
            self.assertEqual(result["last"],now)
            self.assertTrue(all(r["close_at"]<=now for r in result["rows"]))
            for invalid in (dict(kind="measure"),dict(kind="nautilus_sim"),dict(product="elsewhere"),
                            dict(end=now+60),dict(sourceMode="later"),dict(group="book")):
                with self.assertRaises(ValueError):
                    market_tool(visible,now,fields|invalid)
            study=market_tool(visible,now,dict(kind="study",question="Check drift.",product=PRODUCT,
                                                  method="drift",horizon=1))
            self.assertFalse(study["independent_validation"])
            self.assertEqual(study["design"]["as_of"],now)
