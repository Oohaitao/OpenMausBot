"""Program-only controls. Never show these decisions to either lead session."""
import json
from decimal import Decimal as D
import unittest
from extension_book import Book, All, point
from extension_engine import frame
from extension_reference import condition as independent
from extension_settlement import reconcile
from extension_tape import STARTS, admitted, load_window, prefix, market, tool, verify_scope
from guard import ROOT, load, stamp, iso, digest
from plans import CASH, TERMS, SLIPS
from quality import PLAN, BAR, FLOW
from settlement_ref import calculate


class EngineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        guard=admitted(0)
        cls.policy=guard.__enter__()
        cls.addClassCleanup(guard.__exit__,None,None,None)
        cls.tape=load_window(STARTS[0])
        cls.start=cls.tape.start
        cls.now=cls.start+3600
        cls.x=cls.tape.rows[59].close
        cls.tests=[dict(field="volume",op="gte",value="0"),dict(field="low",op="gt",value="1")]

    def plan(self,sign=1,**extra):
        limits=self.policy.limits
        gap=self.x*(D(str(limits.stop_min))+D(str(limits.stop_risk)))/2/limits.max_leverage
        return dict(side="long" if sign==1 else "short",quantity=str(TERMS["step_size"]*3),
            trigger={"all":self.tests},worst=str(self.x+sign*100),stop=str(self.x-sign*round(gap)),
            expires=iso(self.now+600),exit=iso(self.now+900)) | extra

    def command(self,plan):
        return dict(action="submit",plan=plan,signed=True,version=1,receipt=digest(plan),at=self.now)

    def test_frozen_times_and_cross_window_rejected_before_query(self):
        cal=load(ROOT/"extension-calendar.json")
        for t in [*cal["holdout"],*PLAN["holdout"],*PLAN["development"]]:
            with self.assertRaisesRegex(ValueError,"UNREGISTERED"):
                load_window(stamp(t))
        for n in (-1,2,False,True,12):
            with self.assertRaises(ValueError):
                verify_scope(n,cal)
        with self.assertRaisesRegex(ValueError,"UNREGISTERED"):
            load_window(STARTS[1])
        with self.assertRaisesRegex(ValueError,"CROSS_WINDOW"),admitted(0):
            pass
        with self.assertRaisesRegex(ValueError,"CHANGED_PARTITION"):
            verify_scope(0,cal | {"holdoutAuthorized":True})

    def test_tools_and_closed_minutes(self):
        v=prefix(self.tape,60)
        self.assertEqual(frame(self.policy,self.tape,60)["market"],market(v))
        for name in (BAR,FLOW,"derived"):
            request=dict(source=name,start=self.start,end=self.now,minutes=15)
            self.assertEqual(len(tool(v,request)["data"]),4)
            for mutation in ({"source":"book"},{"end":self.now+60},{"start":self.start-60},
                             {"minutes":True},{"minutes":4},{"extra":0}):
                with self.assertRaises(ValueError):
                    tool(v,request|mutation)
        with self.assertRaises(ValueError):
            prefix(self.tape,241)
        with self.assertRaises(ValueError):
            point(self.tape,self.policy,[],"review")
        p=point(self.tape,self.policy,[])
        self.assertFalse(p["summary"]["active"])
        self.assertEqual(p["replay"]["closedTrades"],[])
        self.assertNotIn("proof",json.dumps(p["replay"]))

    def test_strict_comparisons_on_the_same_bar(self):
        for bar in self.tape.rows[:60]:
            for field in ("close","delta"):
                for op,expected in (("lt",False),("lte",True),("gt",False),("gte",True)):
                    atom=dict(field=field,op=op,value=format(getattr(bar,field),"f"))
                    test={"all":[self.tests[0],atom]}
                    self.assertEqual(All(test).fires(bar),expected)
                    self.assertEqual(independent(test,bar),expected)
            # A positive delta on one minute must never satisfy a later negative minute.
            test={"all":[dict(field="delta",op=op,value="0") for op in ("lt","gt")]}
            self.assertFalse(All(test).fires(bar))
            self.assertFalse(independent(test,bar))

    def test_bad_conjunction_and_unsigned_or_outside_risk(self):
        a,b=self.tests
        for tests in ([],[a],[a,a],[a,b|{"op":"neq"}],[a,b|{"field":"future"}],
                      [a,b|{"value":"NaN"}],[a,b|{"value":"1.00001"}],[a,{"all":[a,b]}]):
            with self.assertRaises(ValueError):
                All({"all":tests})
        for change in (dict(signed=False),dict(plan=self.plan(stop=str(self.x-1))),
                       dict(plan=self.plan(take=str(self.x+101))),dict(plan=self.plan(quantity="10000"))):
            b=Book(self.tape,self.policy)
            with self.assertRaises(ValueError):
                b.decide(b.event["id"],dict(action="submit",claim="测试",thesis="Control",counter="Control",
                                            plan=self.plan(),signed=True)|change,"check")
            self.assertFalse(b.pending or b.events or b.position or b.decisions)

    def test_entry_next_open_costs_and_replay_stability(self):
        statuses=[]
        for sign in (1,-1):
            plan=self.plan(sign)
            for slip in SLIPS:
                result,=reconcile(self.tape,self.policy,[self.command(plan)],slip=slip)
                self.assertEqual(result.events[1].type,"triggered")
                self.assertEqual(result.events[1].at,self.now+60)
                self.assertEqual(result.events[2].at,self.now+60)
                self.assertIn(result.events[2].type,("entered","not_filled"))
                if result.events[2].type=="entered":
                    self.assertEqual(result.events[2].price,self.tape.rows[61].open*(1+sign*slip))
                    self.assertGreater(result.fees,0)
            p=point(self.tape,self.policy,[])
            obj=dict(action="submit",signed=True,thesis="Control",counter="Control",claim="测试",plan=plan)
            step=dict(text=json.dumps(obj),receipt=digest(obj),id=p["id"],at=self.now)
            after=point(self.tape,self.policy,[step])
            self.assertEqual(after,point(self.tape,self.policy,[step]))
            self.assertEqual(after["n"],62)
            base,=reconcile(self.tape,self.policy,[self.command(plan)])
            status=base.events[2].type
            statuses.append(status)
            self.assertEqual(after["replay"]["event"],status)
            self.assertEqual(after["replay"]["closedTrades"],[])
            phases=["submit","trigger"]+(["fill"] if status=="entered" else [])
            self.assertEqual([e["phase"] for e in after["summary"]["checks"]],phases)
            if status=="not_filled":
                self.assertFalse(after["summary"]["active"])
                self.assertEqual(D(after["replay"]["cash"]),CASH)
        self.assertIn("entered",statuses)

    def test_original_scalar_outcomes_and_expiration_precedence(self):
        for trigger in ("next_open",dict(field="volume",op="gte",value="0")):
            cmd=self.command(self.plan(trigger=trigger))
            actual,=reconcile(self.tape,self.policy,[cmd])
            self.assertEqual(actual,calculate(self.tape,self.policy,[cmd],CASH,SLIPS[0],set()))
        cmd=self.command(self.plan(expires=iso(self.now+60)))
        result,=reconcile(self.tape,self.policy,[cmd])
        self.assertEqual([e.type for e in result.events],["submitted","expired"])
        self.assertEqual(result.equity,CASH)
        self.assertEqual(result.fees,0)

    def test_replace_and_cancel_after_simultaneous_trigger(self):
        b=Book(self.tape,self.policy)
        obj=dict(action="submit",signed=True,thesis="Control",counter="Control",claim="测试",
                 plan=self.plan(),next=dict(at=iso(self.now+60)))
        b.decide(b.event["id"],obj,"submit")
        self.assertEqual(b.event["kind"],"review_at_trigger")
        with self.assertRaises(ValueError):
            b.decide(b.event["id"],obj|dict(action="replace",version=2),"wrong")
        b.decide(b.event["id"],obj|dict(action="replace",version=1,next=dict(at=iso(self.now+120))),"replace")
        self.assertEqual(b.pending["version"],2)
        b.decide(b.event["id"],dict(action="cancel",version=2,signed=True,
                 claim="测试",thesis="Control",counter="Control"),"cancel")
        self.assertFalse(b.position or b.pending)
        self.assertEqual(b.cash,CASH)
