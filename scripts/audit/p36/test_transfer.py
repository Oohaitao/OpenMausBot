"""Decision rule boundaries and isolation of the actual development review."""
import unittest
from fractions import Fraction
from guard import ROOT, digest, load
from transfer_verdict import classify, METHOD, OPEN


class TestTransfer(unittest.TestCase):
    def test_fewer_than_eight_never_supports_or_rejects(self):
        for n in (0, 1, 6, 7):
            for total in (-100, 0, 100):
                self.assertEqual(classify(n,total),"insufficient")

    def test_unrounded_sign_at_minimum(self):
        self.assertEqual(classify(8,0),"support")
        self.assertEqual(classify(8,Fraction(-1,10**18)),"support")
        self.assertEqual(classify(8,Fraction(1,10**18)),"reject")

    def test_development_retirement_not_validation(self):
        verdict=load(ROOT/"transfer-verdict.json")
        path=ROOT/"transfer-1-result.json"
        proof=load(path)
        self.assertEqual((verdict["method"],verdict["origin"],verdict["receipt"]),(METHOD,OPEN,digest(path.read_bytes())))
        self.assertEqual([(r["window"],r["role"],r["decision"]) for r in verdict["studies"]],
                         [(5,"development","retire")])
        self.assertEqual([r["stage"] for r in proof["trace"]],["open","decide","decide","review"])
        self.assertEqual(verdict["validation"],"withdrawn_before_validation")
        self.assertEqual(verdict["decisionChanges"],[])
        self.assertIs(verdict["candidate"],False)
        self.assertEqual((proof["status"],proof["skill"]),("retired","suspended"))
