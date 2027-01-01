"""Fail-closed checks against real admission, research and request records. No holdout reader."""
import unittest

from guard import ROOT,load
from preflight import qualification,partition,require_ready
from quality import PLAN


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.final=load(ROOT/"research-closed.json")
        self.review=load(ROOT/"transfer-verdict.json")
        self.requests=load(ROOT/"preflight-requests.json")

    def test_no_candidate_after_retirement(self):
        reasons=qualification(self.final,self.review,self.requests)
        self.assertEqual(reasons,["NO_RETAINED_METHOD","NO_FROZEN_REVISION","NO_PAIRED_PROJECTION"])
        with self.assertRaisesRegex(ValueError,"NO_RETAINED_METHOD"):
            require_ready(self.final,self.review,self.requests)

    def test_no_self_endorsement_or_promotion_via_changed_metadata(self):
        self.final["methods"][-1]["status"]="available"
        self.review["candidate"]=True
        self.review["validation"]="support"
        self.requests["controls"]["templates"]["eligibleRevision"]=self.review["method"]
        with self.assertRaisesRegex(ValueError,"EVIDENCE_DRIFT"):
            require_ready(self.final,self.review,self.requests)

    def test_missing_window_and_unchanged_observation_do_not_qualify(self):
        self.assertFalse(self.review["decisionChanges"])
        self.assertEqual(self.review["studies"][0]["role"],"development")
        self.review["studies"][0]["role"]="validation"
        with self.assertRaises(ValueError):
            qualification(self.final,self.review,self.requests)

    def test_window_swap_repetition_overlap_or_removal_denied(self):
        verified=partition(PLAN)
        self.assertEqual((verified["M"],verified["N"]),(22,12))
        starts=PLAN["holdout"]
        for changed in (starts[:-1],starts[::-1],starts[:-1]+starts[:1],PLAN["development"][:1]+starts[1:]):
            with self.assertRaises(ValueError):
                partition(PLAN|dict(holdout=changed,N=len(changed)))

    def test_policy_or_unseen_attribution_cannot_be_waived(self):
        self.requests["policyVersion"]="obsolete"
        with self.assertRaises(ValueError):
            qualification(self.final,self.review,self.requests)
        self.final["validationStarted"]=True
        with self.assertRaises(ValueError):
            qualification(self.final,self.review,self.requests)
