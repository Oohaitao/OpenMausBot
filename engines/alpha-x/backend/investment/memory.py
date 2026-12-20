"""Use the existing account-scoped quantitative GBrain entity and native private facts."""
from typing import Literal
from pydantic import BaseModel, Field

from database.connection import read_engine
from services.gbrain_client import SOURCE, call_memory_tool
from services.memory_epoch import MEMORY_SINCE
from services.quant_memory import account_memory_identities, _remember_fact
from .facts import _group


class PoolMemory(BaseModel, extra="forbid"):
    pool: str
    action: Literal["recall", "remember"]
    query: str = ""
    budget: int = Field(default=2400, gt=0)
    ids: list[str] = []
    request: str | None = None
    source: str | None = None
    text: str | None = None
    at: int | None = None
    epoch: int


def pool_memory(owner, request):
    with read_engine().connect() as conn:
        group = _group(conn, owner, request.pool)
    account = min(a["id"] for a in group["accounts"])
    entity = account_memory_identities(owner, account)["adaptive_entity"]
    if request.epoch != MEMORY_SINCE:
        raise ValueError("MEMORY_EPOCH_CHANGED")
    if request.action == "remember":
        if not request.request or not request.source or not request.text or (request.at or 0) < MEMORY_SINCE*1000:
            raise ValueError("MEMORY_EVIDENCE_REQUIRED")
        payload = dict(memory_epoch=MEMORY_SINCE, pool=request.pool, layer="MEDIUM_TERM", at=request.at,
                       text=request.text, source=request.source)
        receipt = _remember_fact(entity, "investment:"+request.request, payload, request.source)
        return dict(id=receipt["memory_id"], status=receipt["status"], entity=entity)
    data = call_memory_tool("recall", dict(entity=entity, query=request.query, limit=100,
                            budget_tokens=request.budget, budget_policy="facts_first", include_meta=True))
    known = set(request.ids)
    # Return only scoped IDs. The host supplies the complete, locally receipted original to the model.
    ids = [str(f["id"]) for f in data.get("facts", []) if (f.get("source_id") or f.get("sourceId")) == SOURCE
           and f.get("entity_slug") == entity and f.get("visibility") == "private" and not f.get("expired_at")
           and not f.get("superseded_by") and str(f.get("id")) in known]
    return dict(ids=ids, degraded=bool(data.get("facts_degraded") or data.get("search_degraded")))
