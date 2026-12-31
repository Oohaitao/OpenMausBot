"""Pre-registered advancement and chronological accounting tests. Arithmetic only."""
import unittest
from decimal import Decimal as D

from advance import (assess, portfolio, policy, checked_tape, basis, status, build, verify_eligibility)
from reserve import load, root, schedule, split
from scenario_review import branch, get_clickhouse_client, audited
from investment.scenario import timestamp, Directive


def summary(values,dd=0):
    return dict(net=str(sum(map(D,values))),blocks=list(map(str,values)),drawdown=str(dd))


def check_case(base,stress,old=None,failures=0,impacts=0,n=12):
    old=old or summary([0,0,0])
    return assess(dict(V0=dict(base=old,conservative=old),V2=dict(base=base,conservative=stress)),
                  n,impacts,failures)


class Frozen(unittest.TestCase):
    def test_neither_zero_nor_a_single_positive_block_can_pass(self):
        for xs in ([0,0,0],[5,-1,-1],[5,2,-7]):
            self.assertFalse(check_case(summary(xs),summary([0,0,0]))["pass"])
        self.assertTrue(check_case(summary([".00000000001","1",0]),summary([0,0,0]))["pass"])

    def test_limits_both_scenarios_both_cost_rules_and_experience_gate(self):
        b=summary([10,15,0],25)
        s=summary([0,0,0],25)
        self.assertTrue(check_case(b,s,impacts=2)["pass"])
        self.assertFalse(check_case(b,s,impacts=2)["needV1"])
        self.assertTrue(check_case(b,s,impacts=3)["needV1"])
        for u,v in ((summary([10,16,0]),s),(b,summary(["-.1",0,0])),
                    (b,summary([0,0,0],26)),(summary([10,10,0],26),s)):
            self.assertFalse(check_case(u,v)["pass"])
        self.assertFalse(check_case(b,s,n=3)["pass"])
        self.assertFalse(check_case(b,s,failures=1)["pass"])
        self.assertFalse(check_case(summary([1,1,0],101),s,old=summary([0,0,0],95))["pass"])

    def test_portfolio_carries_realized_profit_and_floating_highs(self):
        with self.assertRaises(ValueError):
            portfolio([])
        def make(t,net,peak):
            return {"equity":[[t,str(peak)],[t+1,str(10000+net)]],"pnl":str(net),
                    "unresolved":[],"duplicates":0,"exposure":"0"}
        rows=[make(1,12,10015),make(3,-10,10050),make(5,3,10003)]
        value=portfolio(rows)
        self.assertEqual(value["blocks"],["12","-10","3"])
        self.assertEqual(value["net"],"5")
        self.assertEqual(D(value["drawdown"]),D(60)*10000/D(10062))
        with self.assertRaises(ValueError):
            portfolio(rows[::-1])
        for field,bad in [("pnl",None),("exposure","0.001"),("duplicates",1),("unresolved",["unknown"])]:
            with self.assertRaises(ValueError):
                portfolio([*rows[:2],dict(rows[2],**{field:bad})])

    def test_original_benchmark_still_hash_locked(self):
        current=policy()
        self.assertEqual(current["primary"],load(root/"promotion.json")["primary"])
        self.assertEqual(split(12),[0]*4+[1]*4+[2]*4)
        self.assertTrue(all(i in schedule() for i in load(root/"reserve-clocks.json")["starts"]))

    def test_no_action_on_uncertain_or_unapproved_fixtures(self):
        self.assertIsNone(build(None,1,2,40000,"W03"))
        proposal={"side":"long","stop":48700,"take":49700,"limit":49100,"lots":10,
                  "source":"ask","direction":"below","price":49000,"life":60}
        for key,bad in (("side","x"),("source","bid"),("stop",49100),("take",49200),("lots",50),
                        ("price",50000),("life",0),("direction","above")):
            with self.assertRaises(ValueError):
                build(dict(proposal,**{key:bad}),200,9000,49500,"W03")
        entry=build(proposal,200,9000,49500,"W03")
        self.assertEqual(entry.plan.trigger.source,"ask")
        self.assertEqual(entry.plan.start,200)
        self.assertEqual(entry.plan.until,3800)

    def test_real_development_path_has_no_unbacked_effects(self):
        market=get_clickhouse_client()
        tape=branch(market,{},"W03-target")
        out=audited(tape)
        for value in out["scenarios"].values():
            verify_eligibility(tape,value)
            self.assertEqual(status(value),"estimated")
            self.assertTrue(len(value["orders"])>0)
            with self.assertRaises(ValueError):
                verify_eligibility(tape,dict(value,orders=value["orders"]*2))
        p=next(d for d in tape.events if type(d)==Directive)
        self.assertLess(timestamp(p),tape.end*1000)
        self.assertEqual(checked_tape(tape),basis(tape))
