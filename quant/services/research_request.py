"""OpenMausBot Quant research intent and frozen execution-window contract."""
from typing import Literal
from pydantic import Field, model_validator
from services.strategy_schema import FAMILIES, Strict


AGGRESSIVE_MATCHING_TIMEFRAME = '3m'
MAX_RESEARCH_TOKEN_BUDGET = 1_000_000_000
from services.research_request_timeframes import TIMEFRAMES


class FactorCombination(Strict):
    period: Literal['3m', '5m', '15m', '1h', '4h', '1d']
    factors: list[str] = Field(min_length=1, max_length=100)


class EquityResearchRequest(Strict):
    account_id: int = Field(gt=0, le=2147483647)
    instrument_id: str = Field(min_length=1, max_length=512)
    topic_key: Literal['ES01', 'ES02', 'ES03', 'ES04', 'ES05', 'ES06', 'ES07', 'ES08', 'ES09', 'ES10']
    start: int = Field(gt=0)
    end: int = Field(gt=0)
    names: list[str] = Field(min_length=1, max_length=12)
    roster_id: str | None = Field(default=None, pattern=r"^[0-9a-f-]{36}$")
    reference_instrument_id: str | None = Field(default=None, max_length=512)
    benchmark_instrument_id: str | None = Field(default=None, max_length=512)
    crypto_reference_source: Literal['binance', 'hyperliquid'] | None = None
    crypto_reference_symbol: str | None = Field(default=None, pattern=r'^[A-Z0-9]{1,20}$')
    fee_rate: float = Field(ge=0, le=.01)
    slippage: float = Field(ge=0, le=.01)
    cost_source: str = Field(min_length=1, max_length=500)
    research_goal: str = Field(min_length=1, max_length=4500)
    capability_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$', exclude_if=lambda v: v is None)
    token_budget: int | None = Field(default=None, ge=500, le=MAX_RESEARCH_TOKEN_BUDGET, exclude_if=lambda v: v is None)
    research_mode: Literal['AI_DSL', 'AI_PYTHON'] = 'AI_DSL'
    strategy: dict | None = None

    @model_validator(mode='after')
    def window(self):
        import time
        if not self.start < self.end <= int(time.time()) or self.start % 60 or self.end % 60 or self.end - self.start > 10000 * 60:
            raise ValueError('INVALID_EQUITY_RESEARCH_WINDOW')
        if self.research_mode == 'AI_PYTHON' and self.strategy is not None:
            raise ValueError('EQUITY_PYTHON_REQUIRES_MODEL_GENERATION')
        return self


class ResearchRequest(Strict):
    @model_validator(mode='before')
    @classmethod
    def discard_retired_ranking_parameter(cls, value):
        # The public request contract is factor_combinations.  A request that
        # still sends the retired flat period list is rejected explicitly so a
        # second, ambiguous configuration cannot enter the queue.
        if isinstance(value, dict) and 'factor_periods' in value:
            raise ValueError('RETIRED_FACTOR_PERIODS_USE_FACTOR_COMBINATIONS')
        if isinstance(value, dict) and 'topic_key' not in value and value.get('family') in FAMILIES:
            value = {**value, 'topic_key': value['family']}
        if isinstance(value, dict) and 'family' not in value and value.get('topic_key') in FAMILIES:
            value = {**value, 'family': value['topic_key']}
        return value

    account_id: int = Field(gt=0)
    symbol: str = Field(default='BTC', pattern=r'^[A-Z0-9]{1,20}$')
    market_source: Literal['binance', 'hyperliquid'] = 'binance'
    execution_exchange: Literal['binance','hyperliquid'] | None = None
    matching_timeframe: Literal['3m', '5m', '15m', '1h', '4h', '1d'] = AGGRESSIVE_MATCHING_TIMEFRAME
    factor_selection: Literal['AUTO', 'MANUAL'] = 'AUTO'
    # Each new autonomous run is assigned to one fixed research topic.  It is
    # persisted so the topic allowlist can be frozen and audited with the run.
    topic_key: Literal['TREND_FOLLOWING', 'MEAN_REVERSION', 'BREAKOUT', 'MOMENTUM', 'VOLATILITY', 'FLOW_CONFIRMATION', 'MULTI_FACTOR', 'DEFENSIVE'] = 'MULTI_FACTOR'
    window_mode: Literal['EXPLICIT', 'LAST_24_HOURS', 'LAST_N_DAYS', 'LAST_N_HOURS'] = 'EXPLICIT'
    recent_days: int | None = Field(default=None, strict=True, ge=1, le=180)
    recent_hours: int | None = Field(default=None, strict=True, ge=1, le=4320)
    factor_combinations: list[FactorCombination] = Field(min_length=1, max_length=6)
    training_costs: Literal['INCLUDED','EXCLUDED'] = 'INCLUDED'
    factors: list[str] = Field(default_factory=list, max_length=500)
    family: Literal['TREND_FOLLOWING', 'MEAN_REVERSION', 'BREAKOUT', 'MOMENTUM', 'VOLATILITY', 'FLOW_CONFIRMATION', 'DEFENSIVE', 'MULTI_FACTOR'] = 'MULTI_FACTOR'
    max_candidates: int | None = Field(default=None, ge=1, le=8,
        description='Optional per-request cap; omitted requests use the frozen account configuration.')
    max_trials: int | None = Field(default=None, ge=1, le=32,
        description='Optional per-request cap; omitted requests use the frozen account configuration.')
    token_budget: int | None = Field(default=None, ge=500, le=MAX_RESEARCH_TOKEN_BUDGET,
        description='Optional per-request cap in integer tokens; omitted requests use the frozen account research budget.')
    max_runtime_seconds: int | None = Field(default=None, ge=1, description='Optional explicit legacy request cap; null inherits the saved account total runtime.')
    start: int = Field(gt=0)
    end: int = Field(gt=0)
    fee_rate: float | None = Field(default=None, ge=0, le=.01)
    slippage: float | None = Field(default=None, ge=0, le=.01)
    funding_rate: float | None = Field(default=None, ge=0, le=.1)
    initial_equity: float | None = Field(default=None, gt=0, le=100000000)
    use_ai: bool = False
    capability_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$', exclude_if=lambda v: v is None)
    research_mode: Literal['TEMPLATE', 'AI_DSL', 'AI_PYTHON'] | None = None
    research_goal: str = Field(default='Discover a falsifiable factor strategy using frozen evidence.', max_length=4500)

    @model_validator(mode='after')
    def window(self):
        import time
        if self.window_mode == 'LAST_N_DAYS' and self.recent_days is None:
            raise ValueError('RESEARCH_RECENT_DAYS_REQUIRED')
        if self.window_mode == 'LAST_N_HOURS' and self.recent_hours is None:
            raise ValueError('RESEARCH_RECENT_HOURS_REQUIRED')
        if self.window_mode == 'EXPLICIT' and (self.recent_days is not None or self.recent_hours is not None):
            raise ValueError('FIXED_WINDOW_CANNOT_INCLUDE_RELATIVE_SIZE')
        if self.end <= self.start or self.end > int(time.time()):
            raise ValueError('invalid_research_window')
        if self.max_candidates is not None and self.max_trials is not None and self.max_candidates > self.max_trials:
            raise ValueError('candidate_budget_exceeds_trial_budget')
        periods = [combo.period for combo in self.factor_combinations]
        if len(periods) != len(set(periods)):
            raise ValueError('DUPLICATE_FACTOR_COMBINATION_PERIOD')
        if any(len(set(combo.factors)) != len(combo.factors) for combo in self.factor_combinations):
            raise ValueError('DUPLICATE_FACTOR_IN_COMBINATION')
        execution_seconds = TIMEFRAMES[self.matching_timeframe]
        if any(TIMEFRAMES[period] % execution_seconds for period in periods):
            raise ValueError('ANALYSIS_EXECUTION_RATIO_INVALID')
        return self

    @property
    def factor_periods(self) -> list[str]:
        """Derived period view used by the deterministic engine.

        It is deliberately not a serialized input field.  The saved account
        combination list remains the only source of period selection.
        """
        return [combo.period for combo in self.factor_combinations]
