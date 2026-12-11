"""Structured turns for the bound research professional task."""
from typing import Literal

from pydantic import Field

from services.strategy_schema import StrategyDSL, Strict


class DirectionFactorRole(Strict):
    factor: str = Field(min_length=1,max_length=80)
    role: Literal['regime','direction','timing','risk_filter']


class ResearchDirection(Strict):
    direction_id: str = Field(min_length=1, max_length=80)
    mechanism: str = Field(min_length=1, max_length=500)
    direction: Literal['long', 'short', 'observe']
    regime: str = Field(min_length=1, max_length=200)
    factor_roles: list[DirectionFactorRole] = Field(default_factory=list,max_length=12)
    unavailable_reason: str | None = Field(default=None, max_length=500)


class CapabilityStep(Strict):
    step_id: str = Field(min_length=1, max_length=60)
    kind: Literal['data_prepare', 'feature_screen', 'python_experiment', 'platform_replay', 'quality_review', 'custom_method']
    name: str = Field(min_length=1, max_length=120)
    depends_on: list[str] = Field(default_factory=list, max_length=8)
    capability_ref: str | None = Field(default=None, max_length=120)
    inputs: list[str] = Field(default_factory=list, max_length=12)
    outputs: list[str] = Field(default_factory=list, max_length=12)


class CapabilitySpec(Strict):
    name: str = Field(min_length=1, max_length=120)
    purpose: str = Field(min_length=1, max_length=500)
    applicability: list[str] = Field(default_factory=list, max_length=12)
    parameterized_inputs: list[str] = Field(default_factory=list, max_length=16)
    steps: list[CapabilityStep] = Field(min_length=1, max_length=10)
    output_contract: str = Field(min_length=1, max_length=500)
    verification_method: str = Field(min_length=1, max_length=500)
    limitations: list[str] = Field(default_factory=list, max_length=12)


class ResearchPlan(Strict):
    schema_version: Literal['research_plan_v2'] = 'research_plan_v2'
    directions: list[ResearchDirection] = Field(default_factory=list, max_length=10)
    thesis: str = Field(min_length=1,max_length=1000)
    novelty_vs_prior: str = Field(min_length=1,max_length=1000)
    training_evidence_required: list[str] = Field(min_length=1,max_length=10)
    experiment_intent: str = Field(min_length=1,max_length=100)
    next_step: Literal['PYTHON_EXPERIMENT','TRAIN_GATE','DSL_FROZEN','RESEARCH_FINISHED']
    stop_if: str = Field(min_length=1,max_length=500)
    capability_spec: CapabilitySpec | None = None


class ExperimentProposal(Strict):
    plan: ResearchPlan
    code: str | None = Field(default=None, min_length=1, max_length=30000)
    reuse_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$')
    repair_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$')


class ExperimentSelection(Strict):
    """Choose an existing revision or explain a genuine method gap, without rewriting code."""
    plan: ResearchPlan
    reuse_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$')
    new_script_reason: str | None = Field(default=None, min_length=1, max_length=1000)


class ExperimentSelectionV4(ExperimentSelection):
    repair_experiment_id: str | None = Field(default=None, pattern=r'^[0-9a-f-]{36}$')
    cli_difficulty: Literal['normal', 'medium', 'complex'] = 'complex'


class ExperimentCode(Strict):
    code: str = Field(min_length=1, max_length=30000)


class Combination(Strict):
    combination_id: str = Field(min_length=1, max_length=80)
    direction_id: str = Field(min_length=1, max_length=80)
    definition: StrategyDSL
    kind: Literal['BASELINE', 'COMBINATION']
    baseline_id: str | None = Field(default=None, max_length=80)


class ResearchDecision(Strict):
    action: Literal['COMPARE', 'FREEZE', 'FINISH']
    combinations: list[Combination] = Field(default_factory=list, max_length=128)
    combination_ids: list[str] = Field(default_factory=list, max_length=8)
    rationale: str = Field(min_length=1, max_length=1000)


class CryptoResearchStrategy(StrategyDSL):
    market_type: Literal['CRYPTO'] = 'CRYPTO'
    account_id: None = None
    instrument_id: None = None


class CryptoResearchCombination(Combination):
    definition: CryptoResearchStrategy


class CryptoResearchDecision(ResearchDecision):
    combinations: list[CryptoResearchCombination] = Field(default_factory=list, max_length=128)
