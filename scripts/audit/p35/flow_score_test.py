"""Only the already seen W01 is used. No new evaluation access."""
import unittest
from flow_read import bands, get_clickhouse_client, stamp
from flow_score import study, recompute, choices, review, final_gate
from flow_external import proxy
from conditional_odds import calendar_group, prior
from reserve_score import ledger
from advance import status


class Selection(unittest.TestCase):
    def test_signed_tickets_not_observations(self):
        db=get_clickhouse_client()
        start=stamp("2026-12-23T16:30Z")
        f=bands(db,start,0)
        for p in f["method"]["menu"]:
            value={k:p[k] for k in ("side","source","direction","price","limit","stop","take","life")}
            value["lots"]=2
            choice="act" if p["direction"]=="now" else "commit"
            row={"choice":choice,"instruction":value,"alternative":None,"error":None,"arm":"V2",
                 "decision":{"select":p["id"],"side":p["side"]},"step":0,
                 "affected":p["id"].endswith("tail") and
                   p["price"]!=next(x["price"] for x in f["method"]["menu"] if x["id"]==p["side"]+"-pull")}
            item=recompute(f,row)
            self.assertEqual(bool(item),row["affected"])
            with self.assertRaises(ValueError):
                recompute(f,dict(row,instruction={**value,"limit":1}))
            if choice=="commit":
                with self.assertRaises(ValueError):
                    recompute(f,dict(row,choice="wait"))
            tape=study(db,start,0,dict(value,life=min(20,value["life"])),"W01",f,dev=True)
            for result in ledger(tape,None).values():
                self.assertNotEqual(status(result),"unknown")
                if result["orders"]:
                    self.assertTrue(result["orders"][0]["at"]>=start+5550)
            self.assertTrue(all(status(v)=="cash" for v in ledger(study(db,start,0,None,"W01",f,dev=True),
                                                                 None).values()))

    def test_pair_order_and_last_answer(self):
        one={"arm":"V0","step":0,"follow":True,"instruction":None,"seal":"before"}
        two={"arm":"V2","step":0,"follow":False,"instruction":None,"seal":"other"}
        last={"arm":"V0","step":1,"follow":False,"previous":"before"}
        self.assertEqual(choices([one,two,last],["V0","V2"]),{"V0":last,"V2":two})
        for seq in [[one,two],[one,last,two],[one,two,{**last,"previous":"other"}],[one,two,last,last]]:
            with self.assertRaises(ValueError):
                choices(seq,["V0","V2"])
        self.assertEqual(review({"observe":"buyer15","operator":"lt","threshold":.5},
                            {"facts":{"features":{"buyer15":.5}}}),(.5,False))

    def test_missing_counterparts_cannot_decide_the_result(self):
        def portfolio(amount):
            state=dict(net=str(2*amount),blocks=[str(amount),str(amount),"0"],drawdown="0")
            return dict(base=state,conservative=state)
        base={"V2":portfolio(2),"V0":portfolio(1)}
        flat={"V2":portfolio(1),"V0":portfolio(1)}
        self.assertFalse(final_gate(base,flat,6,2)["pass"])
        self.assertTrue(final_gate(base,base,6,2)["needV1"])
        self.assertFalse(final_gate(base,base,6,1)["needV1"])
        self.assertFalse(final_gate(flat,flat,6,6)["needV1"])

    def test_proxy_reports_no_performance_as_execution(self):
        m=calendar_group(["2026-10"])
        v=proxy(m[:3],prior())
        self.assertEqual(v["episodes"],3)
        self.assertEqual(v["paths"],48)
        self.assertNotIn("fills",v)
        self.assertEqual(sum(t["paths"] for t in v["strata"].values()),48)
