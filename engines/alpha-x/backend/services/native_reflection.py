"""Structured reflection on existing matured shadow outcomes."""
import logging
import time
from uuid import uuid4

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import text

from database.connection import strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.news_publication import owns_ecosystem_dispatch
from services.professional_quant import run_professional
from services.quant_memory import publish_outcome_memory
from services.research_budget import deadline
from services.strategy_schema import Strict


log = logging.getLogger(__name__)


class AdaptiveReflection(Strict):
    lesson: str = Field(min_length=1, max_length=1200)
    counter_evidence: list[str] = Field(default_factory=list, max_length=8)
    proposed_research: str = Field(max_length=800)
    evidence_origin: str = Field(max_length=40)


def run_reflection_once():
    if not owns_ecosystem_dispatch():
        return False
    with strategy_write_engine().begin() as connection:
        connection.execute(text('''
            UPDATE adaptive_engine_events SET event_type='REFLECTION_UNAVAILABLE',available_at=:now,
                payload='{"reason":"REFLECTION_RECEIPT_UNCONFIRMED"}'
            WHERE event_type='REFLECTION_REQUESTED' AND event_key LIKE 'outcome-reflection:%'
              AND payload ->> 'dispatcher'='openmausbot' AND occurred_at < :now - 150
        '''), {'now': int(time.time())})
        outcome = connection.execute(text('''
            SELECT outcome.id,outcome.account_id,outcome.target_id,outcome.cutoff,outcome.report,
              account.user_id AS owner_id,plan.symbol,plan.origin_strategy_version_id,
              plan.match_run_id,plan.payload
            FROM adaptive_outcome_evaluations AS outcome
            JOIN accounts AS account ON account.id=outcome.account_id AND account.is_deleted IS FALSE
            JOIN users AS member ON member.id=account.user_id AND member.is_active='true'
            JOIN adaptive_trading_plans AS plan ON plan.id=outcome.target_id AND plan.account_id=outcome.account_id
              AND plan.execution_mode='SHADOW'
            JOIN account_agent_configs AS agent ON agent.account_id=account.id AND agent.agent_key='reflection'
              AND agent.enabled IS TRUE
            WHERE outcome.state='MATURED' AND outcome.cutoff <= :now
              AND outcome.report ->> 'evidence_origin'='SHADOW'
              AND EXISTS (SELECT 1 FROM adaptive_engine_events AS maturity
                WHERE maturity.target_id=outcome.id AND maturity.account_id=outcome.account_id
                  AND maturity.owner_id=account.user_id AND maturity.event_type='OUTCOME_MATURED'
                  AND maturity.available_at BETWEEN outcome.cutoff AND :now
                  AND CAST(maturity.payload AS jsonb)=CAST(outcome.report AS jsonb))
              AND NOT EXISTS (SELECT 1 FROM adaptive_engine_events AS history
                WHERE history.event_key='outcome-reflection:' || outcome.id)
            ORDER BY outcome.cutoff,outcome.id LIMIT 1 FOR UPDATE OF outcome SKIP LOCKED
        '''), {'now': int(time.time())}).mappings().one_or_none()
        if outcome is None:
            return False
        owner, account = outcome['owner_id'], outcome['account_id']
        try:
            require_owned_account(account, owner, connection=connection)
        except HTTPException:
            return False
        record = {'id': str(uuid4()), 'owner': owner, 'account': account, 'symbol': outcome['symbol'],
                  'target': outcome['id'], 'key': 'outcome-reflection:' + outcome['id'], 'now': int(time.time())}
        claimed = connection.execute(text('''
            INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,event_key,
                occurred_at,available_at,payload)
            VALUES (:id,:owner,:account,:symbol,'REFLECTION_REQUESTED','outcome',:target,:key,:now,:now,'{"dispatcher":"openmausbot"}')
            ON CONFLICT (event_key) DO NOTHING
        '''), record).rowcount
    if not claimed:
        return False
    facts = {'outcome_id': outcome['id'], 'observed_at': outcome['cutoff'], 'outcome': outcome['report'],
             'symbol': outcome['symbol'], 'plan_id': outcome['target_id'], 'match_run_id': outcome['match_run_id'],
             'strategy_version_id': outcome['origin_strategy_version_id'],
             'plan': {key: outcome['payload'].get(key) for key in ('market_source','realized_pnl','closed_at','performance_eligible')}}
    clock = deadline.set(time.monotonic() + 120)
    try:
        output, receipt = run_professional('reflection', 'quant-reflection-' + outcome['id'],
            'Review the observed shadow outcome and state counter-evidence and research hypotheses. '
            'Use SHADOW as evidence_origin. Market movement alone does not establish executable profit.',
            facts, AdaptiveReflection.model_json_schema(), 12000,
            business_ref={'module': 'quant', 'kind': 'shadow_outcome', 'id': outcome['id']})
        outcome_reflection = AdaptiveReflection.model_validate(output).model_dump()
        if outcome_reflection['evidence_origin'] != 'SHADOW':
            raise ValueError('REFLECTION_EVIDENCE_ORIGIN_INVALID')
        result = {'reflection': outcome_reflection, 'professional_receipt': receipt,
                  'outcome_hash': digest(outcome['report']), 'verification_status': 'PROVISIONAL'}
        state = 'REFLECTION_COMPLETED'
    except (ValueError, TypeError, KeyError) as error:
        code = str(error) if isinstance(error, ValueError) and str(error).replace('_', '').isalnum() else type(error).__name__
        result = {'reason': code}
        state = 'REFLECTION_UNAVAILABLE'
    finally:
        deadline.reset(clock)
    with strategy_write_engine().begin() as connection:
        finalized = connection.execute(text('''
            UPDATE adaptive_engine_events SET event_type=:state,available_at=:available,payload=CAST(:payload AS json)
            WHERE id=:id AND event_type='REFLECTION_REQUESTED'
        '''), {**record, 'state': state, 'available': int(time.time()), 'payload': canonical_json(result)}).rowcount
    if finalized and state == 'REFLECTION_COMPLETED':
        try:
            publish_outcome_memory(owner, account, outcome['id'])
        except HTTPException:
            log.warning('Outcome memory account no longer available (%s)', outcome['id'])
    return True
