"""Review original deterministic rules using a retained reflection episode."""
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field, ValidationError

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.strategy_schema import Strict
from services.trading_portfolio import row
from services.trading_risk_engine import RiskEngine
from services.trading_risk_policy import configured_limits


class RequestedRisk(Strict):
    target_portion: float = Field(ge=0, le=1)
    leverage: int = Field(ge=1, le=100)


class Protection(Strict):
    price: float | None = Field(default=None, gt=0)


class EntryPlan(Protection):
    type: Literal['market', 'limit', 'market_or_limit'] = 'market'
    reason: str = ''


class RecordedIntent(BaseModel):
    snapshot_id: str
    symbol: str
    operation: Literal['buy', 'sell', 'hold', 'close', 'cancel']
    direction: Literal['long', 'short', 'none']
    thesis: str
    requested_risk: RequestedRisk
    entry_plan: EntryPlan = Field(default_factory=EntryPlan)
    take_profit: Protection = Field(default_factory=Protection)
    stop_loss: Protection = Field(default_factory=Protection)


def review_risk(owner, request):
    scope = {'account': request.account_id, 'symbol': request.symbol, 'snapshot': request.snapshot_id,
             'source': request.source}
    with read_engine().connect() as connection:
        require_owned_account(request.account_id, owner, connection=connection)
        evidence = row(connection, '''
            SELECT e.id, e.context->'original_snapshot' AS snapshot, e.context->'decision' AS decision,
                e.context->'risk' AS prior_risk, a.engine_type, a.max_leverage,
                d.exchange AS execution_exchange
            FROM reflection_episodes e JOIN accounts a ON a.id = e.account_id
            LEFT JOIN ai_decision_logs d ON CAST(d.id AS text) = e.context->>'decision_id'
                AND d.account_id = e.account_id
            WHERE e.account_id = :account AND e.symbol = :symbol AND e.market_source = :source
                AND e.context->>'snapshot_id' = :snapshot
            ORDER BY e.created_at DESC, e.id DESC LIMIT 1
        ''', scope)
        if evidence is None or not evidence['snapshot'] or not evidence['decision']:
            raise HTTPException(404, 'Full execution review evidence not retained')
        snapshot = evidence['snapshot']
        if ((snapshot.get('snapshot_id'), snapshot.get('symbol'), snapshot.get('market_source'), snapshot.get('environment'))
                != (request.snapshot_id, request.symbol, request.source, 'mainnet')):
            raise HTTPException(409, 'Recorded snapshot scope mismatch')
        portfolio = snapshot.get('portfolio')
        risk_state = snapshot.get('risk_state')
        if not isinstance(portfolio, dict) or not isinstance(risk_state, dict):
            raise HTTPException(409, 'Recorded portfolio or risk evidence unavailable')
        exchange = risk_state.get('execution_exchange') or evidence['execution_exchange']
        if exchange not in {'binance', 'hyperliquid'}:
            raise HTTPException(409, 'Recorded execution exchange unavailable')
        limits = configured_limits(connection, request.account_id, exchange, evidence['max_leverage'])
    try:
        intent = RecordedIntent.model_validate(evidence['decision'])
        recorded_time = datetime.fromisoformat(snapshot['timestamp'])
        if recorded_time.tzinfo is None:
            recorded_time = recorded_time.replace(tzinfo=timezone.utc)
        observed_at = recorded_time.astimezone(timezone.utc).isoformat()
        state = {**risk_state, 'execution_exchange': exchange, 'margin_per_entry': limits.margin_per_entry,
                 'margin_total': limits.margin_total, 'entry_deviation': limits.entry_deviation, 'stop_risk': limits.stop_risk,
                 'min_stop_distance': max(limits.stop_min, float(risk_state.get('min_stop_distance', 0))),
                 'min_take_profit_distance': limits.take_profit_min,
                 'position_portion_tolerance': limits.position_portion_tolerance if evidence['engine_type'] == 'FACTOR_DRIVEN' else 0}
        maximum = min(limits.max_leverage, risk_state.get('max_leverage', limits.max_leverage))
        result = RiskEngine().validate_and_normalize(intent,
            SimpleNamespace(snapshot_id=request.snapshot_id, symbol=request.symbol, data=snapshot),
            portfolio, maximum, state)
    except (ValidationError, KeyError, TypeError, ValueError, OverflowError):
        raise HTTPException(409, 'Recorded risk evidence is incomplete') from None
    prior = evidence['prior_risk'] or {}
    return {'snapshot_id': request.snapshot_id, 'observed_at': observed_at, 'episode_id': evidence['id'],
            'exchange': exchange, 'approved': result.approved, 'reason': result.reason,
            'prior_approved': prior.get('approved'), 'prior_reason': prior.get('reason'),
            'leverage': result.decision.get('leverage'), 'target_portion': result.decision.get('target_portion_of_balance')}
