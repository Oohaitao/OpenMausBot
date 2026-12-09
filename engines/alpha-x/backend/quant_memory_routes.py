"""Owned-account research memory routes for the private quant engine."""
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Header, Query, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from services.quant_memory import (
    inspect_account_memory_cleanup, publish_outcome_memory, publish_reflection_memory, publish_research_memory,
    read_quant_memory_history, recall_equity_memory, recall_research_memory, retire_legacy_index_memories, revoke_memory, MemoryUnavailable,
)


router = APIRouter()
AccountId = Annotated[int, Query(gt=0, le=2147483647)]
Owner = Annotated[int, Header(gt=0, le=2147483647)]


class RecallRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    symbol: Annotated[str, Field(min_length=1, max_length=20, pattern=r'^[A-Z0-9]+$')]
    source: Literal['binance', 'hyperliquid']
    as_of: Annotated[int, Field(gt=0)]
    training_cutoff: Annotated[int, Field(gt=0)]
    limit: Annotated[int, Field(ge=1, le=8)] = 5
    budget_tokens: Annotated[int, Field(ge=1000, le=9000)] = 7000
    question: str | None = None


class EquityRecallRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    role: Literal['analysis', 'decision', 'reflection', 'news', 'research', 'approval']
    instrument_id: Annotated[str, Field(min_length=1, max_length=512)]
    as_of: Annotated[int, Field(gt=0)]
    training_cutoff: Annotated[int, Field(gt=0)]
    limit: Annotated[int, Field(ge=1, le=8)] = 5
    budget_tokens: Annotated[int, Field(ge=1000, le=9000)] = 7000
    question: Annotated[str | None, Field(max_length=4500)] = None


class CandidateRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    market_type: Literal["CRYPTO", "US_EQUITY"] = "CRYPTO"

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    job_id: UUID


class OutcomeCandidateRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    outcome_id: UUID


class ReflectionCandidateRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    episode_id: UUID


@router.get('/memory/history')
def memory_history(account_id: AccountId, x_quant_user_id: Owner, memory_id: UUID | None = None,
                   limit: Annotated[int, Query(ge=1, le=60)] = 60,
                   offset: Annotated[int, Query(ge=0, le=2147483647)] = 0,
                   view: Literal['full', 'records'] = 'full'):
    return read_quant_memory_history(x_quant_user_id, account_id, memory_id=str(memory_id) if memory_id else None,
                                     limit=limit, offset=offset, records_only=view == 'records' and memory_id is None)


@router.post('/memory/recall')
def recall_memory(request: RecallRequest, x_quant_user_id: Owner):
    return recall_research_memory(x_quant_user_id, request.account_id, request.symbol, request.source,
                                  as_of=request.as_of, training_cutoff=request.training_cutoff, limit=request.limit, question=request.question, budget_tokens=request.budget_tokens)


@router.post('/memory/equity-recall')
def recall_equity(request: EquityRecallRequest, x_quant_user_id: Owner):
    try:
        return recall_equity_memory(x_quant_user_id, request.account_id, request.role, request.instrument_id,
                                    as_of=request.as_of, training_cutoff=request.training_cutoff,
                                    limit=request.limit, question=request.question, budget_tokens=request.budget_tokens)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.post('/memory/research-candidate')
def publish_candidate(request: CandidateRequest, x_quant_user_id: Owner):
    return publish_research_memory(x_quant_user_id, request.account_id, str(request.job_id), market_type=request.market_type)


@router.post('/memory/outcome-candidate')
def publish_outcome_candidate(request: OutcomeCandidateRequest, x_quant_user_id: Owner):
    return publish_outcome_memory(x_quant_user_id, request.account_id, str(request.outcome_id))


@router.post('/memory/reflection-candidate')
def publish_reflection_candidate(request: ReflectionCandidateRequest, x_quant_user_id: Owner):
    return publish_reflection_memory(x_quant_user_id, request.account_id, str(request.episode_id))

class RevokeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    memory_id: UUID


class RetireIndexRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    request_id: UUID | None = None


@router.get('/memory/cleanup-status')
def cleanup_status(account_id: AccountId, x_quant_user_id: Owner, check_remote: bool = False):
    return inspect_account_memory_cleanup(x_quant_user_id, account_id, check_remote=check_remote)


@router.post('/memory/revoke')
def revoke(request: RevokeRequest, x_quant_user_id: Owner):
    try:
        return revoke_memory(x_quant_user_id, request.account_id, str(request.memory_id))
    except MemoryUnavailable as error:
        raise HTTPException(503, str(error)) from error
    except ValueError as error:
        raise HTTPException(409, str(error)) from error


@router.post('/memory/retire-index')
def retire_index(request: RetireIndexRequest, x_quant_user_id: Owner):
    try:
        return retire_legacy_index_memories(
            x_quant_user_id, request.account_id,
            request_id=str(request.request_id) if request.request_id else None,
        )
    except MemoryUnavailable as error:
        raise HTTPException(503, str(error)) from error
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
