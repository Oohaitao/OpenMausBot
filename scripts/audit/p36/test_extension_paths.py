"""Verify the exact field and no unrelated edits. Never send these controls to a model."""
from copy import deepcopy
from decimal import Decimal as D
import unittest
from guard import PRIVATE,ROOT,load
from extension_paths import matches
from extension_verify import disposition,verified_change
from extension_receipts import conversation
from extension_tape import admitted,load_window,STARTS
from paired_receipts import static
from paired_verify import selection


class Application(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original=load(PRIVATE/"paired-2-6-session"/"paths.json")["revised"]["decisions"][8]
        cls.level=cls.original["plan"]["trigger"]["value"]

    def candidate(self):
        plan=deepcopy(self.original)
        plan["plan"]["trigger"]={"all":[dict(field="high",op="gte",value=self.level),
            dict(field="close",op="lt",value=self.level),dict(field="delta",op="lt",value="0")]}
        return plan

    def test_exact_field(self):
        self.assertTrue(matches(self.original,self.candidate()))
        item=self.candidate()
        item["plan"]["trigger"]["all"].reverse()
        self.assertTrue(matches(self.original,item))
        self.assertFalse(matches(self.original,self.original))
        self.assertFalse(matches(self.original,self.candidate()|{"signed":False}))
        for k,v in (("side","long"),("quantity","0.001"),("worst","1"),("stop","2"),
                    ("exit",self.original["plan"]["expires"]),("take",None),("expires",self.original["plan"]["exit"])):
            other=self.candidate()
            other["plan"][k]=v
            self.assertFalse(matches(self.original,other))
        for index,k,v in ((0,"field","close"),(0,"op","gt"),(1,"op","lte"),(2,"op","lte"),
                          (2,"field","sell"),(1,"value",str(D(self.level)+1))):
            other=self.candidate()
            other["plan"]["trigger"]["all"][index][k]=v
            self.assertFalse(matches(self.original,other))

    def test_ineligible_claims_and_mandatory_corrections(self):
        valid=dict(valid=True,exactChange=True,correction=False)
        self.assertTrue(verified_change(valid))
        for key in valid:
            self.assertFalse(verified_change(valid|{key:not valid[key]}))
        v=dict(decision="retain",sourceDecision=9,supported=True,counterexample=False)
        self.assertEqual(disposition(v,None),"unsupported")
        self.assertEqual(disposition(v,8),"unsupported")
        self.assertEqual(disposition(v,9),"verify")
        self.assertEqual(disposition(v|dict(counterexample=True),9),"retired")
        self.assertEqual(disposition(v|dict(decision="insufficient",supported=False),9),"insufficient")
        with self.assertRaises(ValueError):
            disposition(v|dict(decision="insufficient"),9)

    def test_old_receipt_must_not_match_new_clock(self):
        key,plan,start,_,_=selection(5)
        directory=PRIVATE/(key+"-v0")
        summary=load(ROOT/(key+"-paths.json"))["v0"]
        template=static(load(next(directory.glob("*.request")))["body"])[0]
        with admitted(0) as policy:
            tape=load_window(STARTS[0])
            with self.assertRaisesRegex(ValueError,"BAD_CUTOFF"):
                conversation(directory,summary,plan,start,set(),tape,policy,"final",template)
