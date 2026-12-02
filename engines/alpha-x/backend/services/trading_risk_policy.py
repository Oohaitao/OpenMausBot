"""Alpha-X trader risk limits and timing policy used by the completed-check heartbeat."""
import json
import os

from pydantic import BaseModel, ConfigDict, Field, model_validator

from services.trading_portfolio import row


class RiskLimits(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)

    max_leverage: int = Field(default=3, ge=1, le=100)
    margin_per_entry: float = Field(default=.1, gt=0, le=1)
    position_portion_tolerance: float = Field(default=0, ge=0, le=1)
    margin_total: float = Field(default=.3, gt=0, le=1)
    entry_deviation: float = Field(default=.01, gt=0, le=.01)
    stop_min: float = Field(default=.001, gt=0, le=.1)
    take_profit_min: float = Field(default=.005, gt=0, le=1)
    stop_risk: float = Field(default=.4, gt=0, le=.4)

    @model_validator(mode='after')
    def check_budget(self):
        if self.margin_per_entry > self.margin_total:
            raise ValueError('ENTRY_MARGIN_EXCEEDS_TOTAL_MARGIN')
        return self


def configured_limits(connection, account_id, source, account_leverage):
    stored = row(connection, 'SELECT value FROM system_configs WHERE key = :key',
                 {'key': f'agent_risk.{account_id}'})
    defaults = {'max_leverage': 10 if source == 'binance' else account_leverage or 3}
    if source == 'binance':
        defaults.update(entry_deviation=.003, stop_min=.0045)
    if stored:
        saved = json.loads(stored['value'])
        saved.pop('max_leverage', None)
        defaults.update(saved)
        defaults['max_leverage'] = account_leverage or defaults['max_leverage']
    if account_leverage:
        defaults['max_leverage'] = min(defaults['max_leverage'], account_leverage)
    return RiskLimits.model_validate(defaults)


class RiskRuntimePolicy(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False, strict=True)

    risk_tick_interval_seconds: float = Field(gt=0)
    risk_max_delay_seconds: float = Field(gt=0)
    risk_heartbeat_timeout_seconds: float = Field(gt=0)
    reconcile_interval_seconds: float = Field(gt=0)
    exchange_request_timeout_seconds: float = Field(gt=0, le=3600)
    recovery_retry_limit: int = Field(ge=0)
    max_gross_exposure_ratio: float = Field(gt=0)
    max_margin_ratio: float = Field(gt=0, le=1)
    max_stop_risk_ratio: float = Field(gt=0, le=1)
    max_symbol_exposure_ratio: float = Field(gt=0)
    leverage_cap: int = Field(ge=1)

    @model_validator(mode='after')
    def deadlines(self):
        if self.risk_tick_interval_seconds >= self.risk_max_delay_seconds:
            raise ValueError('RISK_TICK_MUST_PRECEDE_MAX_DELAY')
        if self.risk_heartbeat_timeout_seconds <= self.risk_tick_interval_seconds:
            raise ValueError('RISK_HEARTBEAT_MUST_EXCEED_TICK')
        if self.exchange_request_timeout_seconds > self.risk_max_delay_seconds:
            raise ValueError('EXCHANGE_TIMEOUT_EXCEEDS_RISK_DELAY')
        return self


def runtime_policy(limits, account_leverage):
    leverage = min(limits.max_leverage, account_leverage or limits.max_leverage)
    return RiskRuntimePolicy(
        risk_tick_interval_seconds=float(os.getenv('ADAPTIVE_RISK_TICK_SECONDS', '1')),
        risk_max_delay_seconds=float(os.getenv('ADAPTIVE_RISK_MAX_DELAY_SECONDS', '30')),
        risk_heartbeat_timeout_seconds=float(os.getenv('ADAPTIVE_RISK_HEARTBEAT_SECONDS', '60')),
        reconcile_interval_seconds=float(os.getenv('ADAPTIVE_RECONCILE_SECONDS', '10')),
        exchange_request_timeout_seconds=float(os.getenv('ADAPTIVE_EXCHANGE_TIMEOUT_SECONDS', '10')),
        recovery_retry_limit=int(os.getenv('ADAPTIVE_RISK_RECOVERY_RETRIES', '1')),
        max_gross_exposure_ratio=limits.margin_total * leverage, max_margin_ratio=limits.margin_total,
        max_stop_risk_ratio=limits.margin_total * limits.stop_risk,
        max_symbol_exposure_ratio=limits.margin_total * leverage, leverage_cap=leverage,
    )
