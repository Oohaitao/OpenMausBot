"""Do not turn truncated observation into a lead decision or an unconditional cash result."""
import unittest
from guard import ROOT,load
from replay import replay_guard
from timing_cutoff import recover


class CutoffTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        s=replay_guard(learning=True)
        cls.policy=s.__enter__()
        cls.addClassCleanup(s.__exit__,None,None,None)

    def test_receipt_boundary_remains_incomplete(self):
        source=load(ROOT/"plans-3-failure.json")
        with self.assertRaisesRegex(ValueError,"SCOPE"):
            recover(self.policy,source)
        out=load(ROOT/"plans-3-result.json")
        self.assertFalse(out["complete"])
        self.assertEqual(out["traces"],source["traces"])
        self.assertEqual(len(out["traces"]),16)
        self.assertEqual(out["traces"][-1]["action"],"wait")
        self.assertTrue(out["missing"]["at"]>out["traces"][-1]["asOf"])
        self.assertFalse(out["results"][0]["record"]["active"])

    def test_cannot_drop_or_relabel_signed_history(self):
        source=load(ROOT/"plans-3-failure.json")
        for patch in (dict(traces=source["traces"][:-1]),dict(results=[{}]),
                      dict(traces=[*source["traces"][:-1],source["traces"][-1]|dict(action="pass")])):
            with self.assertRaises(ValueError):
                recover(self.policy,source|patch)

    def test_terminal_nonfill_and_closure_but_not_pending_risk(self):
        from timing_cutoff import settled
        from settlement import report,reconcile
        from execution_cases import examples
        from replay import DEV,load_window
        tape=load_window(DEV[0])
        rows=examples(tape)
        for k in ("over","expired","withdraw","gap","last"):
            actual=report(reconcile(tape,self.policy,rows[k]))
            self.assertTrue(settled(actual,tape.start+14400))
            self.assertFalse(settled(actual|{"events":actual["events"][:-1]},tape.start+14400))
