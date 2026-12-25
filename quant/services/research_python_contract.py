"""Account-frozen Python experiment configuration and result contract."""
import os
from typing import Annotated, Literal
from pydantic import Field
from .strategy_schema import Strict


def deployment_enabled(name):
    return os.getenv(name, 'false').lower() in ('true', '1', 'yes')


class PythonRuntimeConfig(Strict):
    python_enabled: bool
    python_timeout_seconds: int = Field(ge=1, le=3600)
    max_runtime_seconds: int = Field(ge=1)


class PythonInput(Strict):
    code: str = Field(min_length=1, max_length=30000)
    dataset_id: str = Field(pattern=r'^[0-9a-f-]{36}$')


class PythonReuseInput(Strict):
    """Replay verified prior code against the current frozen dataset."""
    experiment_id: str = Field(pattern=r'^[0-9a-f-]{36}$')
    dataset_id: str = Field(pattern=r'^[0-9a-f-]{36}$')


class PythonResult(Strict):
    sample_count: int | None = Field(default=None, ge=0)
    independent_event_count: int | None = Field(default=None, ge=0)
    training_window: list[int] | None = Field(default=None, min_length=2, max_length=2)
    cost_assumptions: dict = Field(default_factory=dict)
    effect_estimate: Annotated[float, Field(allow_inf_nan=False)] | dict | None = None
    uncertainty: dict = Field(default_factory=dict)
    experiment_kind: str = Field(min_length=1, max_length=80)
    code_hash: str | None = None
    dataset_hash: str | None = None
    experiment_id: str = Field(pattern=r'^[0-9a-f-]{36}$')
    status: Literal['SUPPORTED', 'REFUTED', 'INSUFFICIENT_DATA']
    observations: dict = Field(default_factory=dict)
    evidence_refs: list[str] = Field(default_factory=list, max_length=30)
    limitations: list[str] = Field(min_length=1, max_length=20)


