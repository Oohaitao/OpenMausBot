"""Request semantics and replay boundaries on the admitted development prefix."""
import json
import unittest
from decision import decide, parse
from guard import digest, iso
from replay import DEV, replay_guard


class DecisionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scope=replay_guard(learning=True)
        cls.policy=scope.__enter__()
        cls.addClassCleanup(scope.__exit__,None,None,None)
        cls.base=decide(cls.policy,0,"observation",[])
        cls.item=dict(id=cls.base["id"],at=DEV[0]+3600,receipt=digest(b"program test"))
        cls.intent=dict(thesis="Program branch",counter="No manual action",claim="仅校验程序",action="wait",
                        next=dict(at=iso(DEV[0]+3660)),information="Next close",costOfActing="Miss confirmation")

    def test_duplicates_and_internal_language_rejected(self):
        bad=json.dumps(self.intent)[:-1]+',"action":"submit"}'
        with self.assertRaisesRegex(ValueError,"DUPLICATE_KEY"):
            parse(bad)
        for patch in (dict(thesis="程序"),dict(counter=""),dict(claim="English"),dict(information=None)):
            with self.assertRaises(ValueError):
                parse(json.dumps(self.intent|patch))

    def test_old_event_or_mixed_mode_rejected(self):
        step=dict(**self.item,text=json.dumps(self.intent))
        with self.assertRaisesRegex(ValueError,"BAD_EVENT_CHAIN"):
            decide(self.policy,0,"projection",[step])
        with self.assertRaisesRegex(ValueError,"BAD_EVENT_CHAIN"):
            decide(self.policy,0,"observation",[step,step])
        with self.assertRaisesRegex(ValueError,"BAD_EVENT_CHAIN"):
            decide(self.policy,0,"observation",[step|{"at":self.item["at"]+60}])
        with self.assertRaisesRegex(ValueError,"UNREGISTERED"):
            decide(self.policy,len(DEV),"projection",[])

    def test_no_hidden_order_or_receipt_in_projection(self):
        step=dict(**self.item,text=json.dumps(self.intent))
        value=decide(self.policy,0,"observation",[step])
        self.assertNotIn(self.item["receipt"],json.dumps(value["replay"]))
        self.assertEqual(value["n"],61)
        self.assertEqual(value["summary"]["events"],[])
        self.assertEqual(value["summary"]["decisions"],1)
        bad=self.intent|dict(signed=True,plan={})
        self.assertIn("error",decide(self.policy,0,"observation",[step|dict(text=json.dumps(bad))]))
        self.assertEqual(decide(self.policy,0,"observation",[]),self.base)
