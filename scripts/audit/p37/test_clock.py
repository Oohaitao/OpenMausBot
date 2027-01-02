import unittest
from access import START, END, allowed, history, KEY_ONLY, CADENCE
from coverage_grid import spans, periods, registered, additions
from guard import guarded
from quality import check_site


class Boundaries(unittest.TestCase):
    def test_unregistered_and_protected(self):
        self.assertFalse(allowed(END, END+60))
        with registered():
            self.assertFalse(allowed(END, END+60))
            self.assertTrue(allowed(END+13*3600, END+86400))
            self.assertFalse(allowed(END+86400, END+86460))
            self.assertFalse(allowed(KEY_ONLY, KEY_ONLY+60))
        self.assertFalse(allowed(END+13*3600, END+86400))

    def test_patrols(self):
        self.assertEqual(len(list(periods(START))),96)
        for size in (60, 900, 660, 86400):
            result=list(periods(START, size))
            self.assertEqual([t for a,b in result for t in range(a,b,60)],list(range(START,START+86400,60)))
            self.assertEqual(len(result), (86400+size-1)//size)
        self.assertEqual(list(spans(KEY_ONLY-60, KEY_ONLY+120)),
            [(KEY_ONLY-60,KEY_ONLY,None),(KEY_ONLY,KEY_ONLY+60,'key_only'),(KEY_ONLY+60,KEY_ONLY+120,None)])

    def test_increment(self):
        end=END+86400
        self.assertEqual(additions(END,end+444),[END])
        self.assertEqual(additions(end,end+444),[])
        self.assertEqual(additions(end,end-60),[])

    def test_actual_increment(self):
        with guarded(),registered():
            check_site()
            a=END+13*3600
            self.assertEqual(len(history(a,a+CADENCE)),15)
            with self.assertRaisesRegex(ValueError, "FORBIDDEN_RANGE"):
                history(a-60,a+CADENCE)
