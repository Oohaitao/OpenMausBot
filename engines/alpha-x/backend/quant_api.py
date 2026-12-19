"""Private HTTP entry point for the native OpenMausBot quant module."""
import os
import asyncio
import json
from starlette.concurrency import run_in_threadpool
from fastapi import Request
from fastapi.responses import StreamingResponse
from fastapi.encoders import jsonable_encoder
from services.evidence_hash import digest
from secrets import compare_digest
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from investment.api import router as investment_router
from pydantic import BaseModel, ConfigDict, Field

from quant_memory_routes import router as quant_memory_router
from services.account_scope import list_accounts, require_owned_account
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.source import SOURCES, MarketType, equity_baseline, get_primary_source, instrument_catalog, market_session, require_market_instrument
from services.collection_jobs import (
    EXPECTED_COLLECTOR_ERRORS,
    enqueue_backfill,
    enqueue_recent_collection,
    enqueue_retention_cleanup,
    refresh_market_symbols,
    save_collection_config,
)
from services.collection_status import collection_status
from services.custom_factor_definitions import delete_definition, save_definition
from services.factor_effectiveness import recompute_effectiveness
from services.factor_reads import factor_catalog, factor_effectiveness, factor_observations,effectiveness_windows,computation_status,factor_overview
from services.factor_materialization import materialize_history
from services.factor_snapshot import freeze_snapshot
from services.factor_snapshot_reads import list_factor_snapshots
from services.factor_expression_engine import factor_expression_engine
from services.factor_expression_preview import preview
from services.live_market import live_market
from services.market_ticker import market_ticker
from services.market_chart import chart_workspace,market_intelligence
from services.market_context import market_context
from services.market_evidence import list_account_timeline, list_market_snapshots, read_account_timeline, read_market_evidence,timeline_snapshot,run_evidence,locate_snapshot
from services.market_regime import market_regime
from services.native_initialization import cancel as cancel_initialization, initialize
from services.native_research_schedule import ResearchScheduleWrite, read_schedule, save_schedule
from services.quant_diagnostics import diagnostics,current_system_logs,install_system_logging,diagnostic_detail
from services.research_capabilities import (
    apply_capability_governance,
    list_capabilities,
)
from services.python_laboratory import (
    listing as list_python_experiments, experiment_detail, hide_experiment_history, read_experiment_artifact, list_experiment_artifacts,
)
from services.news_factor_evidence import news_factor_history
from services.news_signal_routes import router as news_signal_router
from services.trading_routes import router as trading_router
from services.trading_portfolio import portfolio, portfolio_overview, account_positions, portfolio_notifications
from database.connection import read_engine, source_compatibility
from services.research_window import ResearchSubmission, resolve as resolve_research_window
from services.research_configuration import read_configuration, save_configuration
from services.research_configuration_contract import ResearchConfigurationWrite
from services.equity_factors import (
    equity_factor_catalog, freeze_equity_factor_roster, list_equity_factor_rosters, read_equity_factor_evidence, read_equity_factor_roster,
)
from services.research_topics import equity_topic_catalog, topic_catalog
from services.validation_exposure import read_equity_holdout, reserve_equity_holdout
from services.research_request import EquityResearchRequest
from services.research_jobs import (
    cancel_job, equity_job, resume_job, revalidation_status, submit_equity_holdout_run, submit_equity_job, submit_equity_autonomous, submit_job, submit_replay, submit_revalidation,
)
from services.research_campaign import CampaignFinalize, CampaignStart, finalize_campaign, list_campaigns, start_campaign
from services.research_classic_backtest import ClassicRequest, classic_bindings, classic_detail, classic_history, submit_classic
from services.service_health import store_health,quant_runtime_configuration,runtime_service_details
from services.service_settings import read_service_settings, save_service_settings, probe_service_settings
from services.strategy_evidence import strategy_evidence, research_rankings
from services.strategy_match_preview import match_preview, publish_match
from services.entry_candidate_service import preview as entry_pool_preview
from services.strategy_review import equity_readiness, readiness as review_readiness, submit_review
from services.review_research import request_revision
from services.review_discussion import discussion_thread
from services.strategy_initializations import initialization_detail, list_initializations
from services.strategy_research_history import list_research_jobs, research_job_detail, research_job_status
from services.strategy_versions import list_templates, list_versions, save_draft


MarketSource = Literal['hyperliquid', 'binance']
Period = Literal['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d']
ForwardPeriod = Literal['1h', '4h', '12h', '24h', '1d', '3d', '7d']
FactorName = Annotated[str, Query(min_length=1, max_length=100)]
Symbol = Annotated[str, Query(min_length=1, max_length=48, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')]
AccountId = Annotated[int, Query(gt=0, le=2147483647)]
QuantUserId = Annotated[int, Header(gt=0, le=2147483647)]


class MaterializeFactorHistory(BaseModel):
    source: MarketSource
    symbol: str = Field(min_length=1, max_length=48, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')
    period: Period
    names: list[str] = Field(min_length=1, max_length=20)
    start: int = Field(gt=0)
    end: int = Field(gt=0)


class FactorExpressionPreview(BaseModel):
    source: MarketSource
    symbol: str = Field(min_length=1, max_length=48, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')
    period: Period
    expression: str = Field(min_length=1, max_length=500)


class CustomFactorDefinition(BaseModel):
    id: int | None = Field(default=None, gt=0)
    name: str = Field(min_length=1, max_length=100, pattern=r'^[A-Za-z][A-Za-z0-9_]*$')
    expression: str = Field(min_length=1, max_length=500)
    description: str = Field(default='', max_length=5000)
    is_active: bool | None = None


class DeleteCustomFactorDefinition(BaseModel):
    id: int = Field(gt=0, le=2147483647)


AdaptivePeriod = Literal['1m', '3m', '5m', '15m', '1h', '4h', '1d']


class SnapshotFactorRequirement(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    period: AdaptivePeriod


class FreezeFactorSnapshot(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    source: MarketSource
    symbol: str = Field(min_length=1, max_length=30, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')
    period: Literal['3m', '5m', '15m', '1h', '4h', '1d']
    bar_end: int = Field(gt=0, le=2147483647)
    requirements: list[SnapshotFactorRequirement] = Field(min_length=1, max_length=64)
    request_id: UUID


class RecomputeFactorEffectiveness(BaseModel):
    source: MarketSource
    symbol: str = Field(min_length=1, max_length=20, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')
    period: AdaptivePeriod
    name: str = Field(min_length=1, max_length=80)


class BackfillRequest(BaseModel):
    source: MarketSource
    days: Literal[1, 3, 7, 30]


class CollectionSource(BaseModel):
    source: MarketSource


class CollectionControl(BaseModel):
    market_type: Literal['CRYPTO', 'US_EQUITY']
    enabled: bool


class CollectionRetention(CollectionSource):
    retention_days: Literal[7, 30, 90, 180, 365, 730]


class CollectionConfig(CollectionRetention):
    symbols: list[Annotated[str, Field(min_length=1, max_length=48, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')]] = Field(max_length=10)
    make_primary: bool


class StrategyDraft(BaseModel):
    definition: dict
    request_id: UUID
    template_id: UUID | None = None


class ResearchOrigin(BaseModel):
    bot_id: str = Field(min_length=1, max_length=128)
    thread_id: str = Field(min_length=1, max_length=128)


class StrategyResearch(BaseModel):
    request: ResearchSubmission
    request_id: UUID
    origin: ResearchOrigin | None = None


class EquityResearchSubmit(BaseModel):
    model_config = ConfigDict(extra='forbid')

    request_id: UUID
    request: EquityResearchRequest


class EquityAutonomousSubmit(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    request_id: UUID


class EquityHoldoutRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: int = Field(gt=0, le=2147483647)
    strategy_version_id: UUID
    request_id: UUID
    start: int = Field(gt=0)
    end: int = Field(gt=0)


class StrategyReplay(StrategyResearch):
    strategy_version_id: UUID
    validate: bool = False


class StrategyRevalidate(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    strategy_version_id: UUID
    request_id: UUID
    expected_evaluation_id: UUID | None = None
    expected_risk_policy_version: str | None = Field(default=None, pattern=r'^[0-9a-f]{64}$')
    request: ResearchSubmission | None = None
    origin: ResearchOrigin | None = None


class PythonExperimentHide(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    experiment_id: UUID


class ResearchCapabilityGovernance(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    experiment_id: UUID
    action: Literal['deprecate', 'mark_needs_revision', 'merge', 'restore']
    reason: str = Field(min_length=1, max_length=500)
    evidence_refs: list[str] = Field(default_factory=list, max_length=16)
    target_experiment_id: UUID | None = None
    actor_role: str = Field(default='research', min_length=1, max_length=40)


class ClassicSubmit(ClassicRequest):
    origin: ResearchOrigin | None = None


class ResearchCancel(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    job_id: UUID


class ReviewRevision(BaseModel):
    account_id: int = Field(gt=0,le=2147483647)
    review_id: UUID


class ReviewSubmission(BaseModel):
    market_type: MarketType = 'CRYPTO'
    account_id: int = Field(gt=0, le=2147483647)
    strategy_version_id: UUID
    live_evidence_hash: str | None = Field(default=None, pattern=r'^[0-9a-f]{64}$')
    formal: bool = False


class MatchPublication(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    source: MarketSource
    symbol: str = Field(pattern=r'^[A-Z0-9]{1,20}$')


class StrategyInitializationStart(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    target_template_count: int = Field(gt=0, le=500)
    request_id: UUID


class StrategyInitializationCancel(BaseModel):
    account_id: int = Field(gt=0, le=2147483647)
    initialization_id: UUID


def require_bot(authorization: Annotated[str | None, Header()] = None):
    token = os.environ.get('QUANT_ENGINE_TOKEN', '').strip()
    if not token:
        raise HTTPException(503, 'Quant engine token is not configured')
    if not authorization or not compare_digest(authorization.encode(), f'Bearer {token}'.encode()):
        raise HTTPException(401, 'Invalid quant engine credential')


from contextlib import asynccontextmanager


@asynccontextmanager
async def lifespan(app):
    install_system_logging("quant_api")
    yield


app = FastAPI(lifespan=lifespan,docs_url=None, redoc_url=None, openapi_url=None, dependencies=[Depends(require_bot)])
app.include_router(news_signal_router)
app.include_router(trading_router)
app.include_router(investment_router)
app.include_router(quant_memory_router)


@app.get('/health')
def health():
    return {'status': 'available'}


@app.get('/health/services')
async def health_services():
    return {'status': 'available', 'services': await store_health()}


@app.get('/settings/runtime')
def runtime_configuration():
    return quant_runtime_configuration()


class ServiceSettingsWrite(BaseModel):
    config: dict[str, dict[str, str | int | bool]]


@app.get('/settings/connections')
def service_settings():
    return read_service_settings()


@app.post('/settings/connections')
def update_service_settings(request: ServiceSettingsWrite):
    return save_service_settings(request.config)


class ServiceProbeRequest(BaseModel):
    service: Literal['postgresql','clickhouse','redis','gbrain']
    config: dict[str, str | int | bool]


@app.post('/settings/connections/probe')
def probe_connection_settings(request: ServiceProbeRequest):
    return {**probe_service_settings(request.service, request.config), 'target':'saved_or_draft_configuration'}


@app.get('/settings/compatibility')
def database_compatibility():
    return source_compatibility()


@app.get('/settings/services')
async def runtime_services():
    return {'services': await runtime_service_details(), 'workers': await store_health(include_stores=False)}


@app.get('/accounts')
def accounts(x_quant_user_id: QuantUserId, market_type: MarketType = 'CRYPTO'):
    return {'accounts': list_accounts(x_quant_user_id, market_type), 'market_type': market_type}


@app.get('/diagnostics')
def quant_diagnostics(account_id: AccountId, x_quant_user_id: QuantUserId,
                      since: Annotated[int, Query(ge=0, le=253402300799)],
                      limit: Annotated[int, Query(ge=1, le=200)] = 100,
                      until: Annotated[int|None,Query(ge=0,le=253402300799)]=None,
                      source: Literal['engine','research','professional','agent','execution','memory','matching','legacy_execution']|None=None,
                      level: Literal['INFO','WARNING','ERROR','SUCCESS']|None=None,
                      keyword: Annotated[str|None,Query(max_length=160)]=None,
                      offset: Annotated[int,Query(ge=0)]=0):
    return diagnostics(x_quant_user_id,account_id,since,limit,until=until,source=source,level=level,keyword=keyword,offset=offset)


@app.get('/diagnostics/stream')
async def diagnostics_stream(request:Request,account_id:AccountId,x_quant_user_id:QuantUserId,
                      since:Annotated[int,Query(ge=0,le=253402300799)],
                      limit:Annotated[int,Query(ge=1,le=200)]=25,
                      until:Annotated[int|None,Query(ge=0,le=253402300799)]=None,
                      source:Literal['engine','research','professional','agent','execution','memory','matching','legacy_execution']|None=None,
                      level:Literal['INFO','WARNING','ERROR','SUCCESS']|None=None,
                      keyword:Annotated[str|None,Query(max_length=160)]=None,
                      offset:Annotated[int,Query(ge=0)]=0):
    await run_in_threadpool(require_owned_account,account_id,x_quant_user_id,market_type=None)
    async def events():
        previous=None
        while not await request.is_disconnected():
            snapshot=await run_in_threadpool(diagnostics,x_quant_user_id,account_id,since,limit,
                until=until,source=source,level=level,keyword=keyword,offset=offset)
            if snapshot!=previous:
                yield 'data: '+json.dumps({'kind':'snapshot' if previous is None else 'update','snapshot':snapshot},allow_nan=False)+'\n\n'
                previous=snapshot
            else:
                yield 'data: {"kind":"heartbeat"}\n\n'
            await asyncio.sleep(5)
    return StreamingResponse(events(),media_type='text/event-stream',headers={'Cache-Control':'no-cache','X-Accel-Buffering':'no'})


def account_snapshot_stream(request, read, *args, account_id=None):
    async def events():
        previous = None
        async with portfolio_notifications(account_id) as wait:
            while not await request.is_disconnected():
                snapshot = jsonable_encoder(await run_in_threadpool(read, *args))
                if previous is None:
                    frame = {'kind': 'snapshot', 'snapshot': snapshot}
                else:
                    changes = {key: value for key, value in snapshot.items() if value != previous.get(key)}
                    frame = {'kind': 'update', 'changes': changes} if changes else {'kind': 'heartbeat'}
                previous = snapshot
                yield 'data: ' + json.dumps(frame, allow_nan=False) + '\n\n'
                await wait({str(item['id']) for item in snapshot.get('items', [])} if account_id is None else None)
    return StreamingResponse(events(), media_type='text/event-stream',
        headers={'Cache-Control':'no-cache','X-Accel-Buffering':'no'})


@app.get('/trading/portfolio-stream')
async def stream_portfolio(request: Request, account_id: AccountId, x_quant_user_id: QuantUserId):
    await run_in_threadpool(require_owned_account, account_id, x_quant_user_id)
    return account_snapshot_stream(request, portfolio, x_quant_user_id, account_id, account_id=account_id)


@app.get('/trading/positions-stream')
async def stream_positions(request: Request, account_id: AccountId, x_quant_user_id: QuantUserId,
                           source: MarketSource | None = None, symbol: Symbol | None = None):
    await run_in_threadpool(require_owned_account, account_id, x_quant_user_id)
    return account_snapshot_stream(request, account_positions, x_quant_user_id, account_id, source, symbol, account_id=account_id)


@app.get('/trading/overview-stream')
async def stream_portfolio_overview(request: Request, x_quant_user_id: QuantUserId):
    return account_snapshot_stream(request, portfolio_overview, x_quant_user_id)


@app.get('/diagnostics/detail')
def read_diagnostic_detail(account_id:AccountId,x_quant_user_id:QuantUserId,
                           source:Literal['engine','research','professional','agent','execution','memory','matching','legacy_execution'],
                           id:Annotated[str,Query(min_length=1,max_length=100)]):
    return diagnostic_detail(x_quant_user_id,account_id,source,id)


@app.get('/diagnostics/system')
def system_diagnostics(level:Literal['INFO','WARNING','ERROR']|None=None,
                       category:Literal['price_update','system_error','system_event']|None=None,
                       keyword:Annotated[str|None,Query(max_length=160)]=None,
                       limit:Annotated[int,Query(ge=1,le=500)]=100):
    return current_system_logs(level=level,category=category,keyword=keyword,limit=limit)


@app.get('/market/instruments')
def market_instruments(market_type: MarketType,
                       venue: Annotated[str | None, Query(min_length=1, max_length=64)] = None,
                       instrument_id: Annotated[str | None, Query(min_length=1, max_length=512)] = None):
    from services.canonical_market.source import catalog_with_equity_baselines
    return catalog_with_equity_baselines(market_type, venue, instrument_id)


@app.get('/market/instrument-data')
def instrument_data(market_type: Literal['US_EQUITY'],
                    instrument_id: Annotated[str, Query(min_length=1,max_length=512)],
                    end_time: Annotated[int | None, Query(gt=0)] = None,
                    minutes: Annotated[int, Query(ge=1,le=1440)] = 240):
    from services.canonical_market.equity_market import equity_market_read
    try:
        return equity_market_read(instrument_id,end=end_time,minutes=minutes)
    except ValueError as error:
        raise HTTPException(400,str(error)) from None


@app.get('/market/session')
def instrument_session(market_type: MarketType,
                       instrument_id: Annotated[str, Query(min_length=1, max_length=512)],
                       at: Annotated[int | None, Query(gt=0)] = None,
                       known_at: Annotated[int | None, Query(gt=0)] = None):
    if not instrument_id.startswith(market_type + '/'):
        raise HTTPException(400, 'Instrument belongs to a different market')
    return market_session(market_type, instrument_id, at, known_at)


@app.get('/market/catalog')
def market_catalog(source: MarketSource | None = None):
    market = source if source is not None else get_primary_source()
    repository = MarketDataRepository(source=market)
    return {'source': market, 'sources': SOURCES, 'symbols': repository.list_symbols()}


class EquityBackfillRequest(BaseModel):
    market_type: Literal['US_EQUITY']
    instrument_id: str | None = Field(default=None, min_length=1, max_length=512)
    days: Literal[0,1,3,7,30,90,180,365]


class EquityCollectionConfigRequest(BaseModel):
    market_type: Literal['US_EQUITY']
    instrument_ids: list[str] = Field(max_length=25)
    retention_days: Literal[7, 30, 90, 180, 365, 730] = 30


class EquityCollectionScopeRequest(BaseModel):
    market_type: Literal['US_EQUITY']


class EquityCollectionRetentionRequest(BaseModel):
    market_type: Literal['US_EQUITY']
    retention_days: Literal[7, 30, 90, 180, 365, 730]


@app.post('/collection/equity-backfill')
def request_equity_backfill(request: EquityBackfillRequest):
    from services.canonical_market.equity_market import enqueue_equity_backfill
    try:
        return enqueue_equity_backfill(request.instrument_id,request.days)
    except ValueError as error:
        raise HTTPException(400,str(error)) from None


@app.post('/collection/equity-config')
def configure_equity_collection(request: EquityCollectionConfigRequest):
    from services.canonical_market.equity_market import save_equity_collection_config
    try:
        return save_equity_collection_config(request.instrument_ids, request.retention_days)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@app.post('/collection/equity-recent')
def request_equity_recent_collection(request: EquityCollectionScopeRequest):
    from services.canonical_market.equity_market import enqueue_equity_recent_collection
    try:
        return enqueue_equity_recent_collection()
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@app.post('/collection/equity-symbols-refresh')
def refresh_equity_collection_symbols(request: EquityCollectionScopeRequest):
    from services.canonical_market.equity_market import refresh_equity_symbols
    try:
        return refresh_equity_symbols()
    except EXPECTED_COLLECTOR_ERRORS as error:
        return {'state': 'UNAVAILABLE', 'reason': 'MARKET_SYMBOLS_UNAVAILABLE', 'detail': type(error).__name__}


@app.post('/collection/equity-retention-cleanup')
def request_equity_retention_cleanup(request: EquityCollectionRetentionRequest):
    from services.canonical_market.equity_market import cleanup_equity_retained_history
    try:
        return cleanup_equity_retained_history(request.retention_days)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@app.get('/collection/equity-status')
def read_equity_collection_status(market_type: Literal['US_EQUITY'],
                                  instrument_id: Annotated[str | None, Query(min_length=1,max_length=512)] = None,
                                  days: Annotated[int, Query(ge=1,le=30)] = 7):
    from services.canonical_market.equity_market import equity_collection_status
    return equity_collection_status(instrument_id,days)


@app.get('/collection/status')
def data_collection_status(source: MarketSource | None = None, days: Annotated[int, Query(ge=1, le=30)] = 7):
    return collection_status(source, days)


@app.post('/collection/backfill')
def request_backfill(request: BackfillRequest):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    return enqueue_backfill(request.source, request.days)


@app.post('/collection/symbols-refresh')
def refresh_collection_symbols(request: CollectionSource):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    try:
        return refresh_market_symbols(request.source)
    except EXPECTED_COLLECTOR_ERRORS as error:
        return {'state': 'UNAVAILABLE', 'reason': 'MARKET_SYMBOLS_UNAVAILABLE', 'detail': type(error).__name__}


@app.post('/collection/recent')
def request_recent_collection(request: CollectionSource):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    return enqueue_recent_collection(request.source)


@app.post('/collection/retention-cleanup')
def request_retention_cleanup(request: CollectionRetention):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    return enqueue_retention_cleanup(request.source, request.retention_days)


@app.post('/collection/control')
def control_collection(request: CollectionControl):
    from services.collection_jobs import set_collection_enabled
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    return set_collection_enabled(request.market_type, request.enabled)


@app.post('/collection/config')
def configure_collection(request: CollectionConfig):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Collection writer is not configured')
    return save_collection_config(request.source, request.symbols, request.retention_days, request.make_primary)


def intelligence_symbols(symbol,symbols):
    import re
    values=list(dict.fromkeys([symbol.upper(),*(part.strip().upper() for part in (symbols or '').split(',') if part.strip())]))
    if len(values)>10 or any(not re.fullmatch(r'[A-Z0-9][A-Z0-9:._/-]{0,47}',value) for value in values):
        raise HTTPException(422,'invalid_market_symbols')
    return values


@app.get('/market/intelligence')
def intelligence(symbol:Symbol,source:MarketSource,period:Period,end_time:Annotated[int|None,Query(gt=0)]=None,symbols:str|None=None):
    return market_intelligence(symbol.upper(),period,source,end_time,intelligence_symbols(symbol,symbols))


@app.get('/market/intelligence-stream')
async def intelligence_stream(request:Request,symbol:Symbol,source:MarketSource,period:Period,symbols:str|None=None):
    selected=intelligence_symbols(symbol,symbols)
    async def events():
        previous=None
        heartbeat=0
        while not await request.is_disconnected():
            snapshot=await run_in_threadpool(market_intelligence,symbol.upper(),period,source,None,selected)
            signature=digest({key:snapshot[key] for key in ('summaries','zones','news')})
            if signature!=previous:
                yield 'data: '+json.dumps({'kind':'snapshot' if previous is None else 'update','snapshot':snapshot},allow_nan=False)+'\n\n'
                previous=signature
                heartbeat=0
            else:
                heartbeat+=1
                if heartbeat>=5:
                    yield 'data: '+json.dumps({'kind':'heartbeat','cutoff':snapshot['cutoff']})+'\n\n'
                    heartbeat=0
            await asyncio.sleep(3)
    return StreamingResponse(events(),media_type='text/event-stream',headers={'Cache-Control':'no-cache','X-Accel-Buffering':'no'})


@app.get('/market/chart')
def market_chart(
    symbol: Symbol,
    source: MarketSource,
    period: str = '1h',
    end_time: Annotated[int | None, Query(gt=0)] = None,
):
    return chart_workspace(symbol, period, source, end_time)


@app.get('/market/regime')
def regime(symbol: Symbol, source: MarketSource, end_time: Annotated[int | None, Query(gt=0)] = None):
    return market_regime(symbol, source, end_time)


@app.get('/market/live')
def market_live(symbol: Symbol, source: MarketSource):
    return live_market(symbol, source)


@app.get('/market/ticker')
def market_ticker_read(symbol: Symbol, source: MarketSource):
    return market_ticker(source, symbol)


@app.get('/market/context')
def market_context_read(symbol: Symbol, source: MarketSource, end_time: Annotated[int | None, Query(gt=0)] = None):
    return market_context(symbol, source, end_time)


@app.get('/market/snapshots')
def market_snapshots(account_id: AccountId, x_quant_user_id: QuantUserId, symbol: Symbol, source: MarketSource):
    require_owned_account(account_id, x_quant_user_id)
    return {'items': list_market_snapshots(account_id, symbol, source)}


@app.get('/market/evidence')
def market_evidence(account_id: AccountId, x_quant_user_id: QuantUserId, symbol: Symbol, source: MarketSource, snapshot: UUID):
    require_owned_account(account_id, x_quant_user_id)
    return read_market_evidence(account_id, symbol, source, str(snapshot))


@app.get('/collection/timeline')
def market_timeline(account_id: AccountId, x_quant_user_id: QuantUserId, source: MarketSource):
    require_owned_account(account_id, x_quant_user_id)
    return {'items': list_account_timeline(account_id, source)}


@app.get('/collection/timeline-detail')
def market_timeline_detail(account_id: AccountId, x_quant_user_id: QuantUserId, symbol: Symbol, source: MarketSource, snapshot: UUID):
    require_owned_account(account_id, x_quant_user_id)
    return read_account_timeline(account_id, symbol, source, str(snapshot))


@app.get('/collection/snapshot-location')
def snapshot_location(account_id:AccountId,x_quant_user_id:QuantUserId,snapshot:UUID):
    require_owned_account(account_id,x_quant_user_id)
    return locate_snapshot(account_id,str(snapshot))


@app.get('/collection/snapshot-evidence')
def snapshot_evidence(account_id:AccountId,x_quant_user_id:QuantUserId,symbol:Symbol,source:MarketSource,snapshot:UUID):
    require_owned_account(account_id,x_quant_user_id)
    return timeline_snapshot(account_id,symbol,source,str(snapshot))


@app.get('/collection/run-evidence')
def saved_run_evidence(account_id:AccountId,x_quant_user_id:QuantUserId,run_id:UUID):
    require_owned_account(account_id,x_quant_user_id)
    return run_evidence(account_id,str(run_id))


@app.get('/strategy/templates')
def strategy_templates():
    return {'items': list_templates()}


@app.get('/strategy/versions')
def strategy_versions(x_quant_user_id: QuantUserId, offset: Annotated[int, Query(ge=0)] = 0,
                      limit: Annotated[int, Query(ge=1, le=100)] = 50, template_id: UUID | None = None,
                      version_id: UUID | None = None, keyword:str|None=None):
    return list_versions(x_quant_user_id, offset, limit, str(template_id) if template_id else None,version_id=version_id,keyword=keyword)


@app.post('/strategy/draft')
def strategy_draft(request: StrategyDraft, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    return save_draft(x_quant_user_id, request.definition, str(request.request_id),
                      str(request.template_id) if request.template_id else None)


@app.get('/strategy/evidence')
def read_strategy_evidence(account_id: AccountId, x_quant_user_id: QuantUserId,
                           source: MarketSource | None = None, symbol: Symbol | None = None, version_id:UUID|None=None,
                           match_offset:Annotated[int,Query(ge=0)]=0, match_limit:Annotated[int,Query(ge=1,le=100)]=20,
                           active_offset:Annotated[int,Query(ge=0)]=0, active_limit:Annotated[int,Query(ge=1,le=100)]=50,
                           review_offset:Annotated[int,Query(ge=0)]=0, review_limit:Annotated[int,Query(ge=1,le=100)]=30):
    return strategy_evidence(x_quant_user_id, account_id, source, symbol,version_id=version_id,
                             match_offset=match_offset,match_limit=match_limit,active_offset=active_offset,active_limit=active_limit,
                             review_offset=review_offset,review_limit=review_limit)


@app.get('/strategy/rankings')
def read_rankings(account_id:AccountId,x_quant_user_id:QuantUserId,source:MarketSource,symbol:Symbol,
                  period:Literal['3m','15m','1h','4h']='1h',
                  forward_period:Literal['1h','4h','12h','24h']='4h',
                  sort_by:Literal['icir','ic_mean','win_rate','sample_count']='icir',
                  limit:Annotated[int,Query(ge=1,le=100)]=20, offset:Annotated[int,Query(ge=0)]=0,
                  factor_limit:Annotated[int|None,Query(ge=1,le=100)]=None,factor_offset:Annotated[int,Query(ge=0)]=0):
    return research_rankings(x_quant_user_id,account_id,source,symbol.upper(),period,forward_period,sort_by,
                             limit,offset,factor_limit,factor_offset)


@app.get('/strategy/entry-pool')
def strategy_entry_pool(account_id: AccountId,x_quant_user_id: QuantUserId,source: MarketSource,
                        symbol: Annotated[str, Query(pattern=r'^[A-Z0-9]{1,20}$')],
                        execution_mode: Literal['SHADOW','LIVE'] = 'SHADOW'):
    try:
        return entry_pool_preview(x_quant_user_id,account_id,symbol,source,execution_mode)
    except ValueError as error:
        raise HTTPException(422,str(error)) from None


@app.get('/strategy/match-preview')
def strategy_match_preview(account_id: AccountId, x_quant_user_id: QuantUserId, source: MarketSource,
                           symbol: Annotated[str, Query(pattern=r'^[A-Z0-9]{1,20}$')]):
    try:
        return match_preview(x_quant_user_id, account_id, source, symbol)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/match')
def strategy_publish_match(payload: MatchPublication, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return publish_match(x_quant_user_id, payload.account_id, payload.source, payload.symbol)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/review-discussion')
def strategy_review_discussion(account_id: AccountId, review_id: UUID, x_quant_user_id: QuantUserId,
                               market_type: MarketType = 'CRYPTO'):
    return discussion_thread(x_quant_user_id, account_id, str(review_id), market_type=market_type)


@app.get('/strategy/review-readiness')
def strategy_review_readiness(account_id: AccountId, strategy_version_id: UUID, x_quant_user_id: QuantUserId):
    try:
        return review_readiness(x_quant_user_id, account_id, str(strategy_version_id))
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/review')
def strategy_review_submission(payload: ReviewSubmission, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return submit_review(x_quant_user_id, payload.account_id, str(payload.strategy_version_id),
                             market_type=payload.market_type, live_evidence_hash=payload.live_evidence_hash,
                             formal=payload.formal)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/review-research')
def strategy_review_research(payload: ReviewRevision, x_quant_user_id: QuantUserId):
    try:
        return request_revision(x_quant_user_id,payload.account_id,str(payload.review_id))
    except ValueError as error:
        raise HTTPException(422,str(error)) from None


@app.get('/strategy/initializations')
def strategy_initializations(account_id: AccountId, x_quant_user_id: QuantUserId, limit:Annotated[int,Query(ge=1,le=100)]=20, offset:Annotated[int, Query(ge=0)]=0):
    return list_initializations(x_quant_user_id, account_id,limit,offset)


@app.get('/strategy/initialization')
def strategy_initialization(account_id: AccountId, x_quant_user_id: QuantUserId, initialization_id: UUID):
    return initialization_detail(x_quant_user_id, account_id, str(initialization_id))


@app.post('/strategy/initialization-start')
def strategy_initialization_start(payload: StrategyInitializationStart, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return initialize(x_quant_user_id, payload.account_id, payload.target_template_count, str(payload.request_id))
    except (KeyError, ValueError) as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/initialization-cancel')
def strategy_initialization_cancel(payload: StrategyInitializationCancel, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return cancel_initialization(x_quant_user_id, payload.account_id, str(payload.initialization_id))
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/research-jobs')
def strategy_research_jobs(account_id: AccountId, x_quant_user_id: QuantUserId, state:str|None=None, mode:str|None=None, symbol:str|None=None,
                           keyword:str|None=None, since:int|None=None, until:int|None=None,
                           limit: Annotated[int, Query(ge=1, le=100)] = 30,
                           offset: Annotated[int, Query(ge=0, le=2147483647)] = 0, summary: bool = False, overview: bool = False):
    return list_research_jobs(x_quant_user_id, account_id, limit=limit, offset=offset, summary=summary, overview=overview, state=state, mode=mode, symbol=symbol, keyword=keyword, since=since, until=until)


@app.get('/strategy/research-campaigns')
def strategy_research_campaigns(account_id: AccountId, x_quant_user_id: QuantUserId, limit:Annotated[int,Query(ge=1,le=100)]=30, offset:Annotated[int, Query(ge=0)]=0):
    return list_campaigns(x_quant_user_id, account_id,limit,offset)


@app.post('/strategy/research-campaign-start')
def strategy_research_campaign_start(payload: CampaignStart, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return start_campaign(x_quant_user_id, payload)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/research-campaign-finalize')
def strategy_research_campaign_finalize(payload: CampaignFinalize, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return finalize_campaign(x_quant_user_id, payload)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/classic-bindings')
def strategy_classic_bindings(account_id: AccountId, x_quant_user_id: QuantUserId):
    return classic_bindings(x_quant_user_id, account_id)


@app.get('/strategy/classic-backtests')
def strategy_classic_backtests(account_id: AccountId, x_quant_user_id: QuantUserId,
                               limit: Annotated[int, Query(ge=1, le=100)] = 25,
                               offset: Annotated[int, Query(ge=0)] = 0):
    return classic_history(x_quant_user_id, account_id, limit=limit, offset=offset)


@app.get('/strategy/classic-backtest')
def strategy_classic_backtest_detail(account_id: AccountId, x_quant_user_id: QuantUserId,
                                     run_id: Annotated[int, Query(gt=0, le=2147483647)],
                                     limit: Annotated[int, Query(ge=1, le=200)] = 100,
                                     offset: Annotated[int, Query(ge=0)] = 0):
    return classic_detail(x_quant_user_id, account_id, run_id, limit=limit, offset=offset)


@app.post('/strategy/classic-backtest')
def strategy_classic_backtest_submit(payload: ClassicSubmit, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        request = ClassicRequest.model_validate(payload.model_dump(exclude={'origin'}))
        return submit_classic(x_quant_user_id, request, origin=payload.origin.model_dump() if payload.origin else None)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/research-schedule')
def strategy_research_schedule(account_id: AccountId, x_quant_user_id: QuantUserId):
    return read_schedule(x_quant_user_id, account_id)


@app.post('/strategy/research-schedule')
def strategy_research_schedule_save(payload: ResearchScheduleWrite, x_quant_user_id: QuantUserId):
    try:
        return save_schedule(x_quant_user_id, payload)
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@app.get('/strategy/research-configuration')
def research_configuration(account_id: AccountId, x_quant_user_id: QuantUserId, market_type: MarketType = 'CRYPTO'):
    return read_configuration(x_quant_user_id, account_id, market_type)


@app.post('/strategy/equity-research')
def submit_equity_research(payload: EquityResearchSubmit | EquityAutonomousSubmit, x_quant_user_id: QuantUserId):
    try:
        if isinstance(payload, EquityAutonomousSubmit):
            return submit_equity_autonomous(x_quant_user_id, payload.account_id, str(payload.request_id))
        return submit_equity_job(x_quant_user_id, payload.request, str(payload.request_id))
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@app.get('/strategy/equity-research')
def read_equity_research(account_id: AccountId, x_quant_user_id: QuantUserId, job_id: UUID | None = None,
                         limit:Annotated[int,Query(ge=1,le=100)]=50, offset:Annotated[int, Query(ge=0)]=0, state:str|None=None, mode:str|None=None, symbol:str|None=None,
                           keyword:str|None=None, since:int|None=None, until:int|None=None):
    return equity_job(x_quant_user_id, account_id, str(job_id) if job_id else None,limit=limit,offset=offset,state=state, mode=mode, symbol=symbol, keyword=keyword, since=since, until=until)


@app.post('/strategy/equity-holdout')
def reserve_holdout(payload: EquityHoldoutRequest, x_quant_user_id: QuantUserId):
    try:
        return reserve_equity_holdout(x_quant_user_id, payload.account_id, str(payload.strategy_version_id),
                                      payload.start, payload.end, str(payload.request_id))
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


class EquityHoldoutRun(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: int = Field(gt=0, le=2147483647)
    holdout_id: UUID
    retry_job_id: UUID | None = None
    retry: bool = False


@app.post('/strategy/equity-holdout/run')
def run_equity_holdout(payload: EquityHoldoutRun, x_quant_user_id: QuantUserId):
    try:
        return submit_equity_holdout_run(x_quant_user_id, payload.account_id, str(payload.holdout_id),
                                         retry=payload.retry,
                                         retry_job_id=str(payload.retry_job_id) if payload.retry_job_id else None)
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@app.get('/strategy/equity-holdout')
def get_equity_holdout(account_id: AccountId, x_quant_user_id: QuantUserId,
                       holdout_id: UUID | None = None, strategy_version_id: UUID | None = None):
    if (holdout_id is None) == (strategy_version_id is None):
        raise HTTPException(422, 'Select a holdout or a strategy')
    try:
        return read_equity_holdout(x_quant_user_id, account_id, str(holdout_id) if holdout_id else None,
                                   version_id=str(strategy_version_id) if strategy_version_id else None)
    except ValueError as error:
        raise HTTPException(404, str(error)) from None


@app.get('/strategy/equity-review-readiness')
def equity_review_readiness(account_id: AccountId, strategy_version_id: UUID, x_quant_user_id: QuantUserId):
    return equity_readiness(x_quant_user_id, account_id, str(strategy_version_id))


@app.get('/strategy/equity-versions')
def equity_versions(account_id: AccountId, x_quant_user_id: QuantUserId, version_id:UUID|None=None, keyword:str|None=None,
                    instrument_id: Annotated[str | None, Query(max_length=512)] = None,
                    offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=100)] = 50):
    try:
        return list_versions(x_quant_user_id, offset, limit, market_type='US_EQUITY',version_id=version_id,keyword=keyword,
                             account_id=account_id, instrument_id=instrument_id)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@app.get('/strategy/research-topics')
def research_topics(account_id: AccountId, x_quant_user_id: QuantUserId,
                    market_type: MarketType = 'CRYPTO',
                    instrument_id: Annotated[str | None, Query(min_length=1, max_length=512)] = None):
    with read_engine().connect() as connection:
        require_owned_account(account_id, x_quant_user_id, connection=connection, market_type=market_type)
        instrument = None
        if instrument_id is not None:
            try:
                instrument = require_market_instrument(market_type, instrument_id, connection=connection)
            except ValueError as error:
                raise HTTPException(404, str(error)) from None
        baseline = equity_baseline(instrument, connection=connection) if market_type == 'US_EQUITY' and instrument else None
    topics = equity_topic_catalog(instrument, has_baseline=baseline is not None) if market_type == 'US_EQUITY' else topic_catalog()
    result = {'account_id': account_id, 'market_type': market_type, 'instrument_id': instrument_id, 'topics': topics}
    return {**result, 'baseline': baseline} if market_type == 'US_EQUITY' else result


@app.post('/strategy/research-configuration')
def write_research_configuration(payload: ResearchConfigurationWrite, x_quant_user_id: QuantUserId):
    try:
        return save_configuration(x_quant_user_id, payload)
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


@app.get('/strategy/python-lab')
def python_lab(account_id: AccountId, x_quant_user_id: QuantUserId,
               offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=100)] = 40,
               query: Annotated[str, Query(max_length=200)] = '',
               state: Literal['ALL','RUNNING','COMPLETED','FAILED'] = 'ALL'):
    return list_python_experiments(x_quant_user_id, account_id, offset, limit, query, state)


@app.get('/strategy/python-experiment')
def python_experiment(account_id: AccountId, x_quant_user_id: QuantUserId, experiment_id: UUID):
    return experiment_detail(x_quant_user_id, account_id, str(experiment_id))


@app.get('/strategy/task-links')
def source_task_links(x_quant_user_id: QuantUserId,
                      bot_id: Annotated[str,Query(min_length=1,max_length=128)],
                      thread_id: Annotated[str,Query(min_length=1,max_length=128)]):
    from sqlalchemy import text
    from database.connection import read_engine
    origin = {'bot_id':bot_id,'thread_id':thread_id}
    with read_engine().connect() as connection:
        args = {'owner':x_quant_user_id,'bot':bot_id,'thread':thread_id}
        jobs = connection.execute(text("""
            SELECT j.id,j.account_id FROM adaptive_strategy_research_jobs j
            JOIN accounts a ON a.id=j.account_id AND a.user_id=:owner AND NOT a.is_deleted
            JOIN users u ON u.id=a.user_id AND u.is_active='true'
            WHERE j.owner_id=:owner AND j.result->'bot_origin'->>'bot_id'=:bot
              AND j.result->'bot_origin'->>'thread_id'=:thread
        """),args).mappings().all()
        accounts = set(connection.execute(text("SELECT a.id FROM accounts a JOIN users u ON u.id=a.user_id AND u.is_active='true' WHERE a.user_id=:owner AND NOT a.is_deleted"),args).scalars())
        configs = connection.execute(text("""
            SELECT key,value FROM system_configs WHERE
            CASE WHEN key LIKE 'adaptive.research.campaign.%' OR key LIKE 'experience_validation.%'
                 THEN CAST(value AS json)->'bot_origin'->>'bot_id'=:bot
                  AND CAST(value AS json)->'bot_origin'->>'thread_id'=:thread
                  AND CAST(value AS json)->>'account_id'=ANY(:accounts)
                 ELSE false END
        """),{**args,'accounts':[str(account) for account in accounts]}).all()
    items = [{'kind':'research_job','id':job['id'],'account_id':job['account_id']} for job in jobs]
    for key,raw in configs:
        value = json.loads(raw)
        if value.get('account_id') not in accounts or value.get('bot_origin') != origin:
            continue
        kind = 'research_campaign' if key.startswith('adaptive.research.campaign.') else 'experience_validation'
        identifier = value.get('campaign_id' if kind=='research_campaign' else 'task_id')
        if identifier:
            items.append({'kind':kind,'id':identifier,'account_id':value['account_id']})
    return {'items':items}


@app.get('/strategy/python-artifacts')
def python_artifacts(account_id: AccountId, x_quant_user_id: QuantUserId, experiment_id: UUID):
    return list_experiment_artifacts(x_quant_user_id,account_id,str(experiment_id))


@app.get('/strategy/python-artifact-preview')
def python_artifact_preview(account_id: AccountId, x_quant_user_id: QuantUserId, experiment_id: UUID,
                            name: Literal['research.py','manifest.json','result.json','stdout.log','stderr.log','done.json','diagnostics.json']):
    return read_experiment_artifact(x_quant_user_id,account_id,str(experiment_id),name,preview=True)


@app.get('/strategy/python-artifact')
def python_artifact(account_id: AccountId, x_quant_user_id: QuantUserId, experiment_id: UUID,
                    name: Literal['research.py','manifest.json','result.json','stdout.log','stderr.log','done.json','diagnostics.json']):
    return read_experiment_artifact(x_quant_user_id, account_id, str(experiment_id), name)


@app.post('/strategy/python-experiment-hide')
def python_experiment_hide(payload: PythonExperimentHide, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return hide_experiment_history(x_quant_user_id, payload.account_id, str(payload.experiment_id))
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/research-capabilities')
def strategy_research_capabilities(
    account_id: AccountId,
    x_quant_user_id: QuantUserId,
    market_type: MarketType | None = None,
    topic_key: Annotated[str | None, Query(max_length=80)] = None,
    include_deprecated: bool = False,
    limit: Annotated[int, Query(ge=1, le=100)] = 40,
):
    return list_capabilities(
        x_quant_user_id,
        account_id,
        market_type=market_type,
        topic_key=topic_key,
        include_deprecated=include_deprecated,
        limit=limit,
    )


@app.post('/strategy/research-capability-governance')
def strategy_research_capability_governance(payload: ResearchCapabilityGovernance, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return apply_capability_governance(
            x_quant_user_id,
            payload.account_id,
            str(payload.experiment_id),
            payload.action,
            reason=payload.reason,
            evidence_refs=payload.evidence_refs,
            target_experiment_id=str(payload.target_experiment_id) if payload.target_experiment_id else None,
            actor_role=payload.actor_role,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


@app.get('/strategy/revalidation')
def strategy_revalidation(account_id: AccountId, x_quant_user_id: QuantUserId, strategy_version_id: UUID):
    return revalidation_status(x_quant_user_id, account_id, str(strategy_version_id))


@app.post('/strategy/revalidate')
def strategy_revalidate(payload: StrategyRevalidate, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return submit_revalidation(
            x_quant_user_id, payload.account_id, str(payload.strategy_version_id), str(payload.request_id),
            submission=payload.request,
            expected_evaluation_id=str(payload.expected_evaluation_id) if payload.expected_evaluation_id else None,
            expected_risk_policy_version=payload.expected_risk_policy_version,
            origin=payload.origin.model_dump() if payload.origin else None,
        )
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.get('/strategy/research-job')
def strategy_research_job(account_id: AccountId, x_quant_user_id: QuantUserId, job_id: UUID,
                          view: Literal['full', 'status'] = 'full'):
    reader = research_job_status if view == 'status' else research_job_detail
    return reader(x_quant_user_id, account_id, str(job_id))


@app.post('/strategy/research-window-preview')
def strategy_research_window(request: ResearchSubmission, x_quant_user_id: QuantUserId):
    require_owned_account(request.account_id, x_quant_user_id)
    try:
        _, resolution = resolve_research_window(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}
    return {'state': 'AVAILABLE', 'window': resolution}


@app.post('/strategy/backtest')
def strategy_backtest(payload: StrategyReplay, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return submit_replay(x_quant_user_id, payload.request, str(payload.strategy_version_id), str(payload.request_id),
                             origin=payload.origin.model_dump() if payload.origin else None, validate=payload.validate)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/research-cancel')
def strategy_research_cancel(payload: ResearchCancel, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return cancel_job(x_quant_user_id, payload.account_id, str(payload.job_id))
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/research-resume')
def strategy_research_resume(payload: ResearchCancel, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return resume_job(x_quant_user_id, payload.account_id, str(payload.job_id))
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@app.post('/strategy/research-submit')
def strategy_research_submit(payload: StrategyResearch, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Strategy writer is not configured')
    try:
        return submit_job(x_quant_user_id, payload.request, str(payload.request_id),
                          origin=payload.origin.model_dump() if payload.origin else None)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


class EquityFactorEvidenceRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: int = Field(gt=0, le=2147483647)
    instrument_id: str = Field(min_length=1, max_length=512)
    names: list[str] = Field(min_length=1, max_length=50)
    roster_id: UUID | None = None
    start: int = Field(gt=0)
    end: int = Field(gt=0)
    reference_instrument_id: str | None = Field(default=None, max_length=512)
    benchmark_instrument_id: str | None = Field(default=None, max_length=512)
    crypto_reference_source: MarketSource | None = None
    crypto_reference_symbol: str | None = Field(default=None, pattern=r'^[A-Z0-9]{1,20}$')


class EquityFactorRosterRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: int = Field(gt=0, le=2147483647)
    request_id: UUID
    member_ids: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(min_length=3, max_length=24)


@app.post('/factors/equity/roster')
def freeze_equity_roster(payload: EquityFactorRosterRequest, x_quant_user_id: QuantUserId):
    try:
        return freeze_equity_factor_roster(x_quant_user_id, payload.account_id, payload.member_ids, str(payload.request_id))
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@app.get('/factors/equity/roster')
def get_equity_roster(account_id: AccountId, roster_id: UUID, x_quant_user_id: QuantUserId):
    try:
        return read_equity_factor_roster(x_quant_user_id, account_id, str(roster_id))
    except ValueError as error:
        raise HTTPException(404, str(error)) from None


@app.get('/factors/equity/rosters')
def get_equity_rosters(account_id: AccountId, x_quant_user_id: QuantUserId,
                       offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                       limit: Annotated[int, Query(ge=1, le=50)] = 20):
    return list_equity_factor_rosters(x_quant_user_id, account_id, offset, limit)


@app.get('/factors/equity/catalog')
def equity_factors():
    return equity_factor_catalog()


@app.post('/factors/equity/evidence')
def equity_factor_evidence(payload: EquityFactorEvidenceRequest, x_quant_user_id: QuantUserId):
    try:
        return read_equity_factor_evidence(
            x_quant_user_id, payload.account_id, payload.instrument_id, payload.names, payload.start, payload.end,
            reference_instrument_id=payload.reference_instrument_id,
            benchmark_instrument_id=payload.benchmark_instrument_id, crypto_reference_source=payload.crypto_reference_source,
            crypto_reference_symbol=payload.crypto_reference_symbol,
            roster_id=str(payload.roster_id) if payload.roster_id else None,
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@app.get('/factors/catalog')
def factors(x_quant_user_id: Annotated[int | None, Header(gt=0, le=2147483647)] = None,
            include_inactive: Literal['1'] | None = None):
    return factor_catalog(x_quant_user_id, include_inactive=include_inactive == '1')


@app.get('/factors/expression-functions')
def expression_functions():
    return {'groups': factor_expression_engine.get_registry_grouped()}


@app.post('/factors/expression-preview')
def factor_expression_preview(request: FactorExpressionPreview):
    return preview(request.source, request.symbol, request.period, request.expression)


@app.post('/factors/expression-save')
def save_factor_expression(request: CustomFactorDefinition):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Factor writer is not configured')
    return save_definition(request.name, request.expression, request.description, request.id, is_active=request.is_active)


@app.post('/factors/expression-delete')
def delete_factor_expression(request: DeleteCustomFactorDefinition):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Factor writer is not configured')
    return delete_definition(request.id)


@app.get('/factors/history')
def factor_history(name: FactorName, source: MarketSource, symbol: Symbol, period: Period,
                   end_time: Annotated[int | None, Query(gt=0)] = None):
    return factor_observations(source, symbol, period, name, end_time)


@app.get('/factors/news-history')
def news_history(name: FactorName, x_quant_user_id: QuantUserId, end_time: Annotated[int | None, Query(gt=0)] = None):
    result = news_factor_history(x_quant_user_id, name, end_time)
    if result is None:
        raise HTTPException(404, 'Factor owner not found')
    return result


@app.get('/factors/overview')
def overview_factors(x_quant_user_id:QuantUserId,source:MarketSource,symbol:Symbol,period:Period,forward_period:ForwardPeriod):
    return factor_overview(x_quant_user_id,source,symbol,period,forward_period)


class FactorBatchRequest(BaseModel):
    source:Literal["binance","hyperliquid"]
    period:Literal['3m','15m','1h','4h','1d']


@app.get('/factors/batch-estimate')
def estimate_factor_batch(source:MarketSource,period:Literal['3m','15m','1h','4h','1d']):
    from factor_worker import batch_estimate
    return batch_estimate(source,period)


@app.post('/factors/batch-compute')
def batch_compute(request:FactorBatchRequest,x_quant_user_id:QuantUserId):
    from factor_worker import enqueue_batch
    try:
        return enqueue_batch(x_quant_user_id,request.source,request.period)
    except ValueError as error:
        raise HTTPException(409,str(error)) from error


@app.get('/factors/batch-progress')
def batch_compute_progress(x_quant_user_id:QuantUserId):
    from factor_worker import batch_progress
    return batch_progress(x_quant_user_id)


@app.get('/factors/status')
def factor_status(x_quant_user_id:QuantUserId):
    return computation_status(x_quant_user_id)


@app.get('/factors/effectiveness-windows')
def factor_windows(name:FactorName,source:MarketSource,symbol:Symbol,period:Period):
    return effectiveness_windows(source,symbol,period,name)


@app.get('/factors/effectiveness')
def effectiveness(name: FactorName, source: MarketSource, symbol: Symbol, period: Period, forward_period: ForwardPeriod):
    return factor_effectiveness(source, symbol, period, name, forward_period)


@app.post('/factors/effectiveness-recompute')
def recompute_factor_effectiveness(request: RecomputeFactorEffectiveness):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Factor writer is not configured')
    return recompute_effectiveness(request.source, request.symbol, request.period, request.name, force=True)


@app.get('/factors/snapshots')
def factor_snapshots(account_id: AccountId, x_quant_user_id: QuantUserId, source: MarketSource,
                     symbol: Symbol, period: Period, end_time: Annotated[int | None, Query(gt=0)] = None):
    return list_factor_snapshots(account_id, x_quant_user_id, source, symbol, period, end_time)


@app.post('/factors/snapshot-freeze')
def freeze_factors(request: FreezeFactorSnapshot, x_quant_user_id: QuantUserId):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Factor writer is not configured')
    return freeze_snapshot(request.account_id, x_quant_user_id, request.source, request.symbol,
                           request.period, request.bar_end,
                           [(rule.name, rule.period) for rule in request.requirements], request.request_id)


@app.post('/factors/materialize')
def materialize_factors(request: MaterializeFactorHistory):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        raise HTTPException(503, 'Factor history writer is not configured')
    try:
        return materialize_history(request.source, request.symbol, request.period, request.names, request.start, request.end)
    except ValueError as error:
        if str(error) in {'FACTOR_HISTORY_WINDOW_INVALID', 'FACTOR_HISTORY_DEFINITION_UNSUPPORTED',
                          'FACTOR_HISTORY_EXPRESSION_NONCAUSAL', 'FACTOR_HISTORY_EXPRESSION_INVALID'}:
            raise HTTPException(422, str(error)) from error
        raise
