"""Use actual archived decisions, including the first two reserved streams."""
import unittest
from copy import deepcopy
from decimal import Decimal as D

from decision import parse
from guard import ROOT, PRIVATE, load
from paired_path import context_change, projected, command
from paired_receipts import static, link, decode, stripped
from paired_verify import selection, verify
from replay import DEV, load_window, replay_guard
from settlement import report, reconcile


class PairedTest(unittest.TestCase):
    def test_verified_decisions_only(self):
        evidence=verify(2)
        self.assertEqual(evidence,load(ROOT/"paired-2-3-check.json"))
        self.assertEqual(evidence["v0"]["decisions"],5)
        self.assertEqual(evidence["v2"]["decisions"],4)
        self.assertEqual(evidence["v2"]["status"],{"inapplicable":4})
        self.assertIsNone(evidence["firstLinked"])
        for who in ("v0","v2"):
            self.assertEqual(evidence[who]["base"],evidence["cash"])
            self.assertEqual(evidence[who]["conservative"],evidence["cash"])

    def test_projection_and_scope(self):
        for i in (0,1,3,4,6,7,True):
            with self.assertRaisesRegex(ValueError,"DEVELOPMENT_ONLY"):
                selection(i)
        a=load(PRIVATE/"paired-2-3-v2"/"v2-0-0.request")["body"]
        _,_,packet=static(a)
        self.assertIn("amendment",packet)
        p=deepcopy(packet)
        p["replay"]["previous"]=[packet["reference"]]
        projected_state=projected(dict(replay=p["replay"],rules=p["instrument"]))
        self.assertEqual(projected_state["replay"]["previous"],stripped([packet["reference"]]))
        self.assertNotIn("thesis",projected_state["replay"]["previous"][0])
        b=deepcopy(a)
        b["tools"].clear()
        with self.assertRaisesRegex(ValueError,"UNSAFE_PACKET"):
            static(b)

    def test_alert_requires_a_new_condition_and_explicit_application(self):
        path=PRIVATE/"paired-2-3-v2"
        f=load(path/"v2-0-0.request")["body"]
        x=static(f)[2]["reference"]
        original=decode(load(path/"v2-0-0.response")["reply"]["text"])
        self.assertFalse(link(x,original,"next")["linked"])
        y=x|dict(thesis="Applied. Test.")
        self.assertFalse(link(x,y,"next")["linked"])
        state=dict(summary=dict(active=False))
        self.assertFalse(context_change(x,y,state))
        z=y|dict(next=dict(at=x["next"]["at"],field="close",op="gte",value="1.0"))
        self.assertTrue(context_change(x,z,state))
        self.assertFalse(context_change(z,z|dict(next=z["next"]|dict(value="1.00")),state))
        self.assertFalse(context_change(x,z,dict(summary=dict(active=True))))
        self.assertTrue(link(x,z,"next")["linked"])
        self.assertFalse(link(x,z,None)["linked"])

    def test_signed_commands_match_an_actual_development_trade(self):
        result=load(ROOT/"formation-2-result.json")
        replies={load(f.with_suffix(".summary"))["receipt"]:load(f)["reply"]
                 for f in (PRIVATE/"formation-2").glob("*.response")}
        signed=[]
        version=0
        for decision in result["trading"]["trace"]:
            receipt=decision["receipt"]
            step,version=command(parse(replies[receipt]["text"]),DEV[1]+decision["n"]*60,receipt,version,[])
            signed.extend(step)
        with replay_guard(learning=True) as policy:
            actual=report(reconcile(load_window(DEV[1]),policy,signed))
        self.assertEqual(actual,load(ROOT/"formation-2-check.json")["base"])
        self.assertLess(D(actual["netPct"]),0)
