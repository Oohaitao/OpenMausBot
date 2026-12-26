"""Use the existing account-scoped quantitative GBrain entity and native private facts."""
import json
from datetime import datetime, timezone
from hashlib import sha256
from uuid import NAMESPACE_URL, uuid5
from typing import Literal
from pydantic import BaseModel, Field

from database.connection import read_engine
from services.gbrain_client import SOURCE, call_memory_tool
from services.memory_epoch import MEMORY_SINCE
from services.quant_memory import account_memory_identities, _remember_fact
from .facts import _group


class PoolMemory(BaseModel, extra="forbid"):
    pool: str
    action: Literal["recall", "remember", "confirm"]
    accounts: list[int] | None = None
    cutoff: int | None = None
    expected_entity: str | None = None
    withdrawal_entity: str | None = None
    parent_ids: list[str] = []
    retry: bool = False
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


def _request_id(key):
    return str(uuid5(NAMESPACE_URL, "investment:" + key))


def _write_check(entity, request):
    key = _request_id(request.request)
    record = call_memory_tool("get_write_request", dict(entity=entity, visibility="private", request_id=key))
    if record.get("found") is False or record.get("write_status") == "not_found":
        return None
    result = record.get("outcome") or record
    if (record.get("state") != "committed" or record.get("operation") != "remember"
            or (record.get("client_request_id") or record.get("request_id")) != key
            or record.get("source_id") != SOURCE or result.get("entity_slug") != entity):
        raise ValueError("ACCOUNT_RECEIPT_UNVERIFIED")
    ref = str(result.get("id") or result.get("fact_id"))
    if not ref.isdecimal() or (request.ids and request.ids != [ref]):
        raise ValueError("ACCOUNT_RECEIPT_MISMATCH")
    return dict(id=ref, entity=entity, requestId=key, status="confirmed")


def pool_memory(owner, request):
    with read_engine().connect() as conn:
        group = _group(conn, owner, request.pool)
    account = min(a["id"] for a in group["accounts"])
    entity = account_memory_identities(owner, account)["adaptive_entity"]
    if request.epoch != MEMORY_SINCE:
        raise ValueError("MEMORY_EPOCH_CHANGED")
    accounts = sorted(a["id"] for a in group["accounts"])
    if (request.accounts is not None and sorted(request.accounts) != accounts
            or request.expected_entity is not None and request.expected_entity != entity):
        raise ValueError("MEMORY_BINDING_CHANGED")
    if request.action in ("remember", "confirm"):
        if not request.accounts:
            raise ValueError("MEMORY_BINDING_REQUIRED")
        if not request.request or not request.source or not request.text or len(request.text.strip()) < 12:
            raise ValueError("MEMORY_EVIDENCE_REQUIRED")
        if request.retry or request.action == "confirm":
            checked = _write_check(entity, request)
            if checked:
                # After an acknowledged binding and a lost withdrawal response the body may
                # already be invisible. Still check the current account set and original receipt.
                if request.action == "confirm" and request.withdrawal_entity == entity and request.ids == [checked["id"]]:
                    return checked
                # Exact expansion also finds a cold fact, without reactivating it.
                data = call_memory_tool("expand_memories", dict(entity=entity, visibility="private",
                                        ids=["fact:" + checked["id"]], level="L2"))
                item = next((x for x in data.get("items", []) if x.get("id") == "fact:" + checked["id"]), {})
                proof = _private_proof({"fact": item.get("full_content")})
                if (item.get("anchor", {}).get("entity_slug") != entity or proof.get("source") != request.source
                        or proof.get("text") != request.text or proof.get("pool") != request.pool
                        or proof.get("memory_epoch") != MEMORY_SINCE or proof.get("layer") != request.layer):
                    raise ValueError("ACCOUNT_PROOF_MISMATCH")
                return checked
            if request.action == "confirm":
                raise ValueError("ACCOUNT_RECEIPT_MISSING")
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

        metadata = dict(memory_category="experience", trigger_cue=proof.get("boundary") or request.source,
                        evidence_refs=proof.get("sources") or [request.source], parent_fact_ids=request.parent_ids,
                        is_counterexample=str(proof.get("method", "")).startswith("refuted:"))
        receipt = _remember_fact(entity, "investment:"+request.request, payload, request.source,
                                 reconcile=False, evidence=metadata)
        return dict(**receipt, id=receipt["memory_id"], entity=entity, requestId=_request_id(request.request))

    when = {}
    if request.cutoff is not None:
        at = datetime.fromtimestamp(request.cutoff / 1000, timezone.utc).isoformat()
        when = dict(as_of=at, known_as_of=at, reference_time=at, timezone="Asia/Singapore")
    data = call_memory_tool("recall", dict(entity=entity, query=request.query, limit=100, **when,
                            budget_tokens=request.budget, budget_policy="facts_first", include_meta=True))
    known = set(request.ids)
    layers, proofs = {}, {}
    for fact in data.get("facts", []):
        ref = str(fact.get("fact_id") or fact.get("id"))
        if (ref not in known or (fact.get("source_id") or fact.get("sourceId")) != SOURCE
                or fact.get("entity_slug") != entity or fact.get("visibility") != "private"
                or fact.get("expired_at") or fact.get("superseded_by") or fact.get("is_invalidated")):
            continue
        proof = _private_proof(fact)
        if (proof.get("pool") == request.pool and proof.get("memory_epoch") == MEMORY_SINCE
                and proof.get("source") and isinstance(proof.get("text"), str)
                and proof.get("layer") in ("MEDIUM_TERM", "LONG_TERM", "DISTANT_TERM")):
            layers[ref] = proof["layer"]
            proofs[ref] = dict(source=proof["source"], digest=sha256(proof["text"].encode()).hexdigest())
    return dict(ids=list(layers), layers=layers, proofs=proofs, entity=entity, accounts=accounts,
                budget_used=data.get("budget_used"), dropped_count=data.get("dropped_count"),
                degraded=bool(data.get("facts_degraded") or data.get("search_degraded") or data.get("degraded")))
