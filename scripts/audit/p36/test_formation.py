"""Audit the unedited reserve and reject out-of-time or portable raw answers."""
import unittest

from guard import ROOT, PRIVATE, load
from formation_verify import portable, verify


class FormationTest(unittest.TestCase):
    def test_rebuild(self):
        proof=verify(1)
        self.assertEqual(proof,load(ROOT/"formation-2-check.json"))
        self.assertEqual(proof["source"]["decision"],16)
        self.assertEqual(proof["source"]["action"],"pass")
        self.assertEqual(proof["source"]["field"],"next")
        self.assertFalse(proof["holdoutAuthorized"])
        self.assertEqual(proof["closed"][0]["minutes"],19)
        self.assertEqual(proof["exits"][0]["protectedExit"],"time")

    def test_tape_and_carry(self):
        for i in (0,3,4,5,6,True):
            with self.assertRaisesRegex(ValueError,"FORMATION_ONLY"):
                verify(i)
        r=load(PRIVATE/"formation-2"/"review.json")["choice"]
        raw=dict(claim="",review="",decision="propose",lesson=r["lesson"]|dict(source=r["source"]))
        self.assertEqual(portable(raw,16),r)
        for update in (dict(source=17),dict(source=0),dict(tape=True),dict(field="prose"),
                       dict(context="observed at 10"),dict(rule=""),dict(refute="收盘")):
            with self.assertRaisesRegex(ValueError,"UNSAFE_AMENDMENT"):
                portable(raw|dict(lesson=raw["lesson"]|update),16)
