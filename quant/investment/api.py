"""Investment tools exposed only through the existing authenticated host connection."""
from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field, model_validator

from .facts import catalog, changed, changed_batch, snapshot, capital, pools, select_account, discover, evidence, signal_events
from database.connection import read_engine
from .laboratory import laboratory
from .intelligence import Intelligence, public_reports
from .program import run_program, runner_probe, query_fields
from .research import study
from .risk import INTENT_PROTOCOL, POSITION_DECIMAL, assess, intent_error
from .memory import PoolMemory, pool_memory
from .authorization import Control, grant_status, controls, current_risk, notice_page, acknowledge_page
from .execution import execute, reconcile
from .conditional import Trace, project
from .scenario import TradeStudy, compare
from .replay_risk import account_policy

router = APIRouter(prefix="/investment")
Owner = Annotated[int, Header(gt=0)]


Interval = Literal[60, 180, 300, 900, 3600, 14400, 86400]
Source = Literal["bars","book","derivatives","factors","strategies","signals","news"]


class Context(BaseModel):
    pool: str
    products: list[str] = Field(min_length=1)
    interval: Interval
    lookback: int = Field(ge=1, le=2000)
    include: list[Source]
    # Missing means no owner restriction. [] means a nonempty list had no matching product.
    target_products: list[str] | None = None
    required: list[str] = []
    feeBps: float | None = Field(default=None, ge=0)
    slippageBps: float | None = Field(default=None, ge=0)


class ObservationRequest(Context):
    # Only a new observation may discover products. Quotes and price alerts stay explicit.
    products: list[str] = []
    follow: list[str] = []
    factor_windows: dict[str, list[str]] = Field(default_factory=dict, exclude=True)


class Discovery(BaseModel):
    context: ObservationRequest
    after: int = Field(ge=0)
    as_of: int | None = Field(default=None, gt=0)
    probe: bool = False
    query: str = ""
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=12, ge=1, le=50)


class SignalWatchlist(BaseModel):
    symbols: list[str]
    revision: int = Field(ge=0)


class SignalPoll(BaseModel):
    pool: str
    products: list[str]
    trade_list: list[str]
    cursor: int = Field(ge=0)
    since: int = Field(ge=0)
    signals: bool = True
    macro_after: int | None = Field(default=None, ge=0)
    held_products: list[str] = Field(default_factory=list)


@router.post("/signal-universe")
def signal_universe(x_quant_user_id: Owner, request: SignalWatchlist):
    from services.signal_runtime import sync_trade_list
    return sync_trade_list(request.symbols, request.revision)


@router.post("/signal-events")
def signal_poll(x_quant_user_id: Owner, request: SignalPoll):
    return signal_events(x_quant_user_id, request)


class Evidence(BaseModel):
    snapshot: dict
    as_of: int = Field(gt=0)
    products: list[str] = Field(min_length=1)
    purpose: str = Field(min_length=1)
    frozen_only: bool = False
    factorHistory: str | None = None
    interval: Interval | None = None
    lookback: int | None = Field(default=None, ge=1, le=2000)
    include: list[Source] | None = None


class MetricRule(BaseModel, extra="forbid"):
    metric: Literal["return_pct", "range_pct", "volume_ratio", "taker_buy_ratio", "distance_sma_pct", "volatility_pct", "close",
                    "funding_pct", "oi_change_pct"]
    window: int = Field(ge=1, le=2000)
    operator: Literal["gt", "gte", "lt", "lte"]
    threshold: float = Field(allow_inf_nan=False)

    @model_validator(mode="after")
    def check_window(self):
        if self.metric in ("close", "funding_pct") and self.window != 1:
            raise ValueError("POINT_METRIC_REQUIRES_ONE_BAR")
        if self.metric == "taker_buy_ratio" and not 0 <= self.threshold <= 1:
            raise ValueError("TAKER_RATIO_REQUIRES_FRACTION")
        if self.metric == "volatility_pct" and self.window < 2:
            raise ValueError("VOLATILITY_REQUIRES_TWO_RETURNS")
        return self


class MetricThreshold(BaseModel, extra="forbid"):
    product: str
    rule: MetricRule
    additional: list[MetricRule] = Field(default_factory=list, alias="and")


class PriceThreshold(BaseModel, extra="forbid"):
    product: str
    direction: Literal["above", "below"]
    price: float = Field(gt=0, allow_inf_nan=False)

    @property
    def rule(self):
        return MetricRule(metric="close", window=1, operator="gte" if self.direction == "above" else "lte",
                          threshold=self.price)


class Probe(BaseModel):
    context: ObservationRequest
    after: int = Field(ge=0)
    revision: str | None = None
    threshold: MetricThreshold | PriceThreshold | None = None


class BatchProbes(BaseModel):
    probes: list[Probe]


class Experiment(MetricRule):
    direction: Literal["long", "short"]
    additional: list[MetricRule] = Field(default_factory=list, alias="and")


class Study(BaseModel):
    snapshot: dict
    product: str
    question: str
    method: Literal["drift", "momentum", "reversal", "experiment"]
    experiment: Experiment | None = None
    horizon: int = Field(ge=1)

    @model_validator(mode="after")
    def check_method(self):
        if (self.method == "experiment") != (self.experiment is not None):
            raise ValueError("EXPERIMENT_METHOD_MISMATCH")
        return self


class SkillInput(BaseModel):
    inputMode: Literal["single", "basket"]
    requiredFields: list[str] = Field(min_length=1)
    minimumBars: int = Field(default=0, ge=0, le=2000)
    intervalMode: Literal["fixed", "independent"] = "fixed"


class FieldQuery(BaseModel):
    snapshot: dict
    product: str
    group: Literal["bars", "derivatives", "book", "factors", "signals", "news"]
    fields: list[str] = Field(min_length=1)
    name: str | None = None
    availableAfter: int | None = Field(default=None, ge=0)
    start: int | None = None
    end: int | None = None
    venue: str | None = None
    provider: str | None = None
    order: Literal["desc", "asc"] = "asc"
    aggregate: Literal["rows", "first", "last", "sum", "mean", "min", "max", "change_pct", "percentile_rank"] = "rows"
    limit: int = Field(default=20, ge=1, le=200)
    offset: int = Field(default=0, ge=0)


class Program(BaseModel):
    inputs: SkillInput | None = None
    product: str | None = None
    expected: dict | None = None
    snapshot: dict
    question: str = Field(min_length=1)
    code: str = Field(min_length=1, max_length=30000)


PositionDecimal = Annotated[str, Field(strict=True, pattern=POSITION_DECIMAL)]
LegacyWeight = Annotated[float, Field(allow_inf_nan=False, strict=True)]


class Target(BaseModel, extra="forbid"):
    product: str
    intent: Literal["open", "increase", "reduce", "close", "protect", "reverse"] | None = None
    stages: list[Literal["close", "open"]] | None = None
    weight: PositionDecimal | LegacyWeight | None = None
    quantity: PositionDecimal | None = None
    stop: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    take_profit: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    max_risk: float | None = Field(default=None, ge=0, le=1)
    exit: str

    @model_validator(mode="after")
    def one_size(self):
        if self.intent is None:
            # Historical numeric weights and quantities remain readable, with no submission rights.
            if (self.weight is None) == (self.quantity is None):
                raise ValueError("EXACTLY_ONE_OF_WEIGHT_OR_QUANTITY")
            if self.stages is not None or isinstance(self.weight, str):
                raise ValueError("INTENT_REQUIRED")
            return self
        issue = intent_error(self)
        if issue:
            raise ValueError(issue)
        if self.intent == "close":
            self.quantity = "0"
        return self


class Assessment(BaseModel):
    snapshot: dict
    intent_protocol: str | None = None
    current_exposure: bool = False
    assessment_scope: Literal['ACCOUNT', 'BINANCE_UM'] = 'ACCOUNT'
    reserve: float = Field(default=0, ge=0, le=1)
    reserve_usd: float = Field(default=0, ge=0)
    targets: list[Target] = []
    expires_at: int | None = None

    @model_validator(mode="after")
    def require_current_intent(self):
        if self.intent_protocol == INTENT_PROTOCOL and any(t.intent is None for t in self.targets):
            raise ValueError("INTENT_REQUIRED")
        return self


class Dispatch(Assessment, extra="forbid"):
    mode: Literal["formal"]
    mandate: str = Field(min_length=1)
    work: str = Field(min_length=1)
    started: int = Field(gt=0)
    revision: int = Field(gt=0)


class NoticePage(BaseModel, extra="forbid"):
    after: int = Field(default=0, ge=0, strict=True)
    through: int | None = Field(default=None, ge=0, strict=True)


class NoticeRef(BaseModel, extra="forbid"):
    id: int = Field(gt=0, strict=True)
    pool: str = Field(min_length=1)
    mandate: str = Field(min_length=1)
    work: str = Field(min_length=1)


class NoticeAck(BaseModel, extra="forbid"):
    items: list[NoticeRef] = Field(min_length=1, max_length=50)


class LegacySweep(BaseModel, extra="forbid"):
    acknowledge: list[int] = Field(max_length=0)


@router.post("/memory")
def memory(x_quant_user_id: Owner, request: PoolMemory):
    return pool_memory(x_quant_user_id, request)


@router.post("/live")
def control(x_quant_user_id: Owner, request: Control):
    try:
        return controls(x_quant_user_id, request)
    except (TypeError, ValueError, KeyError):
        return dict(error="交易账户未绑定可用连接，或所选账户与当前授权不匹配")


@router.post("/conditional-review")
def conditional_review(x_quant_user_id: Owner, request: Trace):
    """Project supplied state transitions only. Never assess a position or authorize a trade."""
    return project(request)


@router.post("/scenario-review")
def scenario_review(x_quant_user_id: Owner, request: TradeStudy):
    """Use the owner's bound pool. Never accept risk limits or fetch a live balance."""
    try:
        policy = account_policy(x_quant_user_id, request.scope.account)
        return compare(request, policy=policy)
    except ValueError as error:
        raise HTTPException(422, "SCENARIO_OR_ACCOUNT_RISK_INVALID") from error


@router.post("/execute")
def execution(x_quant_user_id: Owner, request: Dispatch):
    return execute(x_quant_user_id, request)


@router.post("/live-notices")
def live_notices(x_quant_user_id: Owner, request: NoticePage):
    return notice_page(x_quant_user_id, request.after, request.through)


@router.post("/live-notice-ack")
def acknowledge_notices(x_quant_user_id: Owner, request: NoticeAck):
    return acknowledge_page(x_quant_user_id, request.items)


@router.post("/live-reconcile")
def live_reconcile(x_quant_user_id: Owner):
    return reconcile(x_quant_user_id)


@router.post("/live-events", deprecated=True)
def legacy_sweep(x_quant_user_id: Owner, request: LegacySweep):
    # During a rolling upgrade keep the old host's protection sweep, but never
    # hand an old sender an unscoped backlog or accept an id-only ACK.
    reconcile(x_quant_user_id)
    return []


class Search(BaseModel):
    kind: str
    page: int = Field(default=1, ge=1)
    size: int = Field(default=20, ge=1, le=100)
    job: str = ""
    row: str = ""
    symbol: str = ""
    market: str = ""
    exchange: str = ""
    period: str = ""
    status: str = ""
    q: str = ""
    start: int | None = None
    end: int | None = None


@router.get("/catalog")
def available(x_quant_user_id: Owner):
    return catalog(x_quant_user_id)


class BalanceRequest(BaseModel):
    pool: str


class ReplayRiskRequest(BaseModel, extra="forbid"):
    pool: str = Field(min_length=1, max_length=192)


@router.post("/replay-risk")
def replay_risk(x_quant_user_id: Owner, request: ReplayRiskRequest):
    """Scope is the host's mandate pool. No balance, credentials or execution authority."""
    try:
        policy = account_policy(x_quant_user_id, request.pool)
        return dict(limits=policy.limits.model_dump(), version=policy.version)
    except ValueError as error:
        raise HTTPException(422, "REPLAY_ACCOUNT_RISK_UNAVAILABLE") from error


@router.post("/balance")
def balance(x_quant_user_id: Owner, request: BalanceRequest):
    with read_engine().connect() as conn:
        for group in pools(conn, x_quant_user_id):
            if group["id"] == request.pool:
                grant = grant_status(conn, x_quant_user_id, group)
                if grant.get("risk_error"):
                    raise HTTPException(422, "BINDING_CHANGED")
                try:
                    return capital(conn, x_quant_user_id, select_account(group, grant.get("account_id")))
                except ValueError as error:
                    raise HTTPException(422, "ACCOUNT_RISK_UNAVAILABLE") from error
    raise HTTPException(404, "Unknown pool")


@router.post("/market")
def preview(x_quant_user_id: Owner, request: Context):
    # Browsing prices never queries the exchange account or starts a decision.
    try:
        return snapshot(x_quant_user_id, request, market_only=True)
    except ValueError as error:
        raise HTTPException(422, "Invalid market") from error


@router.post("/snapshot")
def observe(x_quant_user_id: Owner, request: ObservationRequest):
    try:
        return snapshot(x_quant_user_id, request, grant_reader=grant_status)
    except ValueError as error:
        raise HTTPException(422, "Invalid investment context") from error


@router.post("/discover")
def events(x_quant_user_id: Owner, request: Discovery):
    try:
        return discover(x_quant_user_id, request, grant_reader=grant_status)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post("/evidence")
def supplement(x_quant_user_id: Owner, request: Evidence):
    try:
        return evidence(x_quant_user_id, request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post("/changed")
def check(x_quant_user_id: Owner, request: Probe):
    return changed(x_quant_user_id, request.context, request.after, request.threshold)


@router.post("/changed-batch")
def check_batch(x_quant_user_id: Owner, request: BatchProbes):
    return changed_batch(x_quant_user_id, request.probes)


@router.post("/study")
def compute(request: Study):
    try:
        return study(request.snapshot, request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post("/fields")
def fields(x_quant_user_id: Owner, request: FieldQuery):
    try:
        return query_fields(request.snapshot, request)
    except ValueError as error:
        return dict(status="UNAVAILABLE", reason=str(error))


@router.get("/program-check")
def check_program(x_quant_user_id: Owner):
    return runner_probe()


@router.post("/program")
def compute_program(x_quant_user_id: Owner, request: Program):
    return run_program(request.snapshot, request.code, request.question, product=request.product,
                       inputs=request.inputs.model_dump() if request.inputs else None, expected=request.expected)


@router.post("/risk")
def feasibility(x_quant_user_id: Owner, request: Assessment):
    if any(target.max_risk is not None for target in request.targets):
        raise HTTPException(422, "ACCOUNT_RISK_OVERRIDE_FORBIDDEN")
    if not request.snapshot.get("portfolio") or request.snapshot.get("origin"):
        raise HTTPException(422, "EVIDENCE_HAS_NO_ACCOUNT")
    try:
        snapshot_now, grant = current_risk(x_quant_user_id, request.snapshot, check_cross_market=bool(
            request.current_exposure and request.targets and request.assessment_scope == "ACCOUNT"))
        result = assess(snapshot_now, request)
        result["accountGrant"] = {k: grant[k] for k in ("enabled", "revision", "updated", "supported", "account_id") if k in grant}
        if grant["enabled"] and grant["supported"]:
            result["authorization"] = dict(revision=grant["revision"], updated=grant["updated"])
        return result
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post("/lab")
def search(x_quant_user_id: Owner, request: Search):
    try:
        return laboratory(x_quant_user_id, request)
    except ValueError as error:
        raise HTTPException(422, "Invalid collection") from error


@router.post("/intelligence")
def intelligence(x_quant_user_id: Owner, request: Intelligence):
    return public_reports(request)
