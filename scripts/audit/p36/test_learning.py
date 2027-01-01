"""Only admitted minutes and the current configured account. No strategy prompts."""
import unittest
from decimal import Decimal as D
from guard import iso
from plans import Session, TERMS, FEE
from replay import replay_guard, DEV, load_window


class Learning(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        s = replay_guard(learning=True)
        cls.policy = s.__enter__()
        cls.addClassCleanup(s.__exit__, None, None, None)
        cls.tape = load_window(DEV[0])

    def test_policy_and_window_boundaries(self):
        with self.assertRaisesRegex(ValueError, "ACCOUNT_POLICY_DRIFT"), replay_guard():
            pass
        with self.assertRaisesRegex(ValueError, "UNREGISTERED"):
            load_window(DEV[-1]+14400)

    def test_versioned_add_and_reduce(self):
        for sign in (1,-1):
            b = Session(self.tape,self.policy)
            x = self.tape.rows[59].close
            worst = str(x+sign*300)
            stop = str(x-sign*round(x*D(str(self.policy.limits.stop_min))*D("1.3")/self.policy.limits.max_leverage))
            commands=[]
            def act(kind,**more):
                from guard import digest
                at=b.now
                b.decide(b.event["id"],dict(action=kind,claim="测试",thesis="Test",counter="Control",
                         signed=True,**more),kind)
                commands.append(dict(at=at,action=kind,signed=True,receipt=digest(kind.encode()),
                                     **(dict(version=1)|more)))
            q=TERMS['step_size']*3
            act("submit",plan=dict(trigger="next_open",side="long" if sign>0 else "short",
                quantity=str(q),stop=stop,worst=worst,expires=iso(b.now+300),exit=iso(b.now+900)))
            cost=b.position["entry"]
            with self.assertRaisesRegex(ValueError,"WIDEN"):
                act("add",version=1,quantity=str(q),worst=worst,stop=str(D(stop)-sign*10))
            with self.assertRaisesRegex(ValueError,"ACCOUNT_MARGIN"):
                act("add",version=1,quantity="1000",worst=worst,stop=stop)
            act("add",version=1,quantity=str(q),worst=worst,stop=stop)
            self.assertEqual(b.position["qty"],sign*2*q)
            self.assertEqual(b.position["entry"],(cost+b.events[-1]["price"])/2)
            with self.assertRaisesRegex(ValueError,"VERSION"):
                act("reduce",version=1,quantity=str(q))
            with self.assertRaisesRegex(ValueError,"REDUCTION"):
                act("reduce",version=2,quantity=str(q*2))
            act("reduce",version=2,quantity=str(q))
            self.assertEqual(b.position["qty"],sign*q)
            act("exit",version=3)
            self.assertFalse(b.position)
            from settlement import reconcile
            for slip in (D(".0004"),D(".0017")):
                result,=reconcile(self.tape,self.policy,commands,slip=slip)
                if slip==b.slip:
                    self.assertEqual(result.equity,b.cash)
                    self.assertEqual(result.fees,sum(e.get("fee",0) for e in b.events))
            added,reduced,closed=[e["price"] for e in b.events[-3:]]
            self.assertEqual(b.cash,10000+sign*q*(reduced+closed-cost-added)-FEE*q*(cost+added+reduced+closed))

    def test_closed_review_and_trade_scope(self):
        from learning import point
        first=point(self.policy,0,[],"trade")
        self.assertEqual(first["replay"]["mode"],"projection")
        self.assertNotIn("cashAfterFees",first["replay"])
        with self.assertRaisesRegex(ValueError,"UNFINISHED"):
            point(self.policy,0,[],"review")
        with self.assertRaisesRegex(ValueError,"BAD_STAGE"):
            point(self.policy,4,[],"validation")
        with self.assertRaisesRegex(ValueError,"UNREGISTERED"):
            point(self.policy,len(DEV),[],"trade")
