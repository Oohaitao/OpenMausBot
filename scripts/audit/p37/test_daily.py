"""Contract probes on the registered ClickHouse source and current, paused Quant account.
Test-only instructions check the arithmetic; they are never sent to a lead or counted as decisions.
"""
import json
import unittest
from decimal import Decimal as D

from access import START, KEY_ONLY, PRODUCT, history
from clock_host import Engine
from coverage_grid import DAY, registered
from daily import Patrol, answer, day_rows
from guard import guarded, digest, iso
from plans import TERMS, FEE, CASH
from quality import check_site
from replay import ACTIVE


class Daily(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ctx=registered()
        ctx.__enter__()
        cls.addClassCleanup(ctx.__exit__,None,None,None)
        binding=guarded()
        cls.policy=binding.__enter__()
        cls.addClassCleanup(binding.__exit__,None,None,None)
        token=ACTIVE.set(True)
        cls.addClassCleanup(ACTIVE.reset,token)
        check_site()
        cls.rows=day_rows(START)
        cls.midnight=START+DAY
        cls.next=day_rows(START+DAY)

    def step(self,b,kind,**rest):
        item=dict(thesis="Arithmetic test",counter="Control only",claim="测试",change="Test condition",
                  action=kind,**rest)
        if kind not in ("wait","observe","pass"):
            item["signed"]=True
        text=json.dumps(item)
        ref=digest([b.now,text])
        result=b.submit(b.event["id"],text,ref,{})
        self.assertNotIn("error",result)
        return result

    def order(self,b,sign=1):
        px=b.visible()[-1].close
        distance=round(px*D(str(b.policy.limits.stop_min))*D("1.3")/b.policy.limits.max_leverage)
        return dict(trigger="next_open",side="long" if sign>0 else "short",
                    quantity=str(TERMS["step_size"]*3),stop=str(px-sign*distance),
                    worst=str(px+sign*round(px*D(".002"))),expires=iso(b.now+1800))

    def test_midnight_both_directions_and_deadlines(self):
        for sign in (1,-1):
            midnight=self.midnight
            b=Patrol(self.policy,midnight-900,midnight,self.rows)
            order=self.order(b,sign)
            self.step(b,"submit",plan=order)
            self.assertEqual(b.event["kind"],"entered")
            self.step(b,"hold",version=1,next=dict(at=iso(midnight+120)))
            result=b.close_interval()
            self.assertTrue(b.position)
            self.assertEqual(result["fundingUnknownAt"],[midnight])
            self.assertEqual(len(result["marks"]),15)
            carry=Patrol(self.policy,midnight,midnight+900,self.rows+self.next[:15],b)
            self.assertEqual(carry.initial,result["final"])
            self.assertEqual(carry.position,b.position)
            self.assertEqual(carry.alarm,b.alarm)
            self.assertTrue(carry.packet()["originalThesis"])
            self.step(carry,"hold",version=1,next=dict(at=iso(midnight+120)))
            self.assertEqual(carry.event["kind"],"deadline")
            self.step(carry,"exit",version=1)
            self.assertIsNone(carry.position)
            entry=b.position["entry"]
            out=carry.events[-1]["price"]
            qty=b.position["qty"]
            self.assertEqual(carry.cash,CASH+qty*(out-entry)-abs(qty)*(entry+out)*FEE)
            self.assertIsNotNone(b.position)

    def test_orphaned_alarm_and_pending_entry(self):
        t=self.midnight
        b=Patrol(self.policy,t-900,t,self.rows)
        order=self.order(b)
        order["trigger"]={"all":[dict(field="close",op="lte",value="1"),dict(field="volume",op="gte",value="0")]}
        self.step(b,"submit",plan=order)
        v=b.close_interval()
        self.assertEqual(b.cash,CASH)
        next_day=Patrol(self.policy,t,t+900,self.rows+self.next[:15],b)
        self.assertEqual(v["final"],next_day.initial)
        self.assertTrue(next_day.packet()["pending"]["trigger"]["all"])
        self.step(next_day,"cancel",version=1)
        self.step(next_day,"pass")
        self.assertEqual(next_day.close_interval()["count"],2)
        self.assertIsNotNone(b.pending)
        self.assertIsNone(next_day.pending)

    def test_cutoff_and_gap(self):
        c=Engine(self.policy)
        with self.assertRaises(ValueError):
            c.open(KEY_ONLY-300,KEY_ONLY+300)
        p=c.open(START,START+900)
        self.assertEqual(p["now"],START+60)
        q=dict(kind="evidence",include=["bars"],interval=60,products=[PRODUCT],lookback=25)
        self.assertEqual(c.handle("tool",event=p["event"]["id"],asOf=p["now"],job=q)["returned"],1)
        with self.assertRaises(ValueError):
            c.handle("tool",event=p["event"]["id"],asOf=p["now"]+60,job=q)
        with self.assertRaises(ValueError):
            c.handle("finish",asOf=p["now"])
        self.step(c.b,"observe")
        c.finish()
        with self.assertRaisesRegex(ValueError,"SKIPPED_DATA"):
            c.open(START+1800,START+2700)

    def test_malformed_order_and_replay(self):
        b=Patrol(self.policy,START+900,START+1800,self.rows[:30])
        proof=b.boundary()
        order=self.order(b)
        packet=dict(claim="测试",action="submit",thesis="Shape test",counter="Control",
                    change="Test condition",signed=True,plan=order|dict(quantity="100000000"))
        before=b.event.copy()
        denied=b.submit(before["id"],json.dumps(packet),digest(packet),{})
        self.assertIn(denied["error"],("INSUFFICIENT_MARGIN","ACCOUNT_MARGIN_LIMIT"))
        self.assertEqual(b.boundary(),proof)
        packet["uses"]=[dict(ref="unavailable",use="adopt",reason="Not provided")]
        with self.assertRaises(ValueError):
            answer(json.dumps(packet),{})
        self.step(b,"pass")
        with self.assertRaisesRegex(ValueError,"RECEIPT_CONFLICT"):
            b.decide(before["id"],packet,digest(packet))
