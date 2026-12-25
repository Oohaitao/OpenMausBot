"""Versioned position policy, independent of AI observation frequency."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class HoldingPolicy(BaseModel):
    model_config=ConfigDict(extra='forbid',allow_inf_nan=False,strict=True)
    schema_version: Literal['holding_policy_v1']='holding_policy_v1'
    max_holding_seconds: int=Field(gt=0)
    max_additions: int=Field(ge=0)
    min_action_interval_seconds: int=Field(ge=0)
    max_position_portion: float=Field(gt=0,le=1)
    leverage_cap: int=Field(ge=1)
    allow_reduce: bool
    allow_stop_widening: bool=False


class ManagementRules(BaseModel):
    """Falsifiable deterministic policy; model suggestions cannot extend it."""
    model_config=ConfigDict(extra='forbid',allow_inf_nan=False,strict=True)
    add_on_new_signal: bool
    reduce_on_signal_loss: bool
    initial_position_portion: float=Field(gt=0,le=1)
    addition_portion: float=Field(gt=0,le=1)
    reduction_fraction: float=Field(gt=0,le=1)
