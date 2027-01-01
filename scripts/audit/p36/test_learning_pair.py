"""Negative controls using the actual first window and registered candidate."""
import json
import unittest
from decimal import Decimal
from copy import deepcopy

from guard import load, PRIVATE, ROOT, stamp
from learning_pair_verify import first_change, require_pair, verify
from replay import DEV


class PairedChecks(unittest.TestCase):
    def test_no_early_or_independent_tape(self):
        for index in (-1,0,1,2,6,7):
            with self.assertRaisesRegex(ValueError,"DEVELOPMENT_ONLY"):
                verify(index)

    def test_no_change_credit_across_different_clocks(self):
        original=load(PRIVATE/"learning-1"/"review.json")["choice"]
        self.assertEqual(original["source"],15)
        self.assertEqual(load(ROOT/"learning-pair-1.json")["plan"]["version"],original["version"])
        path=next((PRIVATE/"learning-1").glob("review-*.request"))
        recorded=json.loads(load(path)["body"]["messages"][1]["content"])["record"]["decisions"]
        self.assertIsNone(first_change(recorded,deepcopy(recorded),DEV[0]))
        b=deepcopy(recorded)
        b[-1]["action"]="wait"
        self.assertEqual(first_change(recorded,b,DEV[0])["minute"],(stamp(b[-1]["at"])-DEV[0])//60)
        b[-1]["at"]=b[-2]["at"]
        self.assertIsNone(first_change(recorded,b,DEV[0]))

    def test_only_the_frozen_experience_is_transferred(self):
        lesson=load(PRIVATE/"learning-1"/"review.json")["choice"]["lesson"]
        a,b=(load(PRIVATE/f"learning-pair-1-4-{arm}"/f"{arm}-0-0.request")["body"] for arm in ("v0","v2"))
        require_pair(a,b,lesson)
        for mutation in ({"model":"different"},{"tools":[]},{"reasoning_effort":"high"}):
            with self.assertRaisesRegex(ValueError,"DIFFERENCE"):
                require_pair(a,b|mutation,lesson)
        for field in ("market","capital","goal","identity","replay","amendment"):
            changed=deepcopy(b)
            m=json.loads(b["messages"][1]["content"])
            if field=="replay":
                m[field]["mode"]="observation"
            else:
                m[field]={}
            changed["messages"][1]["content"]=json.dumps(m,ensure_ascii=False,separators=(",",":"))
            with self.assertRaises(ValueError):
                require_pair(a,changed,lesson)

    def test_recorded_exits_keep_protection_without_borrowing_later_orders(self):
        from learning_exits import audit
        from learning_prefix import reconstruct
        original=load(ROOT/"learning-pair-1-4-exits.json")
        self.assertEqual(audit(3),original)
        self.assertEqual([x["minutes"] for x in original["v0"]],[12,1,30])
        self.assertEqual([x["minutes"] for x in original["v2"]],[9])
        result=reconstruct(3)
        checked=load(ROOT/"learning-pair-1-4-check.json")
        for key in ("v0","v2"):
            self.assertTrue(result[key]["complete"])
            self.assertEqual(result[key]["proof"],checked[key]["proof"])
            self.assertEqual(Decimal(result[key]["markedNetPct"]),Decimal(checked[key]["base"]["netPct"]))
