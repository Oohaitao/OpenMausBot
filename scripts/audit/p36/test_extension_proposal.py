import unittest
from copy import deepcopy
from guard import ROOT, load
from extension_proposal import source
from formation_verify import portable
from replay import DEV, replay_guard


class Proposal(unittest.TestCase):
    def test_only_closed_sixth_path_is_revealed(self):
        with replay_guard(learning=True) as policy:
            rec=source(policy)
        self.assertEqual(rec["cutoff"],DEV[5]+14400)
        self.assertEqual(len(rec["decisions"]),16)
        self.assertEqual([(t["side"],t["outcome"]) for t in rec["closedTrades"]],
                         [("short","profit"),("short","loss")])
        self.assertEqual(set(rec),{"decisions","events","cashAfterFees","fees","cashBenchmark","cutoff","closedTrades"})
        self.assertFalse(any({"plan","signedBy","by","receipt"} & e.keys() for e in rec["events"]))

    def test_no_future_context_or_numeric_rule(self):
        from guard import PRIVATE
        from paired_receipts import decode
        receipt=load(ROOT/"formation-2-result.json")["review"]["receipt"]
        folder=PRIVATE/"formation-2"
        f,=[f for f in folder.glob("review-*.summary") if load(f)["receipt"]==receipt]
        actual=decode(load(f.with_suffix(".response"))["reply"]["text"])
        self.assertIsNotNone(portable(actual,16))
        for k,v in (("source",17),("rule","Repeat at 20"),("field","tradeNow")):
            bad=deepcopy(actual)
            bad["lesson"][k]=v
            with self.assertRaises(ValueError):
                portable(bad,16)
        self.assertIsNone(portable(dict(claim="不保留",review="Insufficient",decision="none"),16))

    def test_actual_proposal_and_signed_context(self):
        from extension_context import audit
        documented=load(ROOT/"extension-context.json")
        self.assertEqual(audit(), documented)
        self.assertEqual(documented["atSubmission"]["volumeRank"],2)
        self.assertTrue(documented["atSubmission"]["lowerLow"])
        self.assertTrue(documented["positiveDeltaAtTrigger"])
        self.assertFalse(documented["holdoutAuthorized"])
