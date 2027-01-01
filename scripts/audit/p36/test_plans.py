"""Program branches on the locked development tape and actual account policy."""
import unittest
from decimal import Decimal as D
from guard import iso
from replay import DEV, load_window, replay_guard
from plans import Session, TERMS, FEE, adverse, check_plan, number


class Plans(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        context=replay_guard(learning=True)
        cls.policy=context.__enter__()
        cls.addClassCleanup(context.__exit__,None,None,None)
        cls.tape=load_window(DEV[0])
        cls.rows=cls.tape.rows
        cls.now=cls.tape.start+3600
        cls.price=cls.rows[59].close
        cls.qty=max(TERMS["min_qty"],(TERMS["min_notional"]/cls.price//TERMS["step_size"]+1)*TERMS["step_size"])

    def new(self,mode="projection"):
        return Session(self.tape,self.policy,mode)

    def action(self,kind="submit",**extra):
        return dict(action=kind,thesis="Test only",counter="Counterexample",claim="程序分支",**extra)

    def order(self,**updates):
        p=self.price
        return self.action(signed=True,plan=dict(dict(side="long",quantity=str(self.qty),worst=str(p+100),
            stop=str(p-1550),take=str(p+1050),expires=iso(self.now+600),exit=iso(self.now+3600),
            trigger=dict(field="close",op="gte",value=str(p-500))),**updates))

    def test_observation_wait_and_unsigned_cannot_create_orders(self):
        for a,mode in [(self.order(),"observation"),({**self.order(),"signed":False},"projection"),
                       (self.action("wait",next=dict(at=iso(self.now+60))),"projection"),
                       (self.action("wait",plan=self.order()["plan"]),"projection")]:
            book=self.new(mode)
            with self.assertRaises(ValueError):
                book.decide(book.event["id"],a,"receipt")
            self.assertFalse(book.pending or book.position or book.events or book.decisions)
        obs=self.new("observation")
        obs.decide(obs.event["id"],self.action("wait",next=dict(at=iso(self.now+60)),information="Next close",
            costOfActing="Give up one observation"),"wait")
        self.assertEqual(obs.event["at"],self.now+60)
        self.assertFalse(obs.pending or obs.position or obs.events)

    def test_one_signed_version_one_fill_next_open_after_trigger(self):
        book=self.new()
        first=book.event["id"]
        a=self.order()
        self.assertTrue(book.decide(first,a,"a"))
        self.assertFalse(book.decide(first,a,"a"))
        with self.assertRaisesRegex(ValueError,"CONFLICT"):
            book.decide(first,a,"changed")
        self.assertEqual([r["type"] for r in book.events][:3],["submitted","triggered","entered"])
        self.assertEqual(book.events[1]["at"],self.now+60)
        self.assertEqual(book.events[2]["at"],self.rows[61].t)
        self.assertEqual(book.position["entry"],self.rows[61].open*(1+D("0.0004")))
        self.assertEqual(book.cash,D(10000)-book.position["entry"]*self.qty*FEE)
        self.assertEqual(book.event["at"],self.now+120)
        self.assertEqual(book.position["stop"],self.price-1550)
        self.assertEqual(book.position["take"],self.price+1050)
        self.assertEqual(len(book.checks),3)
        with self.assertRaisesRegex(ValueError,"WIDEN"):
            book.decide(book.event["id"],self.action("protect",signed=True,version=1,stop=str(self.price-1560)),"p")
        book.decide(book.event["id"],self.action("exit",signed=True,version=1),"close")
        self.assertIsNone(book.position)
        self.assertEqual(book.events[-1]["reason"],"exit")
        self.assertEqual(book.events[-1]["at"],self.rows[62].t)

    def test_price_expiry_and_tick_cap_block_new_risk(self):
        too_large=self.policy.max_target(D(10000),D(0),self.price)
        large=(too_large//TERMS["step_size"]+1)*TERMS["step_size"]
        for patch in [dict(quantity=str(large)),dict(quantity="0.00001"),dict(worst=str(self.price+D("0.01"))),
                      dict(stop="1"),dict(take="1"),dict(stop=str(self.price+200)),dict(side="both"),
                      dict(max_leverage=1),dict(expires=iso(self.now)),dict(exit=iso(self.now+14400)),dict(trigger={"field":"news"}),
                      dict(exit=iso(self.now+30)),dict(take=True)]:
            with self.subTest(keys=list(patch)),self.assertRaises(ValueError):
                book=self.new()
                book.decide(book.event["id"],self.order(**patch),"r")
        for row in [float("nan"),"Infinity",True,1,"-0","1e7","0.1%"]:
            with self.assertRaises(ValueError):
                number(row)
        book=self.new()
        book.decide(book.event["id"],self.order(worst=str(self.price-100),trigger="next_open"),"r")
        self.assertIsNone(book.position)
        self.assertEqual(book.events[-1]["reason"],"worst_price")
        book=self.new()
        book.decide(book.event["id"],self.order(expires=iso(self.now+60)),"r")
        self.assertEqual(book.events[-1]["type"],"expired")
        self.assertIsNone(book.position)

    def test_cancel_replace_only_matching_version(self):
        b=self.new()
        alarm=dict(at=iso(self.now+60))
        first=self.order(trigger=dict(field="close",op="lte",value="1"))
        b.decide(b.event["id"],{**first,"next":alarm},"a")
        self.assertEqual(b.pending["version"],1)
        bad={**first,"action":"replace","version":1,"plan":{**first["plan"],"stop":"1"}}
        with self.assertRaises(ValueError):
            b.decide(b.event["id"],bad,"bad")
        self.assertEqual(b.pending["version"],1)
        b.decide(b.event["id"],{**first,"action":"replace","version":1,"next":dict(at=iso(self.now+120))},"b")
        self.assertEqual(b.pending["version"],2)
        with self.assertRaises(ValueError):
            b.decide(b.event["id"],self.action("cancel",signed=True,version=1),"c")
        b.decide(b.event["id"],self.action("cancel",signed=True,version=2),"c")
        self.assertEqual([v["type"] for v in b.events],["submitted","replaced","submitted","cancelled"])
        self.assertFalse(b.pending or b.position)

    def test_precise_product_and_short_position(self):
        self.assertEqual(adverse(self.price,-1,D("0.0004")),self.price*D("0.9996"))
        a=self.order(side="short",stop=str(self.price+1550),take=str(self.price-1050),
                     worst=str(self.price-100),trigger="next_open")
        plan=check_plan(a["plan"],self.now,self.tape.start+14400)
        self.assertEqual(plan["direction"],-1)
        book=self.new()
        book.decide(book.event["id"],a,"r")
        self.assertEqual(book.position["qty"],-self.qty)
        self.assertEqual(book.position["entry"],self.rows[60].open*D("0.9996"))
        book.decide(book.event["id"],self.action("hold",signed=True,version=1),"hold")
        self.assertFalse(book.position or book.pending)
        self.assertTrue(book.events[-1]["type"]=="exited")

    def test_bracket_boundaries_and_same_minute_both_directions(self):
        # Engineer a bracket using a locked development minute, never a model input.
        i=next(i for i,bar in enumerate(self.rows) if i>60 and
              bar.low < bar.open < bar.open*D("1.0004")+1 < bar.high)
        bar=self.rows[i]
        for favorable in (False,True):
            b=Session(self.tape,self.policy,favorable=favorable)
            b.decide(b.event["id"],self.action("wait",information="Clock",costOfActing="Time",
                     next=dict(at=iso(bar.t))),"wait")
            a=self.order(trigger="next_open",stop=str(bar.low),worst=str(bar.high-1),take=str(bar.high),
                         expires=iso(bar.t+60),exit=iso(bar.t+120))
            # A historical tight bracket cannot be signed under this account version.
            with self.assertRaisesRegex(ValueError,"STOP_DISTANCE_TOO_SMALL"):
                b.decide(b.event["id"],a,"entry")
            self.assertFalse(b.position or b.events)

    def test_ratchet_permits_dual_touch_without_relaxing_the_account(self):
        from execution_cases import examples
        entry,tighten=examples(self.tape)["both"]
        bar=self.rows[131]
        for favorable in (False,True):
            b=Session(self.tape,self.policy,favorable=favorable)
            b.decide(b.event["id"],self.action(signed=True,plan=entry["plan"]),"entry")
            b.decide(b.event["id"],self.action("hold",signed=True,version=1,
                     next=dict(at=iso(tighten["at"]))),"hold")
            b.decide(b.event["id"],self.action("protect",version=1,signed=True,stop=tighten["stop"]),"tighten")
            self.assertIsNone(b.position)
            self.assertTrue(b.events[-1]["ambiguous"])
            self.assertEqual(b.events[-1]["reason"],"take" if favorable else "stop")
            self.assertEqual(b.events[-1]["price"],(bar.low if favorable else bar.high)*D("1.0004"))

    def test_boundary_close_no_overnight_or_reactivation(self):
        b=self.new()
        a=self.order(trigger="next_open",expires=iso(self.now+60),exit=iso(self.now+60))
        b.decide(b.event["id"],a,"cutoff")
        b.decide(b.event["id"],self.action("hold",signed=True,version=1),"keep")
        self.assertEqual(b.events[-1]["price"],self.rows[61].open*D("0.9996"))
        self.assertEqual(b.events[-1]["reason"],"time")
        b.decide(b.event["id"],self.action("pass"),"finish")
        self.assertIsNone(b.event)
        with self.assertRaisesRegex(ValueError,"NOT_CURRENT"):
            b.decide("other",a,"after")

    def test_ratchet_and_gap_cannot_improve_execution(self):
        b=self.new()
        first=self.order(trigger="next_open")
        b.decide(b.event["id"],first,"in")
        b.decide(b.event["id"],self.action("protect",signed=True,version=1,
                 stop=str(self.rows[61].open)),"tighten")
        self.assertEqual(b.events[-2]["type"],"protected")
        self.assertEqual(b.events[-1]["reason"],"gap_stop")
        self.assertEqual(b.events[-1]["price"],self.rows[61].open*D("0.9996"))

    def test_trigger_cannot_suppress_same_time_review(self):
        b=self.new()
        a={**self.order(),"next":{"at":iso(self.now+60)}}
        b.decide(b.event["id"],a,"in")
        self.assertEqual(b.event["at"],self.now+60)
        self.assertTrue(b.pending and not b.position)
        b.decide(b.event["id"],self.action("cancel",signed=True,version=1),"cancel")
        self.assertEqual(b.cash,D(10000))
        self.assertEqual([x["type"] for x in b.events],["submitted","triggered","cancelled"])

    def test_risk_recheck_on_estimated_short_fill(self):
        # A better short price can exceed the initial reservation.
        worst=self.price-1000
        amount=self.policy.max_target(D(10000),D(0),worst)//TERMS["step_size"]*TERMS["step_size"]
        self.assertGreater(amount,self.policy.max_target(D(10000),D(0),self.rows[60].open*D("0.9996")))
        a=self.order(side="short",quantity=str(amount),worst=str(worst),stop=str(worst+1500),
                     take=str(worst-1050),trigger="next_open")
        b=self.new()
        b.decide(b.event["id"],a,"signed")
        self.assertEqual(b.events[-1]["reason"],"ACCOUNT_MARGIN_LIMIT")
        self.assertFalse(b.position)
        self.assertEqual(b.cash,D(10000))
