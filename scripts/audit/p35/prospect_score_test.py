from unittest import TestCase
from prospect_read import development, get_clickhouse_client, preview, stamp
from prospect_score import (NAME, bounds_ready, sequence, recheck_watch, recheck_plan,
                            counterplans, collect_lag)
from prospect_execution import checked, study, ticket_for


class Score(TestCase):
    def test_time_boundaries_and_unseen_block_exclusion(self):
        end=stamp("2027-01-01T12:59Z")
        for t in [stamp("2027-01-01T02:46Z"),end-1]:
            with self.assertRaises(ValueError):
                bounds_ready(NAME,t)
        with self.assertRaises(ValueError):
            bounds_ready("external",end+1)

    def test_reviews_are_per_arm_and_only_for_valid_waits(self):
        a=dict(arm="V0",step=0,choice="wait",error=None,follow=True,previous=None,seal="a")
        b=dict(arm="V2",step=0,choice="commit",error=None,follow=False,previous=None,seal="b")
        c=dict(arm="V0",step=1,choice=None,error="missing",follow=False,previous="a",seal="c")
        self.assertEqual(sequence([a,b,c],["V0","V2"]),{"V0":c,"V2":b})
        for x in [[a,b],[b,a,c],[a,b,c,c],[a,b,{**c,"previous":"b"}],
                  [{**a,"error":"bad_watch"},b,c],[a,b,{**c,"arm":"V2"}]]:
            with self.assertRaises(ValueError):
                sequence(x,["V0","V2"])
        data=preview(get_clickhouse_client(),development(),1)["facts"]
        buyer=data["three"][-1][7]
        self.assertEqual(recheck_watch(data,dict(field="buyer3",op="gt",value=buyer)),(buyer,False))

    def test_credit_needs_an_issued_changed_limit(self):
        data=preview(get_clickhouse_client(),development(),1)["facts"]
        option=dict(side="long",mode="calibrated",stop=48000,take=49200,lots=3,trigger=0,limit=0)
        ticket=ticket_for(data,1,option)
        r=dict(error=None,arm="V2",choice="commit",instruction=ticket,alternative=None,
               affected=True,step=1,decision=dict(ticket=option))
        self.assertEqual(recheck_plan(r,data)["chosen"],ticket["limit"])
        b={**r,"choice":"wait","instruction":None,"alternative":ticket,"affected":False}
        self.assertIsNone(recheck_plan(b,data))
        for other in [{**r,"arm":"V0"},{**r,"arm":"V1"},{**b,"affected":True},
                      {**r,"instruction":{**ticket,"price":ticket["price"]+1}}]:
            with self.assertRaises(ValueError):
                recheck_plan(other,data)

    def test_comparison_never_claims_a_later_choice_or_double_counts_plans(self):
        s=development()
        db=get_clickhouse_client()
        f=preview(db,s,0)["facts"]
        rows=counterplans(f)
        self.assertEqual(len(rows),6)
        for label,t in rows.items():
            self.assertEqual(t["lots"],2)
            self.assertIn(label.split("-")[-1],["now","range","calibrated"])
            tape=study(db,s,f,t,"test-"+label)
            self.assertEqual(len(checked(tape)),3)
        for side in ("long","short"):
            a,b=(rows[side+"-"+k] for k in ["range","calibrated"])
            self.assertEqual({k:v for k,v in a.items() if k!="limit"},{k:v for k,v in b.items() if k!="limit"})

    def test_external_limits_cannot_imply_a_fill_or_independent_profit(self):
        r=collect_lag()
        self.assertEqual(r["sessions"],1824+144)
        self.assertEqual(r["total"]["n"],r["sessions"]*6)
        self.assertEqual(len(r["months"]),11)
        self.assertEqual(len(r["regimes"]),6)
        self.assertLess(r["total"]["plain"],r["total"]["lag"])
        self.assertLessEqual(r["total"]["lag"],r["total"]["breaks"])
        self.assertNotIn("pnl",r)
