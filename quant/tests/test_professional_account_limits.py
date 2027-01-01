from unittest import TestCase

from services.evidence_hash import canonical_json, digest
from services.professional_quant import _professional_messages


class ProfessionalAccountLimitsTest(TestCase):
    def test_projects_the_actual_messages_without_changing_frozen_records(self):
        limits = {'max_leverage': 7, 'margin_per_entry': .0025, 'margin_total': .2,
                  'position_portion_tolerance': 0, 'entry_deviation': .003, 'stop_min': .0045,
                  'take_profit_min': .04, 'stop_risk': .0315}
        shown = {'max_leverage': 7, 'margin_per_entry': '0.25%', 'margin_total': '20%',
                 'position_portion_tolerance': '0%', 'entry_deviation': '0.3%', 'stop_min': '0.45%',
                 'take_profit_min': '4%', 'stop_risk': '3.15%'}
        for field in ('risk', 'account_risk', 'account_risk_constraints', 'risk_state'):
            with self.subTest(field=field):
                facts = {field: limits, 'risk_policy_hash': digest(limits),
                         'strategy': {'risk': {'stop_loss_atr': .45}},
                         'intent': {'requested_risk': {'target_portion': .1}}}
                before = digest(facts)
                messages = _professional_messages('Use the contract.', facts)
                self.assertEqual(messages[1], {'role': 'user', 'content': canonical_json({**facts, field: shown})})
                self.assertIn('max_leverage', messages[0]['content'])
                self.assertEqual(digest(facts), before)
                self.assertEqual(_professional_messages('Use the contract.', {**facts,field:shown}), messages)

    def test_legacy_partial_limits_and_delegated_aliases_are_not_filled_from_today(self):
        facts = {'account_risk_constraints': {'margin_per_entry': .1, 'stop_min': .0045},
                 'risk_state': {'min_stop_distance': .0045, 'min_take_profit_distance': .00000015,
                                'execution_exchange': 'venue'}}
        self.assertEqual(_professional_messages('Check.', facts)[1]['content'], canonical_json({
            'account_risk_constraints': {'margin_per_entry': '10%', 'stop_min': '0.45%'},
            'risk_state': {'min_stop_distance': '0.45%', 'min_take_profit_distance': '0.000015%',
                           'execution_exchange': 'venue'}}))

    def test_risk_amounts_verdicts_and_market_facts_keep_their_units(self):
        exposure = {'gross_exposure': '7', 'margin_used': '2', 'stop_risk': '0.15', 'symbol_exposure': {}}
        facts = {'account_risk': exposure, 'risk': {'approved': True, 'reason': 'hold'},
                 'prior_plan': {'account_risk': exposure}, 'market': {'funding_rate': .003}}
        self.assertEqual(_professional_messages('Review.', facts), [
            {'role': 'system', 'content': 'Review.'}, {'role': 'user', 'content': canonical_json(facts)}])
