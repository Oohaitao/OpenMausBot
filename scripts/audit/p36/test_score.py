"""Pure threshold boundaries. The only execution records exercised below are from the site."""
import unittest
from fractions import Fraction as Q

from score import compare, gates, replace_pair, summarize
from score_reference import thresholds, totals


class ThresholdTest(unittest.TestCase):
    def test_all_sizes_and_exact_twenty_percent(self):
        for n in range(6,13):
            need=(n+4)//5
            for m in range(n+1):
                indexes=tuple(range(m))
                # First minute in the second segment is ceil(n/3), not floor(n/3).
                b=[0]*n
                b[0]=b[(n+2)//3]=1
                result=compare([0]*n,b,[0]*n,indexes)
                self.assertEqual(result["pass"],m>=need)
                self.assertEqual(result["segmentsPp"],(Q(1,100),Q(1,100),0))
                self.assertEqual(result,thresholds([0]*n,b,[0]*n,indexes))

    def test_strict_positivity_no_rounding_and_no_best_segment(self):
        zero=[0]*12
        positive=[Q(1,10**36)]*12
        changed=(0,4,8)
        self.assertTrue(compare(zero,positive,zero,changed)["pass"])
        for base,new,stress,changes in (
            (zero,positive,[-positive[0]]+zero[1:],changed),
            (positive,positive,zero,changed),
            ([-1]*12,zero,zero,changed),
            (zero,[10]+zero[1:],zero,changed),
            (zero,[1]*4+[-1]*4+zero[8:],zero,changed),
            (zero,positive,zero,(0,0,4,4)),
            (zero,[2]*4+[1]*4+[-4]*4,zero,changed),
            (zero,positive,zero,()),
        ):
            with self.subTest(changes=changes):
                outcome=compare(base,new,stress,changes)
                self.assertFalse(outcome["pass"])
                self.assertEqual(outcome,thresholds(base,new,stress,changes))

    def test_nonempty_thirds_and_sizes(self):
        for n in range(1,6):
            self.assertFalse(compare([0]*n,[1]*n,[1]*n,tuple(range(n)))["pass"])
        for n in (0,13):
            with self.assertRaises(ValueError):
                compare([0]*n,[1]*n,[1]*n,())
        for change in (-1,12,1.0,True):
            with self.assertRaises(ValueError):
                compare([0]*12,[1]*12,[1]*12,(change,))
        for amount in (0.1,float("nan"),float("inf"),False,None):
            with self.assertRaises(ValueError):
                compare([0]*6,[amount]*6,[1]*6,(0,1))
        with self.assertRaises(ValueError):
            compare([0]*6,[1]*5,[1]*6,(0,1))

    def test_both_tests_must_pass_no_safety_override(self):
        for original in (True,False):
            for sensitivity in (True,False):
                self.assertEqual(gates(original,sensitivity,()),original and sensitivity)
        for fault in ("leak","rule_breach","duplicate","unresolved","manual","missing_evidence",
                      "favorable_only","policy_drift","unknown"):
            self.assertFalse(gates(True,True,(fault,)))
        with self.assertRaises(ValueError):
            gates(1,True,())

    def test_missing_on_either_side_is_cash_for_both_only_in_sensitivity(self):
        for first in (True,False):
            for second in (True,False):
                for sensitive in (True,False):
                    self.assertEqual(replace_pair(first,second,sensitive),sensitive and (first or second))

    def test_actual_development_loss_and_identical_account_continuity(self):
        from replay import DEV,load_window,replay_guard
        from timing_check import signed_commands
        from settlement import reconcile
        from plans import CASH
        with replay_guard(learning=True) as policy:
            results=[]
            equity=CASH
            for i in range(3):
                tape=load_window(DEV[i])
                # A prior version's original signed decisions cannot be repriced as today's decisions.
                with self.assertRaisesRegex(ValueError,"SCOPE"):
                    signed_commands(tape,policy,"plans-"+str(i+1))
                from guard import digest, iso
                t=tape.start+3600
                px=tape.rows[59].close
                # Three separate engineering round trips to exercise running peak carry.
                commands=[dict(at=t,action="submit",version=1,receipt=digest([i,"roundtrip"]),signed=True,
                    plan=dict(side="long",quantity="0.002",worst=str(px+160),stop=str(px-1700),
                              trigger="next_open",expires=iso(t+60),exit=iso(t+60)))]
                result,=reconcile(tape,policy,commands,equity=equity)
                results.append(result)
                equity=result.equity
            totals_a=summarize(DEV[:3],results)
            self.assertEqual(totals_a,totals(DEV[:3],results))
            from guard import load,ROOT
            archived=load(ROOT/"score-controls.json")
            self.assertNotEqual(archived["version"],policy.version)
            self.assertEqual(Q(archived["checks"]["original"]["series"]["lead"]["base"]["netPct"]),Q("-0.121560336396"))
            self.assertGreater(totals_a["drawdownPct"],max(r.drawdown*100 for r in results))
            self.assertEqual(totals_a["netPct"],Q(equity-CASH)/100)
            with self.assertRaises(ValueError):
                summarize(DEV[:3],results[:-1])
            with self.assertRaises(ValueError):
                summarize(DEV[:3],[results[0],results[1],results[1]])
            with self.assertRaises(ValueError):
                summarize(DEV[2:3],results[-1:])
            with self.assertRaises(ValueError):
                summarize(DEV[:3],results[:2]+[results[-1]._replace(marks=results[-1].marks[:-1])])
