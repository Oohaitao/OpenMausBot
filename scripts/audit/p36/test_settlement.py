"""Only engineering controls, using the actual first development tape and current policy."""
import json
import unittest
from decimal import Decimal as D

from guard import iso
from timing import START, DELAY, pair
from replay import DEV,load_window,replay_guard
from settlement import run_cases, outcome, reconcile
from settlement_ref import calculate
from execution_cases import examples


class SettlementTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scope=replay_guard(learning=True)
        cls.policy=scope.__enter__()
        cls.addClassCleanup(scope.__exit__,None,None,None)
        cls.tape=load_window(DEV[0])
        cls.cases=examples(cls.tape)

    def test_full_reference_and_costs_on_original_minutes(self):
        for name,commands in self.cases.items():
            with self.subTest(name=name):
                for slip in (D("0.0004"),D("0.0017")):
                    paths=reconcile(self.tape,self.policy,commands,slip=slip)
                    for row in paths:
                        self.assertEqual(len(row.marks),240)
                        self.assertTrue(row.drawdown>=0)
                        self.assertEqual(row.marks[-1][2],0)
                        self.assertTrue(all(x[2]>=self.tape.start+3600 for x in row.events))
                        self.assertTrue(row.fees>=0)
                        self.assertEqual(row.equity,row.marks[-1][-1])

    def test_terminal_states_and_brackets(self):
        cases=run_cases(self.tape,self.policy)
        self.assertEqual(cases["tight"]["fills"],0)
        self.assertEqual(cases["tight"]["events"][0]["reason"],"STOP_DISTANCE_TOO_SMALL")
        self.assertEqual(cases["both"]["ambiguous"],1)
        self.assertLess(D(cases["both"]["lowerPct"]),D(cases["both"]["upperPct"]))
        self.assertEqual(cases["gap"]["events"][-1]["reason"],"gap_stop")
        self.assertEqual(cases["over"]["events"][-1]["reason"],"worst_price")
        self.assertEqual(cases["expired"]["events"][-1]["type"],"expired")
        self.assertEqual(cases["withdraw"]["fills"],0)
        self.assertEqual(cases["replace"]["fills"],1)
        self.assertEqual(cases["invalid_replacement"]["fills"],1)
        self.assertEqual(cases["last"]["events"][-1]["at"],self.tape.start+14340)
        self.assertGreater(D(cases["floating"]["drawdownPct"]),0)

    def test_reference_charges_fee_on_first_open_and_exits_at_boundary(self):
        row=calculate(self.tape,self.policy,self.cases["last"],D(10000),D(".0004"),set())
        self.assertNotEqual(row.equity,D(10000))
        self.assertEqual(row.marks[59][-1],10000)
        self.assertEqual(row.marks[59][2],0)
        self.assertLess(row.marks[60][1],10000)
        self.assertEqual(row.events[-1][2],self.tape.start+14340)

    def test_outcomes_distinguish_failure_and_wait(self):
        for a,b,c,fail,expected in [
            (-1,-2,0,False,("effective_wait","wrong_action")),
            (0,2,-1,False,("missed_gain","flat")),
            (0,0,0,True,("unresolved","system_failure")),
            (0,0,0,False,("equal","flat")),
            (2,-1,-2,False,("costly_wait","positive_action"))]:
            self.assertEqual(outcome(a,b,c,fail),expected)

    def test_early_or_unbound_command_is_rejected(self):
        command=self.cases["last"][0]
        with self.assertRaisesRegex(ValueError,"OUTSIDE_WINDOW"):
            reconcile(self.tape,self.policy,[command|dict(at=self.tape.start+3540)])
        with self.assertRaisesRegex(ValueError,"RECEIPT_CONFLICT"):
            reconcile(self.tape,self.policy,[command,command|dict(version=2)])
        row,=reconcile(self.tape,self.policy,self.cases["unsigned"])
        self.assertEqual(row.fees,0)
        self.assertEqual(row.events[0].reason,"unsigned")

    def test_dual_signature_strictly_precedes_both_and_covers_both(self):
        original=dict(action="compare",thesis="Program only",counter="Missing market",claim="验程序",
            signed=True,information="Next close",costOfActing="Unseen outcome",
            starts=[iso(START),iso(START+DELAY)],
            plan=self.cases["last"][0]["plan"]|dict(expires=iso(START+DELAY+60),exit=iso(START+DELAY+120)))
        for change in (dict(starts=original["starts"][1:]),dict(signed=False),
                dict(plan=original["plan"]|dict(expires=iso(START+DELAY))),
                dict(plan=original["plan"]|dict(quantity="1000"))):
            with self.assertRaises(ValueError):
                pair(self.policy,json.dumps(original|change))
        self.assertEqual(pair(self.policy,json.dumps(original)),original)
        self.assertIsNone(pair(self.policy,json.dumps(dict(action="pass",thesis="Skip",counter="Alternative",claim="放弃"))))
