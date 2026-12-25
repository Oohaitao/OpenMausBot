"""Local, deterministic checks of the boundaries between observation, validation and execution."""
from unittest import TestCase
from unittest.mock import patch


class ReflectionLearningTest(TestCase):
    def test_selection_output_is_limited_to_the_ready_subset(self):
        from services.trading_plans.recorded_agent import PoolSelection, SelectionTurn, response_schema
        ready = ['first', 'third']
        for schema in (PoolSelection, SelectionTurn):
            self.assertEqual(response_schema(schema, {'entry_candidate_pool': {'ready_ids': []}}),
                             schema.model_json_schema())
            refs = ['snapshot', 'factor-1', *ready]
            spec = response_schema(schema, {'entry_candidate_pool': {'ready_ids': ready},
                                            'allowed_evidence_refs': refs, 'memory': {'items': []}})
            choice = spec if schema is PoolSelection else spec['$defs']['PoolSelection']
            self.assertEqual(choice['properties']['supporting_evidence']['items']['enum'], refs)
            self.assertEqual(choice['properties']['memory_usage']['maxItems'], 0)
            compared = choice['properties']['compared_strategy_version_ids']
            self.assertEqual(compared['items']['enum'], ready)
            self.assertEqual((compared['minItems'], compared['maxItems']), (2, 2))
            self.assertIn({'type': 'null'}, choice['properties']['selected_strategy_version_id']['anyOf'])

    def test_one_candidate_can_have_data_and_risk_problems(self):
        from services.entry_candidate_service import pool_diagnostics
        result = pool_diagnostics({'ready_ids': [], 'pool_hash': 'frozen', 'candidates': [{
            'strategy_version_id': 's1', 'readiness_reasons': ['MISSING_REQUIRED_FACTOR', 'FACTOR_CONDITION_FAILED'],
            'eligibility_reasons': ['LIVE_ADMISSION_EVIDENCE_CHANGED'],
            'factor_evidence': {'missing': [{'name': 'ATR', 'period': '4h'}]}}]})
        self.assertEqual(result['candidate_counts'], {'DATA_GAP': 1, 'CONDITION_WAIT': 1, 'ADMISSION_OR_RISK': 1})
        self.assertEqual(result['candidates'][0]['missing'][0]['period'], '4h')

    def test_review_projects_reasons_without_changing_original_factor_evidence(self):
        from services.native_reflection import reflection_input
        candidate = {'strategy_version_id':'v', 'readiness_reasons':['FACTOR_CONDITION_FAILED'],
                     'factor_evidence_hash':'fact', 'factors':[{'value':7}]}
        report = {'candidates':[candidate], 'event_id':'e', 'price_change':0}
        review = reflection_input(report)
        self.assertEqual(review['candidates'][0], {k:v for k,v in candidate.items() if k!='factors'})
        self.assertEqual(report['candidates'][0]['factors'], [{'value':7}])
        self.assertEqual(review['price_change'], 0)

    def test_versioned_observation_needs_the_actual_review_before_the_knowledge_cutoff(self):
        from services.evidence_hash import digest
        from services.quant_memory import _proof, research_memory_layer

        class Evidence(dict):
            __getattr__ = dict.__getitem__

        report = dict(event_id='e', strategy_version_id='v', symbol='BTC', market_source='binance', window_end=120)
        lesson = dict(evidence_origin='SHADOW', lesson='Wait for the next closed bar')
        payload = dict(target_id='e', observation_kind='SHADOW_STRATEGY', finding=lesson['lesson'],
                       outcome_hash=digest(report), reflection_hash=digest(lesson))
        row = Evidence(payload=payload, content_hash=digest(payload), verification_status='PROVISIONAL',
                       strategy_version_id='v', symbol='BTC', market_source='binance', outcome_report=report,
                       outcome_cutoff=120, reflected_at=130, created_at=131, outcome_reflection={
                           'outcome_hash': digest(report), 'reflection': lesson, 'verification_status':'PROVISIONAL'})
        self.assertTrue(_proof(row, 140, 131))
        self.assertEqual(research_memory_layer(row), 'MEDIUM_TERM')
        self.assertFalse(_proof(row, 140, 129))
        row['strategy_version_id'] = 'another'
        self.assertFalse(_proof(row, 140, 131))

    def test_no_eligible_selection_does_not_spend_budget_and_existing_positions_stay_scoped(self):
        from services.research_role_replay import compare, validate_choice
        frame = {'ready_ids': [], 'pool_hash': 'p', 'has_position': False}
        with patch('services.research_role_replay.run_professional') as call:
            result = compare(frame, {}, 1000)
            call.assert_not_called()
        self.assertTrue(all(arm['action'] == 'WAIT' and not arm['selection_tested'] for arm in result['arms'].values()))
        choice = {'compared_strategy_version_ids': ['v'], 'selected_strategy_version_id': 'v', 'action': 'CONSIDER_ENTRY'}
        with self.assertRaisesRegex(ValueError, 'REPLAY_ENTRY_NOT_ALLOWED'):
            validate_choice({**frame, 'ready_ids': ['v'], 'has_position': True}, choice)

    def test_future_costed_window_never_counts_as_realized_profit(self):
        from services.research_role_replay import score
        result = {'state': 'AWAIT_INDEPENDENT_OUTCOMES', 'frozen_at': 90, 'capital_status': 'AVAILABLE',
                  'frame': {'has_position': False, 'observed_at': 80, 'ready_ids': ['v'], 'symbol': 'BTC',
                            'source': 'binance', 'definitions': {'v': 'd'}},
                  'arms': {'A': {'action': 'WAIT'}, 'B': {'action': 'CONSIDER_ENTRY', 'selected_strategy_version_id': 'v'},
                           'C': {'action': 'WAIT'}}}
        report = {'out_of_sample': True, 'validation_independence': {'independent': True, 'selection_consumed': True},
                  'symbol': 'BTC', 'market_source': 'binance', 'cost_model_hash': 'cost', 'strategy_hash': 'd',
                  'dataset_hash': 'data', 'funding_status': 'CONFIGURED_RATE_APPLIED', 'windows': {'oos': [100,200]},
                  'segments': {'oos': {'metrics': {'trade_count': 3, 'net_return': -.02, 'max_drawdown': -.03}}}}
        rows = [{'id': 'r', 'strategy_version_id': 'v', 'report': report, 'cost_parameters_hash': 'params'}]
        self.assertEqual(score(result, rows)['state'], 'AWAIT_INDEPENDENT_OUTCOMES')
        report['validation_independence']['selection_consumed'] = False
        missing = score({**result, 'capital_status': 'CAPITAL_GAP'}, rows)
        self.assertEqual(missing['state'], 'CAPITAL_GAP')
        self.assertNotIn('wait_avoided_loss', missing['arms']['A'])
        scored = score(result, rows)
        self.assertTrue(scored['arms']['A']['wait_avoided_loss'])
        self.assertEqual(scored['arms']['B']['strategy_window']['net_return'], -.02)
        self.assertIsNone(scored['realized_pnl'])

    def test_repeated_wait_changes_group_on_risk_change_and_skips_counterexamples(self):
        from services.native_reflection import reflection_group
        cycle = {'status': 'WAIT', 'reason': 'NO_SELECTION', 'risk_policy_hash': 'p',
                 'candidates': [{'strategy_version_id': 'v', 'signal_closed_at': 40}]}
        outcome = {'payload': cycle, 'report': {'price_change': -.004}, 'horizon_seconds': 3600,
                   'maturity_type': 'COUNTERFACTUAL_OUTCOME_MATURED'}
        first = reflection_group(outcome)
        self.assertTrue(first)
        cycle['risk_policy_hash'] = 'updated'
        self.assertNotEqual(first, reflection_group(outcome))
        cycle['candidates'][0]['eligibility_reasons'] = ['ADMISSION_REQUIRED']
        self.assertIsNone(reflection_group(outcome))
        cycle['candidates'][0]['eligibility_reasons'] = []
        cycle['counter_evidence'] = ['new']
        self.assertIsNone(reflection_group(outcome))

    def test_wait_review_keeps_original_time_and_price_boundaries_on_recall(self):
        from services.quant_memory import distinct_observations, same_wait_window
        self.assertFalse(same_wait_window(1000, 0, 999, 0, 3600))
        self.assertFalse(same_wait_window(1000, 0, 1900, 0, 3600))
        self.assertFalse(same_wait_window(1000, 0, 1899, .0025, 3600))
        class Observation(dict):
            payload = {'observation_kind': 'NO_SELECTION', 'horizon_seconds': 3600}
        def sample(t, group='first'):
            row = Observation(outcome_report={'price_change': -.004}, outcome_reflection={'review_group': group})
            row.outcome_cutoff = t
            return row
        source = [sample(2000), sample(1300), sample(1200, 'different'), sample(1000)]
        self.assertEqual([r.outcome_cutoff for r in distinct_observations(source)], [2000, 1200, 1000])

    def test_unconfirmed_settlement_does_not_create_zero_cost_or_realized_return(self):
        from services.strategy_research_history import execution_outcome
        row = dict(id='journal', symbol='BTC', state='RECONCILIATION_REQUIRED', updated_at=100,
                   strategy_version_id='v', source='binance', ledger={'status': 'PARTIAL'},
                   settlement={'status': 'PENDING', 'realized_net_pnl': '4'})
        self.assertIsNone(execution_outcome(row)['realized_net_pnl'])
        self.assertIsNone(execution_outcome(row)['fees'])
        row['settlement']['status'] = 'COMPLETE'
        self.assertEqual(execution_outcome(row)['realized_net_pnl'], '4')

class MemoryDeliveryTest(TestCase):
    def test_internal_direct_api_propagates_rate_limit_without_oauth_token_exchange(self):
        from services import gbrain_client as client
        from unittest.mock import MagicMock

        mock_resp = MagicMock()
        mock_resp.status_code = 429
        mock_resp.headers = {'Retry-After': '180'}
        mock_resp.iter_content.return_value = [b'{"ok":false,"code":"rate_limited"}']
        mock_resp.__enter__.return_value = mock_resp
        mock_resp.__exit__.return_value = False

        mock_session = MagicMock()
        mock_session.request.return_value = mock_resp
        mock_session.__enter__.return_value = mock_session
        mock_session.__exit__.return_value = False

        cfg = {'GBRAIN_INTERNAL_URL': 'http://192.168.1.50:30083'}
        with patch('services.gbrain_client.requests.Session', return_value=mock_session):
            with self.assertRaises(client.MemoryRateLimited) as error:
                client.call_memory_tool('recall', {'entity': 'alpha-adaptive-account-7'}, configuration=cfg)
            self.assertGreaterEqual(error.exception.retry_after, 179)

        # Direct internal API must call /internal/v1/memories/recall directly with zero OAuth /token calls.
        self.assertEqual(mock_session.request.call_count, 1)
        args, _kwargs = mock_session.request.call_args
        self.assertEqual(args[0], 'POST')
        self.assertEqual(args[1], 'http://192.168.1.50:30083/internal/v1/memories/recall')
