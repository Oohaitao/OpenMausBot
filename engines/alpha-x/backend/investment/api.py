"""Investment tools exposed only through the existing authenticated host connection."""
from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field, model_validator

from .facts import catalog, changed, snapshot, capital, pools, discover, evidence
from database.connection import read_engine
from .laboratory import laboratory
from .intelligence import Intelligence, public_reports
from .program import run_program, runner_probe
from .research import study
from .risk import assess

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


class Discovery(BaseModel):
    context: ObservationRequest
    after: int = Field(ge=0)
    as_of: int | None = Field(default=None, gt=0)
    probe: bool = False
    query: str = ""
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=12, ge=1, le=50)


class Evidence(BaseModel):
    snapshot: dict
    as_of: int = Field(gt=0)
    products: list[str] = Field(min_length=1)
    purpose: str = Field(min_length=1)
    interval: Interval | None = None
    lookback: int | None = Field(default=None, ge=1, le=2000)
    include: list[Source] | None = None


class MetricRule(BaseModel, extra="forbid"):
    metric: Literal["return_pct", "range_pct", "volume_ratio", "distance_sma_pct", "volatility_pct", "close",
                    "funding_pct", "oi_change_pct"]
    window: int = Field(ge=1, le=2000)
    operator: Literal["gt", "gte", "lt", "lte"]
    threshold: float = Field(allow_inf_nan=False)

    @model_validator(mode="after")
    def check_window(self):
        if self.metric in ("close", "funding_pct") and self.window != 1:
            raise ValueError("POINT_METRIC_REQUIRES_ONE_BAR")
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
    after: int
    threshold: MetricThreshold | PriceThreshold | None = None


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


class Program(BaseModel):
    inputs: SkillInput | None = None
    product: str | None = None
    expected: dict | None = None
    snapshot: dict
    question: str = Field(min_length=1)
    code: str = Field(min_length=1, max_length=30000)


class Target(BaseModel):
    product: str
    weight: float
    stop: float | None = None
    max_risk: float | None = Field(default=None, ge=0, le=1)
    exit: str


class Assessment(BaseModel):
    snapshot: dict
    assessment_scope: Literal['ACCOUNT', 'BINANCE_UM'] = 'ACCOUNT'
    reserve: float = Field(default=0, ge=0, le=1)
    reserve_usd: float = Field(default=0, ge=0)
    targets: list[Target] = []
    expires_at: int | None = None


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


@router.post("/balance")
def balance(x_quant_user_id: Owner, request: BalanceRequest):
    with read_engine().connect() as conn:
        for group in pools(conn, x_quant_user_id):
            if group["id"] == request.pool:
                return capital(conn, x_quant_user_id, group)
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
        return snapshot(x_quant_user_id, request)
    except ValueError as error:
        raise HTTPException(422, "Invalid investment context") from error


@router.post("/discover")
def events(x_quant_user_id: Owner, request: Discovery):
    try:
        return discover(x_quant_user_id, request)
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


@router.post("/study")
def compute(request: Study):
    try:
        return study(request.snapshot, request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get("/program-check")
def check_program(x_quant_user_id: Owner):
    return runner_probe()


@router.post("/program")
def compute_program(x_quant_user_id: Owner, request: Program):
    return run_program(request.snapshot, request.code, request.question, product=request.product,
                       inputs=request.inputs.model_dump() if request.inputs else None, expected=request.expected)


@router.post("/risk")
def feasibility(request: Assessment):
    if not request.snapshot.get("portfolio") or request.snapshot.get("origin"):
        raise HTTPException(422, "EVIDENCE_HAS_NO_ACCOUNT")
    try:
        return assess(request.snapshot, request)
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
