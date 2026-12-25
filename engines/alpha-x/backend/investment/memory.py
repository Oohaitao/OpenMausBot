"""Use the existing account-scoped quantitative GBrain entity and native private facts."""
import json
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
    budget: int = Field(default=7000, gt=0, le=9000)
    layer: Literal["MEDIUM_TERM", "LONG_TERM", "DISTANT_TERM"] = "MEDIUM_TERM"
    evidence: dict | None = None
    ids: list[str] = []
    request: str | None = None
    source: str | None = None
    text: str | None = None
    at: int | None = None
    epoch: int


def _private_proof(fact):
    # Native GBrain may wrap inferred JSON in a quoted, fenced excerpt.
    raw = fact.get("fact", "")
    if isinstance(raw, str) and raw.startswith("[quoted conversation excerpt from fact "):
        lines = raw.splitlines()
        if len(lines) < 4 or lines[1] != lines[-1] + "text":
            return {}
        raw = "\n".join(lines[2:-1])
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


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
        proof = request.evidence or {}
        if request.layer != "MEDIUM_TERM":
            if (proof.get("domain") != "account" or proof.get("layer") != request.layer
                    or not all(proof.get(k) for k in ("work", "method", "market", "product", "interval", "boundary",
                                                      "window", "costs", "sources"))):
                raise ValueError("ACCOUNT_VALIDATION_REQUIRED")
            if request.layer == "DISTANT_TERM" and len(set(proof.get("parents", []))) < 2:
                raise ValueError("INDEPENDENT_PARENTS_REQUIRED")
        payload = dict(memory_epoch=MEMORY_SINCE, pool=request.pool, layer=request.layer, at=request.at,
                       text=request.text, source=request.source, evidence=proof)
        receipt = _remember_fact(entity, "investment:"+request.request, payload, request.source, reconcile=False)
        return dict(id=receipt["memory_id"], status=receipt["status"], entity=entity)
    data = call_memory_tool("recall", dict(entity=entity, query=request.query, limit=100,
                            budget_tokens=request.budget, budget_policy="facts_first", include_meta=True))
    known = set(request.ids)
    # The host supplies locally frozen text only after remote scope and layer agree.
    layers = {}
    for fact in data.get("facts", []):
        ref = str(fact.get("id"))
        if (ref not in known or (fact.get("source_id") or fact.get("sourceId")) != SOURCE
                or fact.get("entity_slug") != entity or fact.get("visibility") != "private"
                or fact.get("expired_at") or fact.get("superseded_by")):
            continue
        proof = _private_proof(fact)
        if (proof.get("pool") == request.pool and proof.get("memory_epoch") == MEMORY_SINCE
                and proof.get("layer") in ("MEDIUM_TERM", "LONG_TERM", "DISTANT_TERM")):
            layers[ref] = proof["layer"]
    return dict(ids=list(layers), layers=layers, budget_used=data.get("budget_used"), dropped_count=data.get("dropped_count"),
                degraded=bool(data.get("facts_degraded") or data.get("search_degraded")))
