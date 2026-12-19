"""Investment tools exposed only through the existing authenticated host connection."""
from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from .facts import catalog, changed, snapshot, capital, pools
from database.connection import read_engine
from .laboratory import laboratory
from .research import study
from .risk import assess

router = APIRouter(prefix="/investment")
Owner = Annotated[int, Header(gt=0)]


class Context(BaseModel):
    pool: str
    products: list[str] = Field(min_length=1)
    interval: Literal[60, 180, 300, 900, 3600, 14400, 86400]
    lookback: int = Field(ge=1, le=2000)
    include: list[Literal["bars","book","derivatives","factors","strategies","signals","news"]]
    required: list[str] = []
    feeBps: float | None = Field(default=None, ge=0)
    slippageBps: float | None = Field(default=None, ge=0)


class Probe(BaseModel):
    context: Context
    after: int
    threshold: dict | None = None


class Study(BaseModel):
    snapshot: dict
    product: str
    question: str
    method: Literal["drift", "momentum", "reversal"]
    horizon: int = Field(ge=1)


class Target(BaseModel):
    product: str
    weight: float
    stop: float | None = None
    max_risk: float | None = Field(default=None, ge=0, le=1)
    exit: str


class Assessment(BaseModel):
    snapshot: dict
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
def observe(x_quant_user_id: Owner, request: Context):
    try:
        return snapshot(x_quant_user_id, request)
    except ValueError as error:
        raise HTTPException(422, "Invalid investment context") from error


@router.post("/changed")
def check(x_quant_user_id: Owner, request: Probe):
    return {"changed": changed(x_quant_user_id, request.context, request.after, request.threshold)}


@router.post("/study")
def compute(request: Study):
    return study(request.snapshot, request)


@router.post("/risk")
def feasibility(request: Assessment):
    return assess(request.snapshot, request)


@router.post("/lab")
def search(x_quant_user_id: Owner, request: Search):
    try:
        return laboratory(x_quant_user_id, request)
    except ValueError as error:
        raise HTTPException(422, "Invalid collection") from error
