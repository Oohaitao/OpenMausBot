"""Only exposed W11. These branch inputs never count as lead choices."""
import copy
from unittest import TestCase
from prospect_read import get_clickhouse_client, development, preview
from prospect_execution import study, checked, validate, owner, native, Sample, Market, Directive, ticket_for
from reserve import stamp


class Execution(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db=get_clickhouse_client()
        cls.s=development()
        cls.frames=[preview(cls.db,cls.s,i)["facts"] for i in range(3)]

    def test_only_first_strict_visible_close_and_fresh_execution_are_eligible(self):
        f=self.frames[1]
        proposal=dict(mode="calibrated",side="long",lots=3,trigger=0,limit=0,stop=48000,take=49200)
        t=ticket_for(f,1,proposal)
        self.assertEqual(t["price"],48323.4)
        self.assertEqual(t["limit"],48429.7)
        tape=study(self.db,self.s,f,t,"dev-w11-long")
        events=[e for e in tape.events if isinstance(e,Market)]
        self.assertEqual(len(events),13)
        self.assertEqual(events[0].observed,f["activate"]+180)
        self.assertEqual(events[-1].observed,f["expiry"]-180)
        self.assertTrue(all(len(e.bars)==21 and e.at==e.visible>=e.observed for e in events))
        result=checked(tape,owner())
        self.assertTrue(result["base"]["orders"])
        for r in result.values():
            trigger=next(e["triggered"] for e in r["transitions"] if e["reason"]=="triggered")
            self.assertEqual(trigger,events[3].visible)
            if r["orders"]:
                self.assertGreater(r["orders"][0]["observed"],trigger*1000)
                wrong=copy.deepcopy(r)
                wrong["orders"][0]["triggered"]-=1
                with self.assertRaises(ValueError):
                    validate(tape,wrong)
                wrong=copy.deepcopy(r)
                wrong["orders"]=[]
                with self.assertRaises(ValueError):
                    validate(tape,wrong)
        self.assertGreater(native([(tape,r) for r in result.values()])["matched"],0)

    def test_cannot_convert_cash_misses_or_old_watch_to_entry(self):
        f=self.frames[0]
        cash=study(self.db,self.s,f,None,"cash")
        self.assertTrue(all(isinstance(e,Sample) for e in cash.events))
        for r in checked(cash).values():
            self.assertFalse(r["orders"])
            self.assertEqual(float(r["pnl"]),0)
        for mode in ["range","calibrated","confirmAbove","above","now"]:
            p=dict(mode=mode,side="long",lots=2,trigger=0,limit=0,stop=48000,take=50200)
            if mode in ("confirmAbove","above","now"):
                p.update(limit=48500,trigger=0 if mode=="now" else 48500)
            t=ticket_for(f,0,p)
            tape=study(self.db,self.s,f,t,"check-"+mode)
            for result in checked(tape).values():
                self.assertEqual(bool(result["orders"]),mode=="now")
                self.assertFalse(result["unresolved"])
            self.assertEqual(sum(isinstance(e,Directive) for e in tape.events),1)

    def test_short_limit_must_change_and_never_expand_the_signed_risk(self):
        f=self.frames[0]
        p=dict(mode="range",side="short",lots=2,trigger=0,limit=0,stop=48800,take=47800)
        t=ticket_for(f,0,p)
        q=ticket_for(f,0,{**p,"mode":"calibrated"})
        self.assertLess(q["limit"],t["limit"])
        self.assertEqual(q["price"],t["price"])
        self.assertEqual(q["source"],"close")
        paths=[]
        for plan in [q,t]:
            tape=study(self.db,self.s,f,plan,"short")
            paths.append(checked(tape))
        self.assertTrue(any(r["orders"] for r in paths[0].values()))
        for change in [dict(lots=100),dict(stop=46000),dict(life=12),dict(price=49000)]:
            with self.assertRaises(ValueError):
                study(self.db,self.s,f,{**q,**change},"bad")
        self.assertEqual(self.s["end"],stamp("2026-12-30T22:45Z"))
