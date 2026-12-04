import unittest
from services.gbrain_client import recall_arguments, committed_fact_receipt, MemoryUnavailable


class GBrainContractTests(unittest.TestCase):
    def test_full_query_and_native_window(self):
        query = '完整研究上下文' * 4000
        args = recall_arguments({'query': query, 'question': 'BTC research', 'budget_policy': 'facts_first'})
        self.assertEqual(args['query'], query)
        self.assertEqual(args['return_unit'], 'window')
        self.assertEqual(args['return_window'], 1)
        self.assertEqual(args['budget_tokens'], 8192)
        self.assertEqual(args['budget_policy'], 'facts_first')

    def test_inventory_not_budgeted(self):
        args = {'entity': 'account', 'limit': 100}
        self.assertEqual(recall_arguments(args), args)

    def test_receipt_retains_native_degradation(self):
        result = {'id': 42, 'source_id': 'default', 'state': 'committed',
                  'status': 'inserted', 'degraded_dedup': True}
        self.assertEqual(committed_fact_receipt(result),
                         {'memory_id': '42', 'source_id': 'default', 'status': 'inserted', 'degraded_dedup': True})
        for change in ({'state': 'queued'}, {'source_id': 'other'}):
            with self.assertRaises(MemoryUnavailable):
                committed_fact_receipt({**result, **change})
