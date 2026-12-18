"""Structured analysis and decision contracts of the Alpha-X adaptive cycle."""
from datetime import datetime, timezone
from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator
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


class MemoryUse(Strict):
    memory_id: str = Field(min_length=1, max_length=160)
    use: Literal['cited', 'adopted', 'rejected']
    affected: str = Field(min_length=1, max_length=180)
    reason: str = Field(min_length=1, max_length=240)
    counter_evidence: list[Annotated[str, Field(max_length=180)]] = Field(default_factory=list, max_length=3)
    review_after: StrictInt | None = None


class MarketObservation(Strict):
    finding: str = Field(min_length=1, max_length=360)
    counter_evidence: list[Annotated[str, Field(max_length=180)]] = Field(min_length=1, max_length=3)
    invalidation: str = Field(min_length=1, max_length=180)


class WithMemoryUse(Strict):
    memory_usage: list[MemoryUse] = Field(default_factory=list, max_length=6)


class ThesisUpdate(WithMemoryUse):
    observation: MarketObservation | None = None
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


class PlanDecision(WithMemoryUse):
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


ShortEvidence = Annotated[str, Field(max_length=180)]

class EvidenceSection(BaseModel):
    bias: Literal['bullish', 'bearish', 'neutral']
    strength: float = Field(ge=0, le=1)


class KeyLevel(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    kind: Literal['support', 'resistance']
    price: float = Field(gt=0)
    timeframe: Literal['1m', '3m', '15m', '1h', '4h', '1d']
    bar_timestamp: int = Field(ge=0)


class VolatilityReference(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    timeframe: Literal['3m', '15m', '1h', '4h']
    atr: float | None = Field(default=None, gt=0)
    source: str
    bar_timestamp: int | None = None


class LiquidationAnalysis(BaseModel):
    """Compact interpretation only; runtime supplies market numbers once."""
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    near_term_pressure: Literal['UPSIDE', 'DOWNSIDE', 'BALANCED', 'UNCERTAIN']
    pressure_strength: Literal['WEAK', 'MODERATE', 'STRONG']
    interpretation: str = Field(min_length=1, max_length=240)
    confidence: float = Field(ge=0, le=1)


class AnalysisResult(BaseModel):
    model_config = ConfigDict(extra='forbid')
    agent: Literal['analysis'] = 'analysis'
    snapshot_id: str
    market_regime: str
    directional_bias: Literal['bullish', 'bearish', 'neutral']
    confidence: float = Field(ge=0, le=1)
    horizon: str
    technical: EvidenceSection
    flow: EvidenceSection
    derivatives: EvidenceSection
    news_risk: Literal['low', 'medium', 'high']
    evidence: list[str]
    risks: list[str]
    invalidation: list[str]
    data_quality: float = Field(ge=0, le=1)
    summary: str
    # Additive defaults keep historical AnalysisResult records readable.
    symbol: str | None = None
    key_levels: list[KeyLevel] = Field(default_factory=list, max_length=8)
    volatility_context: list[VolatilityReference] = Field(default_factory=list, max_length=4)
    liquidation_analysis: LiquidationAnalysis | None = None


class AnalysisOutput(AnalysisResult):
    market_regime: str = Field(max_length=80)
    horizon: str = Field(max_length=60)
    evidence: list[ShortEvidence] = Field(max_length=5)
    risks: list[ShortEvidence] = Field(max_length=3)
    invalidation: list[ShortEvidence] = Field(max_length=3)
    summary: str = Field(max_length=240)
    key_levels: list[KeyLevel] = Field(default_factory=list, max_length=4)
    # Runtime attaches ATR references deterministically after generation.
    volatility_context: list[VolatilityReference] = Field(default_factory=list, max_length=0)


class WaitCondition(BaseModel):
    """A numeric comparison on an allowlisted frozen-snapshot fact."""
    model_config = ConfigDict(extra='forbid', frozen=True, allow_inf_nan=False)
    field: Literal['price', 'mark_price', 'oracle_price', 'atr14', 'rsi14',
        'ema20_deviation', 'ema50_deviation', 'macd_histogram', 'price_atr',
        'price_range_atr', 'volume_ratio_20', 'return_10', 'cvd',
        'open_interest', 'funding_rate', 'cvd_ratio', 'oi_delta']
    timeframe: Literal['3m', '15m', '1h', '4h'] | None = None
    operator: Literal['gt', 'gte', 'lt', 'lte', 'eq']
    threshold: float = Field(strict=True)
    expires_at: datetime

    @model_validator(mode='after')
    def explicit_scope_and_expiry(self):
        unscoped = {'price', 'mark_price', 'oracle_price', 'open_interest', 'funding_rate'}
        if (self.field in unscoped) != (self.timeframe is None):
            raise ValueError('condition_timeframe_mismatch')
        if self.expires_at.tzinfo is None or self.expires_at.utcoffset() != timezone.utc.utcoffset(self.expires_at):
            raise ValueError('condition_expiry_requires_utc')
        return self


class CandidateAction(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    id: str = Field(min_length=1, max_length=80)
    intent: TradeIntentOutput
    score: float = Field(ge=0, le=1, strict=True)
    explanation: str = Field(min_length=1, max_length=600)
    conditions: list[WaitCondition] = Field(default_factory=list, max_length=4)

    @model_validator(mode='after')
    def bounded_intent(self):
        for field in ('thesis', 'counter_thesis', 'invalidation'):
            if len(getattr(self.intent, field)) > 600:
                raise ValueError('candidate_intent_text_limit')
        if len(self.intent.expected_horizon) > 120 or len(self.intent.entry_plan.reason) > 320:
            raise ValueError('candidate_intent_text_limit')
        if len(self.intent.memory_refs) > 8 or any(len(ref) > 160 for ref in self.intent.memory_refs):
            raise ValueError('candidate_memory_ref_limit')
        return self


class DecisionEnvelope(BaseModel):
    model_config = ConfigDict(extra='forbid')
    intent: TradeIntentOutput
    candidate_actions: list[CandidateAction] = Field(min_length=2, max_length=4)
    selected_candidate_id: str = Field(min_length=1, max_length=80)
    wait_for: list[WaitCondition] = Field(default_factory=list, max_length=4)

    @model_validator(mode='after')
    def selected_intent_matches(self):
        if len({c.id for c in self.candidate_actions}) != len(self.candidate_actions):
            raise ValueError('duplicate_candidate_id')
        if not any(c.intent.operation == 'hold' for c in self.candidate_actions):
            raise ValueError('hold_candidate_required')
        if any((c.intent.snapshot_id, c.intent.symbol) != (self.intent.snapshot_id, self.intent.symbol)
               for c in self.candidate_actions):
            raise ValueError('candidate_snapshot_mismatch')
        selected = next((c for c in self.candidate_actions if c.id == self.selected_candidate_id), None)
        if selected is None or selected.intent.model_dump() != self.intent.model_dump():
            raise ValueError('selected_candidate_intent_mismatch')
        if self.wait_for and self.intent.operation != 'hold':
            raise ValueError('wait_requires_hold')
        return self


class CandidateActionOutput(CandidateAction):
    intent: TradeIntentOutput
    explanation: str = Field(min_length=1, max_length=180)


class DecisionEnvelopeOutput(DecisionEnvelope):
    memory_usage: list[MemoryUse] = Field(default_factory=list, max_length=6)
    intent: TradeIntentOutput
    candidate_actions: list[CandidateActionOutput] = Field(min_length=2, max_length=4)


EvidenceType = Literal['kline_detail', 'technical_detail', 'flow_detail', 'derivatives_detail',
                       'orderbook_detail', 'liquidation_detail', 'global_market_detail', 'news_detail']


class EvidenceRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    type: EvidenceType
    timeframe: Literal['1m', '3m', '15m', '1h', '4h', '1d']
    limit: StrictInt = Field(default=20, ge=1, le=100)
    reason: str = Field(min_length=1, max_length=320)


class SelectionTurn(Strict):
    final_result: PoolSelection | None
    evidence_requests: list[EvidenceRequest] = Field(max_length=3)

    @model_validator(mode='after')
    def exclusive_branch(self):
        if bool(self.evidence_requests) == bool(self.final_result):
            raise ValueError('FINAL_SELECTION_OR_EVIDENCE_REQUEST_REQUIRED')
        return self


class Observation(BaseModel):
    model_config = ConfigDict(extra='forbid')
    fact: str = Field(min_length=1, max_length=320)
    importance: Literal['low', 'medium', 'high']


class Hypothesis(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=160)
    evidence_score: float = Field(ge=0, le=1)
    supporting: list[str] = Field(default_factory=list, max_length=8)
    contradicting: list[str] = Field(default_factory=list, max_length=8)


class AnalysisTurnResult(BaseModel):
    model_config = ConfigDict(extra='forbid')
    status: Literal['needs_evidence', 'final']
    snapshot_id: str
    symbol: str
    observations: list[Observation] = Field(default_factory=list, max_length=8)
    hypotheses: list[Hypothesis] = Field(default_factory=list, max_length=4)
    unresolved_questions: list[str] = Field(default_factory=list, max_length=8)
    evidence_requests: list[EvidenceRequest] = Field(default_factory=list, max_length=3)
    final_result: AnalysisResult | None = None

    @model_validator(mode='after')
    def exclusive_branch(self):
        if self.status == 'needs_evidence' and (not self.evidence_requests or self.final_result is not None):
            raise ValueError('needs_evidence_requires_requests_without_final')
        if self.status == 'final' and (self.final_result is None or self.evidence_requests):
            raise ValueError('final_requires_result_without_requests')
        if self.final_result is not None and (self.final_result.snapshot_id != self.snapshot_id or
                                               self.final_result.symbol not in (None, self.symbol)):
            raise ValueError('analysis_snapshot_mismatch')
        if len({h.id for h in self.hypotheses}) != len(self.hypotheses):
            raise ValueError('duplicate_hypothesis_id')
        return self


class HypothesisOutput(Hypothesis):
    supporting: list[ShortEvidence] = Field(default_factory=list, max_length=3)
    contradicting: list[ShortEvidence] = Field(default_factory=list, max_length=3)


class AnalysisTurnOutput(AnalysisTurnResult):
    hypotheses: list[HypothesisOutput] = Field(default_factory=list, max_length=4)
    unresolved_questions: list[ShortEvidence] = Field(default_factory=list, max_length=4)
    final_result: AnalysisOutput | None = None
