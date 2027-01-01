"""Costs stay attached to every attempt regardless of business outcome."""
import unittest
from driver_efficiency import audit, read_attempts, summary


class DriverCostTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report=audit()

    def test_sealed_rows_and_every_failed_return(self):
        row=self.report["all"]
        self.assertEqual([row[k] for k in ("positions","requests","missing","retries","rejected","unknownUsage")],
                         [189,303,26,114,140,1])
        self.assertEqual([row[k] for k in ("tokens","cachedPart","rejectedTokens","requestMs")],
                         [13072586,3134147,7530899,18506581])
        self.assertEqual(row["reasons"],dict(multiple_turns_and_cache=119,cached_input=16,
                                              multiple_turns=4,professional_native_timeout=1))
        self.assertEqual(row["withSession"],row["requests"])
        self.assertEqual(row["accepted"],row["positions"]-row["missing"])

    def test_all_returned_first_two_evaluations_still_have_a_cost(self):
        pair=self.report["promotion"]
        self.assertEqual((pair["positions"],pair["accepted"],pair["requests"]),(46,46,52))
        self.assertEqual((pair["tokens"],pair["rejectedTokens"]),(1673301,284517))
        self.assertEqual(summary(read_attempts("flow-1",set()))["missing"],0)

    def test_unequal_rejection_is_not_an_investment_answer(self):
        arms=self.report["studies"]["diagnostic-1"]["arms"]
        self.assertEqual([arms[a]["missing"] for a in ("D0","D1","D2")],[11,6,1])
        self.assertEqual(arms["D0"]["reasons"],dict(multiple_turns_and_cache=50,cached_input=1))
        self.assertGreater(arms["D2"]["medianAcceptedInput"],arms["D0"]["medianAcceptedInput"])

    def test_mismatched_scope_or_reused_session_fails(self):
        with self.assertRaises(ValueError):
            read_attempts("unregistered",set())
        sessions=set()
        read_attempts("reserve-1",sessions)
        with self.assertRaises(ValueError):
            read_attempts("reserve-1",sessions)
