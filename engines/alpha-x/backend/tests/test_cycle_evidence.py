from unittest import TestCase
from unittest.mock import Mock

from services.trading_plans.cycle_evidence import classify_cycle, window_already_recorded


class CycleEvidenceTest(TestCase):
    def test_safety_wait_is_not_a_market_judgment(self):
        for reason, expected in [('AGENT_FAILED_WAIT', 'AGENT_FAILURE'), ('CYCLE_INTERRUPTED', 'INTERRUPTED'),
                                 ('UNSUPPORTED_LIMIT_ENTRY', 'UNSUPPORTED'), ('stop_loss_boundary', 'RISK_REJECTED')]:
            row = classify_cycle({'status': 'WAIT', 'reason': reason})
            self.assertEqual(row['kind'], expected)
            self.assertFalse(row['judgment'])
        failed = {'status': 'BLOCKED', 'reason': 'CYCLE_AGENT_FAILED', 'agent_error': 'PROFESSIONAL_NATIVE_ROUTE_TIMEOUT'}
        self.assertEqual(classify_cycle(failed)['kind'], 'MODEL_TIMEOUT')
        limited = classify_cycle({**failed, 'agent_error': 'PROFESSIONAL_USAGE_LIMIT'})
        self.assertEqual(limited, {'kind': 'USAGE_LIMIT', 'judgment': False})
        self.assertFalse(classify_cycle({'status': 'WAIT', 'reason': 'missing evidence'})['judgment'])
        self.assertEqual(classify_cycle({'status': 'WAIT', 'reason': 'wait', 'agent_run_ids': ['a', 'b']}),
                         {'kind': 'DECISION_WAIT', 'judgment': True})

    def test_distinct_missing_data_and_selection(self):
        empty = {'status': 'WAIT', 'reason': 'NO_READY_OPPORTUNITY', 'candidate_counts': {'DATA_GAP': 1}}
        self.assertEqual(classify_cycle(empty)['kind'], 'DATA_GAP')
        self.assertEqual(classify_cycle({'status':'WAIT', 'reason':'NO_SELECTION'})['kind'], 'NO_SELECTION')

    def test_legacy_sequence_and_native_receipt_cover_the_same_window(self):
        db = Mock()
        db.execute.return_value.first.return_value = (1,)
        self.assertTrue(window_already_recorded(db, 'shadow-cycle:9:binance:ETH:1800000000', 1800000000, 180))
        query, keys = db.execute.call_args.args
        self.assertIn('event_key', str(query))
        self.assertEqual(keys['old'], 'shadow-cycle:9:binance:ETH:10000000')
        self.assertEqual(keys['complete'], 'shadow-cycle:9:binance:ETH:1800000000:complete')
        db.execute.return_value.first.return_value = None
        self.assertFalse(window_already_recorded(db, 'live-cycle:9:binance:ETH:1800000180', 1800000180, 180))
