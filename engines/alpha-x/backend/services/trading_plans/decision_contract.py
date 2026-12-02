"""Structured analysis and decision contracts of the Alpha-X adaptive cycle."""
from typing import Annotated, Literal
from pydantic import ConfigDict, Field, model_validator
from services.strategy_schema import Strict
from services.trading_risk_review import RecordedIntent, EntryPlan


class EntryPlanOutput(EntryPlan):
    reason: str = Field(default='', max_length=160)


class TradeIntentOutput(RecordedIntent):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    agent: Literal['decision'] = 'decision'
    confidence: float = Field(ge=0, le=1)
    thesis: str = Field(max_length=240)
    counter_thesis: str = Field(max_length=160)
    invalidation: str = Field(max_length=160)
    expected_horizon: str = Field(max_length=60)
    entry_plan: EntryPlanOutput = Field(default_factory=EntryPlanOutput)
    memory_refs: list[Annotated[str, Field(max_length=160)]] = Field(default_factory=list, max_length=8)


class ThesisUpdate(Strict):
    action: Literal['CREATE', 'KEEP', 'REINFORCE', 'WEAKEN', 'REVISE', 'INVALIDATE']
    summary: str = Field(min_length=1, max_length=1200)
    supporting_evidence: list[str] = Field(default_factory=list, max_length=12)
    invalidation: str = Field(max_length=600)
    wait_conditions: list[str] = Field(default_factory=list, max_length=4)


class PoolSelection(ThesisUpdate):
    selected_strategy_version_id: str | None
    compared_strategy_version_ids: list[str]


class PoolBatchComparison(ThesisUpdate):
    compared_strategy_version_ids: list[str]
    ranked_strategy_version_ids: list[str]


class PlanDecision(Strict):
    strategy_version_id: str
    plan_action: Literal['PROPOSE_ENTRY', 'ADD_POSITION', 'REDUCE_POSITION', 'KEEP_POSITION',
        'MOVE_STOP', 'ADJUST_TAKE_PROFIT', 'CANCEL_PENDING_ENTRY', 'EXIT_POSITION', 'WAIT']
    reason: str = Field(min_length=1, max_length=1200)
    intent: TradeIntentOutput | None = None

    @model_validator(mode='before')
    @classmethod
    def normalize_empty_wait_intent(cls, values):
        if (isinstance(values, dict) and values.get('intent') == {}
                and values.get('plan_action') in {'WAIT', 'KEEP_POSITION', 'CANCEL_PENDING_ENTRY'}):
            return {**values, 'intent': None}
        return values

    @model_validator(mode='after')
    def require_action_intent(self):
        if self.intent is None and self.plan_action not in {'WAIT', 'KEEP_POSITION', 'CANCEL_PENDING_ENTRY'}:
            raise ValueError('PLAN_ACTION_REQUIRES_TRADE_INTENT')
        if self.plan_action in {'PROPOSE_ENTRY', 'ADD_POSITION'} and self.intent is not None:
            if self.intent.operation not in {'buy', 'sell'} or self.intent.stop_loss.price is None:
                raise ValueError('ENTRY_REQUIRES_DIRECTION_AND_STOP_PRICE')
        return self
