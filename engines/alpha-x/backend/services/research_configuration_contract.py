"""Original account research and initialization settings, without the retired model platform."""
from datetime import date
from typing import Literal

from pydantic import Field, field_validator, model_validator

from services.strategy_schema import Strict
from services.research_request import FactorCombination, MAX_RESEARCH_TOKEN_BUDGET

MAX_CALL_TIMEOUT_SECONDS = 3600

AGGRESSIVE_MAX_CANDIDATES = 8
AGGRESSIVE_MAX_RUNTIME_SECONDS = 3600
AGGRESSIVE_MAX_TRAIN_COMBINATIONS = 32
AGGRESSIVE_MAX_TRIALS = 32
AGGRESSIVE_TOKEN_BUDGET = 10_000_000


class ResearchConfig(Strict):
    enabled: bool = False
    python_enabled: bool = False
    trusted_code_enabled: bool = False
    max_candidates: int = Field(default=AGGRESSIVE_MAX_CANDIDATES, ge=1, le=8)
    max_trials: int = Field(default=AGGRESSIVE_MAX_TRIALS, ge=1, le=32)
    token_budget: int = Field(default=AGGRESSIVE_TOKEN_BUDGET, ge=500, le=MAX_RESEARCH_TOKEN_BUDGET)
    max_runtime_seconds: int = Field(default=AGGRESSIVE_MAX_RUNTIME_SECONDS, ge=1, description='Research execution wall time, excluding queue wait; no implicit call-timeout cap.')
    max_train_combinations: int = Field(default=AGGRESSIVE_MAX_TRAIN_COMBINATIONS, ge=1, le=128)
    minimum_directions: int = Field(default=3, ge=1, le=10)
    maximum_directions: int = Field(default=5, ge=1, le=10)
    minimum_combination_factors: int = Field(default=2, ge=1, le=12)
    maximum_combination_factors: int = Field(default=4, ge=1, le=12)
    require_baselines: bool = True
    # Costs are optional evidence.  A missing value is intentionally different
    # from zero and is recorded as unavailable by the replay reports.
    research_fee_rate: float | None = Field(default=None, ge=0, le=.01)
    research_slippage: float | None = Field(default=None, ge=0, le=.01)
    research_funding_rate: float = Field(default=.001, ge=0, le=.1,
        description='冻结配置使用的单边 Funding 成本比例；完整窗口训练与正式历史回放统一按保证金使用该值')
    trade_cooldown_minutes: int = Field(default=0, ge=0,
        description='模拟交易动作后的冷却分钟数；只阻止新的开仓和加仓，不阻止风险退出')
    minimum_total_trades: int = Field(default=1, ge=1,
        description='训练或验证完成交易总数的最低门槛')
    minimum_final_net_return_percent: float = Field(default=0, ge=-100, le=10000,
        description='统一资金账本最终净收益百分比最低门槛')
    training_initial_equity: float | None = Field(default=None, gt=0,
        description='唯一的研究模拟初始资金来源；必须由账户配置保存后才能启动新任务')
    python_timeout_seconds: int = Field(default=60, ge=1, le=MAX_CALL_TIMEOUT_SECONDS,
        description='单次 Python 实验时限；上限与平台统一调用超时一致，实际仍受任务剩余总时限限制')
    max_factor_shortlist: int = Field(default=12, ge=1, le=20)
    recent_training_job_count: int = Field(default=3, ge=1,
        description='默认输入最近多少个同账户、同标的、同行情源、同课题的历史训练任务；完整账本按需读取，全历史查重不受此数量限制')
    maximum_factor_missing_rate: float = Field(default=.2, ge=0, le=1)
    factor_redundancy_threshold: float = Field(default=.85, gt=0, le=1)
    artifact_retention_days: int = Field(default=7, ge=1, le=90, description="临时实验产物及运行日志保留天数；冻结数据和成功实验源码不自动过期")
    # Model-context windows are account configuration, separate from the
    # deterministic rolling training window.  A missing value is invalid at
    # launch time so a runtime default can never silently widen the prompt.
    context_4h_bars: int | None = Field(default=None, ge=1, le=2000)
    context_1h_bars: int | None = Field(default=None, ge=1, le=4000)
    context_3m_bars: int | None = Field(default=None, ge=1, le=10000)

    @model_validator(mode='after')
    def budgets(self):
        if self.max_candidates > self.max_trials:
            raise ValueError('candidate_budget_exceeds_trial_budget')
        if self.minimum_directions > self.maximum_directions or self.minimum_combination_factors > self.maximum_combination_factors:
            raise ValueError('invalid_exploration_policy')
        return self


class ResearchPreset(Strict):
    symbols: list[str] = Field(min_length=1, max_length=20)
    source: Literal['binance', 'hyperliquid']
    executionExchange: Literal['binance','hyperliquid'] | None = None
    period: Literal['3m', '5m', '15m', '1h', '4h', '1d']
    windowMode: Literal['FIXED_DATE', 'LAST_N_DAYS', 'LAST_N_HOURS'] = 'FIXED_DATE'
    recentDays: int | None = Field(default=None, strict=True, ge=1, le=180)
    recentHours: int | None = Field(default=None, strict=True, ge=1, le=4320)
    startDate: str = Field(default='', pattern=r'^(?:\d{4}-\d{2}-\d{2})?$')
    end_mode: Literal['LATEST_CLOSED','FIXED_DATE'] = 'LATEST_CLOSED'
    endDate: str = Field(default='', pattern=r'^(?:\d{4}-\d{2}-\d{2})?$')
    # The fixed topic owns the factor allowlist.  The research form only
    # chooses factor periods; the server materializes the selected topic's
    # saved allowlist into each combination when a request is built.
    topicKey: Literal['TREND_FOLLOWING', 'MEAN_REVERSION', 'BREAKOUT', 'MOMENTUM', 'VOLATILITY', 'FLOW_CONFIRMATION', 'MULTI_FACTOR', 'DEFENSIVE'] = 'MULTI_FACTOR'
    factorCombinations: list[FactorCombination] = Field(min_length=1, max_length=6)
    risk: Literal['保守', '平衡', '激进']
    budget: str = Field(max_length=30)
    selection: Literal['AUTO', 'MANUAL']
    factors: str = Field(max_length=2000)
    goal: str = Field(min_length=1, max_length=4000)
    python: bool

    @model_validator(mode='after')
    def end_semantics(self):
        if self.windowMode == 'LAST_N_DAYS' and self.recentDays is None:
            raise ValueError('RESEARCH_RECENT_DAYS_REQUIRED')
        if self.windowMode == 'LAST_N_HOURS' and self.recentHours is None:
            raise ValueError('RESEARCH_RECENT_HOURS_REQUIRED')
        if self.windowMode != 'FIXED_DATE' and (self.startDate or self.endDate):
            raise ValueError('RELATIVE_WINDOW_CANNOT_INCLUDE_FIXED_DATES')
        if self.windowMode == 'FIXED_DATE' and (self.recentDays is not None or self.recentHours is not None):
            raise ValueError('FIXED_WINDOW_CANNOT_INCLUDE_RELATIVE_SIZE')
        if self.windowMode == 'FIXED_DATE' and self.endDate and not self.startDate:
            raise ValueError('RESEARCH_START_REQUIRED_WITH_FIXED_END')
        self.end_mode='FIXED_DATE' if self.windowMode == 'FIXED_DATE' and self.endDate else 'LATEST_CLOSED'
        return self

    @field_validator('startDate', 'endDate')
    @classmethod
    def valid_date(cls, value):
        if value: date.fromisoformat(value)
        return value


class InitializationPolicy(Strict):
    max_attempts: int = Field(ge=1)
    max_consecutive_failures: int = Field(ge=1)
    max_total_tokens: int = Field(ge=500)
    max_total_duration: int = Field(ge=1)
    research_diversity_policy: str = Field(min_length=1, max_length=2000)
    retry_policy: Literal['STOP_ON_TECHNICAL_FAILURE', 'CONTINUE_WITH_NEW_DIRECTION']



class FactorPreference(Strict):
    research_enabled: bool = True
    favorite: bool = False
    research_weight: float = Field(default=1., ge=0, le=10)


class FactorPreferences(Strict):
    factors: dict[str, FactorPreference] = Field(default_factory=dict, max_length=1000)


class TopicPreference(Strict):
    allowed_factor_names: list[str] = Field(max_length=500)
    news_enabled: bool = True
    enabled: bool = True


class ResearchConfigurationWrite(Strict):
    market_type: Literal['CRYPTO', 'US_EQUITY'] = 'CRYPTO'
    account_id: int = Field(gt=0, le=2147483647)
    expected_revision: str = Field(pattern=r'^[0-9a-f]{64}$')
    resources: ResearchConfig | None = None
    research: ResearchPreset | None = None
    topics: dict[str, TopicPreference] | None = None
    factor_pool: FactorPreferences | None = None
    initialization: InitializationPolicy | None = None
    approval: dict | None = None
