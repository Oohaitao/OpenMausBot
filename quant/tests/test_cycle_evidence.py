import hashlib
import json
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock

from services.evidence_hash import digest
from services.trading_plans.cycle_evidence import (classify_cycle, decision_capital, reviewable_cycle,
                                                  window_already_recorded, with_decision_capital)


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
        wait = {'status': 'WAIT', 'reason': 'wait', 'agent_run_ids': ['a', 'b']}
        self.assertEqual(classify_cycle(wait), {'kind': 'UNKNOWN', 'judgment': False})
        self.assertFalse(reviewable_cycle(wait))
        for ids in (['a', 'a'], ['a', 'b', 'c'], [None, 'b']):
            self.assertFalse(reviewable_cycle({**wait, 'agent_run_ids': ids, 'capital_status': 'AVAILABLE'}))

    def test_only_an_informed_wait_or_confirmed_hold_can_be_scored(self):
        wait = {'status': 'WAIT', 'agent_run_ids': ['a', 'b']}
        assets = {'cash': 20, 'total_assets': 25, 'frozen_cash': 5, 'positions': {}}
        for portfolio, action, kind, valid in (
                (None, 'WAIT', 'CAPITAL_GAP', False),
                ({**assets, 'budget_complete': False}, 'WAIT', 'CAPITAL_GAP', False),
                ({**assets, 'cash': None}, 'WAIT', 'CAPITAL_GAP', False),
                ({**assets, 'cash': 0}, 'WAIT', 'NO_FREE_CAPITAL', False),
                (assets, 'WAIT', 'DECISION_WAIT', True),
                (assets, 'KEEP_POSITION', 'UNKNOWN', False),
                ({**assets, 'cash': 0, 'positions': {'BTC': {'quantity': 1}}}, 'KEEP_POSITION', 'POSITION_HELD', True)):
            report = {'capital_status': decision_capital(portfolio, 'BTC', action)}
            self.assertEqual(classify_cycle(wait, report), {'kind': kind, 'judgment': valid})
            self.assertEqual(reviewable_cycle({**wait, **report}), valid)

    def test_legacy_wait_checks_original_request_hash_and_preserves_reason(self):
        db = Mock()
        cycle = {'status': 'WAIT', 'market_source': 'binance', 'reason': 'range', 'agent_run_ids': ['a', 'b']}
        env = {'snapshot_id': 's', 'execution_mode': 'SHADOW', 'execution_exchange': 'binance', 'symbol': 'BTC',
               'capital_identity': 'SHADOW:9', 'account_id': 9, 'market_asof': 10, 'deadline': 30}
        env['cycle_id'] = digest(env)
        facts = {'cycle_envelope': env, 'symbol': 'BTC', 'snapshot_id': 's'}
        message = {'role': 'user', 'content': json.dumps({'context': facts})}
        payload = {'role': 'decision', 'task_id': 'd', 'messages': [message]}
        request = {'sent': True, 'payload': payload, 'receipt': {'state': 'completed', 'task_id': 'd'},
                   'payload_sha256': hashlib.sha256(json.dumps(payload, separators=(',', ':')).encode()).hexdigest()}
        db.execute.return_value.all.return_value = [
            SimpleNamespace(run_id='a', agent_key='analysis', snapshot_id='s', finished_at=12,
                            prompt_metadata={'provider_requests': [{'sent': True, 'payload': {'messages': [message]}}]}),
            SimpleNamespace(run_id='b', agent_key='decision', snapshot_id='s', started_at=13,
                            prompt_metadata={'provider_requests': [request], 'result': {'reason': 'range', 'plan_action': 'WAIT'}})]
        def assessment(symbol='BTC'):
            return classify_cycle(with_decision_capital(db, 1, 9, symbol, 20, cycle, 'SHADOW'))
        self.assertEqual(assessment(), {'kind': 'CAPITAL_GAP', 'judgment': False})
        self.assertNotIn('capital_status', cycle)
        self.assertEqual(assessment('ETH')['kind'], 'UNKNOWN')
        request['payload_sha256'] = 'changed'
        self.assertEqual(assessment()['kind'], 'UNKNOWN')

    def test_distinct_missing_data_and_selection(self):
        empty = {'status': 'WAIT', 'reason': 'NO_READY_OPPORTUNITY', 'candidate_counts': {'DATA_GAP': 1}}
        self.assertEqual(classify_cycle(empty)['kind'], 'DATA_GAP')
        legacy = {**empty, 'reason': 'NO_SELECTION', 'pool_event_id': 'p', 'ready_ids': []}
        self.assertEqual(classify_cycle(legacy), {'kind': 'DATA_GAP', 'judgment': False})
        self.assertEqual(classify_cycle({**legacy, 'candidate_counts': {'CONDITION_WAIT': 1}})['kind'], 'NO_CANDIDATE')
        self.assertEqual(classify_cycle({**legacy, 'agent_run_ids': ['analysis']})['kind'], 'NO_SELECTION')
        self.assertEqual(classify_cycle({'status':'WAIT', 'reason':'NO_SELECTION'})['kind'], 'NO_SELECTION')
        self.assertEqual(classify_cycle({'reason':'NO_ELIGIBLE_STRATEGY'})['kind'], 'NO_CANDIDATE')
        self.assertEqual(classify_cycle({'reason':'STRATEGY_MATCH_UNAVAILABLE'})['kind'], 'DATA_GAP')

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
