import os
from decimal import Decimal
from pathlib import Path
from unittest import TestCase, skipUnless
from unittest.mock import patch

from dotenv import dotenv_values

from services.evidence_hash import canonical_json, digest
from services.professional_quant import _professional_messages


class ProfessionalAccountLimitsTest(TestCase):
    def test_projects_the_actual_messages_without_changing_frozen_records(self):
        limits = {'min_leverage': 2, 'max_leverage': 7, 'margin_per_entry': .0025, 'margin_total': .2,
                  'position_portion_tolerance': 0, 'entry_deviation': .003, 'stop_min': .0045,
                  'take_profit_min': .04, 'stop_risk': .0315}
        shown = {'min_leverage': 2, 'max_leverage': 7, 'margin_per_entry': '0.25%', 'margin_total': '20%',
                 'stop_min': '0.45%', 'take_profit_min': '4%', 'stop_risk': '3.15%'}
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
            'risk_state': {'execution_exchange': 'venue'}}))

    def test_risk_amounts_verdicts_and_market_facts_keep_their_units(self):
        exposure = {'gross_exposure': '7', 'margin_used': '2', 'stop_risk': '0.15', 'symbol_exposure': {}}
        facts = {'account_risk': exposure, 'risk': {'approved': True, 'reason': 'hold'},
                 'prior_plan': {'account_risk': exposure}, 'market': {'funding_rate': .003}}
        self.assertEqual(_professional_messages('Review.', facts), [
            {'role': 'system', 'content': 'Review.'}, {'role': 'user', 'content': canonical_json(facts)}])

    @skipUnless(Path('/etc/openmausbot/quant.env').is_file(), 'Requires the Home-Intel account settings')
    def test_shadow_fill_uses_current_account_caps_and_both_margin_fees(self):
        from database.connection import read_engine
        from investment.authorization import read_grant
        from investment.replay_risk import local_policy
        from services.trading_plans.shadow_fills import check_fill_limits

        env = dotenv_values('/etc/openmausbot/quant.env')
        with patch.dict(os.environ, {k:env[k] for k in ('DATABASE_URL','INVESTMENT_STATE_DIR') if env.get(k)}):
            from investment.replay_risk import local_mandate
            from services.trading_settings import read_risk_settings
            from services.trading_risk_policy import RiskConfigurationError
            owner, pool, _ = local_mandate()
            account = int(read_grant(owner, pool)['binding'].split(':')[1])
            settings = read_risk_settings(owner, account, 'CRYPTO')
            if settings['limits'] is None:
                self.assertEqual(settings['risk_error'], 'ACCOUNT_RISK_INVALID')
                self.assertTrue(set(('min_leverage','stop_min','take_profit_min')) - settings['saved_fields'].keys())
                with read_engine().connect() as connection, self.assertRaises(RiskConfigurationError):
                    check_fill_limits(connection, account, {}, margin=1, equity=1, price=1, stop=1,
                                      take=1, sign=1, leverage=1)
                return
            policy = local_policy()
            limits = policy.limits
            account = int(read_grant(policy.owner, policy.pool)['binding'].split(':')[1])
            payload = dict(risk_policy_version=digest(limits.model_dump()), fee_rate=0)
            margin = Decimal(100)*limits.entry_margin_cap
            price, loss = Decimal(100), Decimal(100)*limits.stop_risk_cap/limits.min_leverage
            args = dict(margin=margin, equity=100, price=price, stop=price-loss, take=price*(1+Decimal(str(limits.take_profit_min))), sign=1, leverage=limits.min_leverage)
            with read_engine().connect() as connection:
                connection.exec_driver_sql('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
                check_fill_limits(connection, account, payload, **args)
                for override, change, reason in [
                    ({}, dict(margin=margin+Decimal('1e-18')), 'ACCOUNT_ENTRY_MARGIN_LIMIT'),
                    ({}, dict(leverage=limits.max_leverage+1), 'ACCOUNT_LEVERAGE_LIMIT'),
                    ({}, dict(stop=price-loss-Decimal('1e-18')), 'ACCOUNT_ENTRY_STOP_LIMIT'),
                    (dict(risk_policy_version='obsolete'), {}, 'RISK_POLICY_VERSION_CHANGED'),
                    (dict(fee_rate=None), {}, 'REPLAY_ENTRY_FEE_UNAVAILABLE'),
                    (dict(fee_rate=loss*limits.min_leverage/(price*2)), dict(stop=price-loss/2), 'ACCOUNT_ENTRY_STOP_LIMIT'),
                ]:
                    with self.subTest(reason=reason), self.assertRaisesRegex(ValueError,reason):
                        check_fill_limits(connection, account, {**payload, **override}, **{**args, **change})
