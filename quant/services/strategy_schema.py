"""One strict, non-executable strategy language shared by research and Shadow."""
from contextvars import ContextVar
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

from services.canonical_market.source import INSTRUMENT_TYPES, MarketType, instrument_id as canonical_instrument_id
from services.holding_schema import HoldingPolicy, ManagementRules
from services.evidence_hash import digest
from services.research_request_timeframes import TIMEFRAMES


# DTO compatibility values only; account execution reads persisted settings.
AGGRESSIVE_EXECUTION_TIMEFRAME = '3m'
AGGRESSIVE_MATCHING_TIMEFRAME = '3m'
MatchingTimeframe = Literal['3m', '5m', '15m', '1h', '4h', '1d']
ExecutionTimeframe = Literal['3m', '5m', '15m', '1h']

FAMILIES = {
    'TREND_FOLLOWING': '趋势跟随', 'MEAN_REVERSION': '均值回归',
    'BREAKOUT': '突破确认', 'MOMENTUM': '动量延续',
    'VOLATILITY': '波动率策略', 'FLOW_CONFIRMATION': '资金流确认',
    'DEFENSIVE': '防守观望', 'MULTI_FACTOR': '多因子共振',
}


registered_names = ContextVar('strategy_factor_names', default=frozenset())


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False, strict=True)


class MatchSettings(Strict):
    symbols: list[str] = Field(default_factory=lambda: ['BTC', 'ETH'], min_length=1, max_length=20)
    market_source: Literal['binance', 'hyperliquid'] = 'binance'
    default_timeframe: MatchingTimeframe = AGGRESSIVE_MATCHING_TIMEFRAME
    symbol_overrides: dict[str, MatchingTimeframe] = Field(default_factory=dict, max_length=20)
    execution_timeframe: ExecutionTimeframe = AGGRESSIVE_EXECUTION_TIMEFRAME
    max_wait_seconds: int = Field(default=600, ge=0, le=3600)
    min_score: float = Field(default=.6, ge=0, le=1)
    min_improvement: float = Field(default=.1, ge=0, le=1)
    cooldown_seconds: int = Field(default=3600, ge=0, le=86400)
    auto_match: bool = False
    execution_mode: Literal['SHADOW'] = 'SHADOW'
    memory_enabled: bool = False

    @model_validator(mode='after')
    def valid_symbols(self):
        if any(not symbol.isalnum() or not symbol.isupper() or len(symbol) > 20
               for symbol in [*self.symbols, *self.symbol_overrides]):
            raise ValueError('invalid_symbol')
        if len(self.symbols) != len(set(self.symbols)):
            raise ValueError('duplicate_symbols')
        return self


class FactorRule(Strict):
    name: str = Field(min_length=1, max_length=80)
    period: Literal['1m', '3m', '5m', '15m', '1h', '4h', '1d']
    role: Literal['regime', 'direction', 'timing', 'risk_filter']
    op: Literal['exists', 'gt', 'gte', 'lt', 'lte', 'between'] = 'exists'
    value: float | None = None
    upper: float | None = None
    required: bool = True
    group: str = Field(default='default', max_length=80)

    @model_validator(mode='after')
    def thresholds(self):
        if self.op != 'exists' and self.value is None:
            raise ValueError('threshold_required')
        if self.op == 'between' and (self.upper is None or self.upper < self.value):
            raise ValueError('invalid_range')
        return self


class RiskRules(Strict):
    require_stop_loss: Literal[True] = True
    stop_loss_atr: float = Field(default=2., gt=0, le=10)
    take_profit_atr: float = Field(default=3., gt=0, le=30)
    max_holding_bars: int = Field(default=96, ge=1, le=10080,
        description='Maximum holding in execution_timeframe bars, not minute bars. '
        'For example, 96 bars at 4h is 16 days. Select explicitly for the research hypothesis; '
        'the default is legacy compatibility, not a recommended duration. '
        'The holding policy governs continuous position management within the configured window.')


class StrategyDSL(Strict):
    schema_version: Literal['alpha_strategy_v1'] = 'alpha_strategy_v1'
    market_type: MarketType = 'CRYPTO'
    account_id: int | None = Field(default=None, ge=1, le=2147483647)
    instrument_id: str | None = Field(default=None, min_length=1, max_length=512)
    name: str = Field(min_length=1, max_length=160)
    family: Literal['TREND_FOLLOWING', 'MEAN_REVERSION', 'BREAKOUT', 'MOMENTUM', 'VOLATILITY', 'FLOW_CONFIRMATION', 'DEFENSIVE', 'MULTI_FACTOR']
    symbols: list[str] = Field(min_length=1, max_length=10)
    market_sources: list[Literal['binance', 'hyperliquid']] = Field(min_length=1, max_length=2)
    compatible_matching_timeframes: list[Literal['3m', '5m', '15m', '1h', '4h', '1d']] = Field(min_length=1, max_length=6)
    factor_timeframes: list[Literal['1m', '3m', '5m', '15m', '1h', '4h', '1d']] = Field(min_length=1, max_length=7)
    execution_timeframe: Literal['1m', '3m', '5m', '15m', '1h', '4h', '1d'] = AGGRESSIVE_EXECUTION_TIMEFRAME
    evaluation_horizons: list[Literal['4h', '1d', '3d', '7d']] = Field(default_factory=lambda: ['1d'])
    regime_allow: list[Literal['TREND_UP', 'TREND_DOWN', 'RANGE', 'BREAKOUT', 'HIGH_VOLATILITY', 'UNCERTAIN']] = Field(min_length=1)
    factor_requirements: list[FactorRule] = Field(min_length=1, max_length=12)
    direction: Literal['long', 'short', 'observe'] = 'observe'
    condition_logic: Literal['ALL'] = 'ALL'
    risk: RiskRules = Field(default_factory=RiskRules)
    research_only: bool = True
    holding_policy: HoldingPolicy
    management_rules: ManagementRules
    signal_timeframe: Literal['1m','3m','5m','15m','1h','4h','1d']

    @model_serializer(mode='wrap')
    def serialize_definition(self, handler):
        definition = handler(self)
        if self.market_type == 'CRYPTO':
            # Legacy immutable definitions hash the full serialized document.
            definition.pop('market_type', None)
            definition.pop('account_id', None)
            definition.pop('instrument_id', None)
        return definition

    @model_validator(mode='after')
    def factors(self):
        if max(self.management_rules.initial_position_portion,self.management_rules.addition_portion)>self.holding_policy.max_position_portion:
            raise ValueError('MANAGEMENT_SIZE_EXCEEDS_HOLDING_POLICY')
        # Availability is evidence for factor screening, not a trade signal.
        # A non-observe strategy must express a falsifiable directional or
        # timing condition; otherwise every complete factor row becomes an
        # entry and the research replay measures turnover rather than edge.
        if self.direction != 'observe' and any(
                rule.role in {'direction', 'timing'} and rule.op == 'exists'
                for rule in self.factor_requirements):
            raise ValueError('UNINFORMATIVE_TRADE_SIGNAL')
        known = set(registered_names.get())
        if self.market_type == 'US_EQUITY':
            from services.equity_factors import equity_factor_catalog

            known.update(item['name'] for item in equity_factor_catalog()['items'])
            if self.account_id is None:
                raise ValueError('EQUITY_STRATEGY_ACCOUNT_REQUIRED')
            if self.instrument_id is None or len(self.symbols) != 1 or len(self.market_sources) != 1:
                raise ValueError('EQUITY_STRATEGY_INSTRUMENT_SCOPE_REQUIRED')
            parts = self.instrument_id.split('/')
            if (len(parts) != 4 or parts[2] not in INSTRUMENT_TYPES
                    or self.instrument_id != canonical_instrument_id(
                        self.market_type, self.market_sources[0], parts[2], self.symbols[0])):
                raise ValueError('EQUITY_STRATEGY_INSTRUMENT_SCOPE_MISMATCH')
            if parts[2] == 'EQUITY_REFERENCE' and self.direction != 'observe':
                raise ValueError('EQUITY_REFERENCE_STRATEGY_MUST_OBSERVE')
        else:
            from services.factor_registry import FACTOR_REGISTRY

            known.update(f['name'] for f in FACTOR_REGISTRY)
            known.update({'NEWS_MACRO_RISK_SCORE','NEWS_HAWKISHNESS_SCORE','NEWS_EVENT_SEVERITY',
                          'NEWS_NASDAQ_LINK_SCORE','NEWS_EVENT_COUNT_24H','NEWS_DATA_QUALITY','NEWS_MACRO_EVENT_AGE_H'})
            if self.account_id is not None:
                raise ValueError('CRYPTO_STRATEGY_ACCOUNT_UNSUPPORTED')
            if self.instrument_id is not None:
                raise ValueError('CRYPTO_STRATEGY_INSTRUMENT_UNSUPPORTED')
            if any(not symbol.isalnum() or len(symbol) > 20 for symbol in self.symbols):
                raise ValueError('invalid_symbol')
        for rule in self.factor_requirements:
            if rule.name not in known:
                raise ValueError('unknown_factor:' + rule.name)
            if rule.period not in self.factor_timeframes:
                raise ValueError('undeclared_factor_timeframe')
        keys = [(r.name, r.period) for r in self.factor_requirements]
        if len(keys) != len(set(keys)):
            raise ValueError('duplicate_factor_requirement')
        return self


def satisfied(rule, value):
    import math
    if value is None or not isinstance(value, (int, float)) or not math.isfinite(value):
        return False
    return {'exists': lambda: True, 'gt': lambda: value > rule.value,
            'gte': lambda: value >= rule.value, 'lt': lambda: value < rule.value,
            'lte': lambda: value <= rule.value, 'between': lambda: rule.value <= value <= rule.upper}[rule.op]()
