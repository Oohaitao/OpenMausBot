"""Account-scoped entry points for OpenMausBot trading workspaces."""
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from services.strategy_schema import ExecutionTimeframe, MatchingTimeframe
from services.trading_account_views import attribution, classic_decision_evidence, connection_probe, connections, risk, trader, plan_evidence
from services.trading_connection_settings import (
    ConnectionLink, ConnectionRemove, ConnectionSettings, link_connection, remove_connection, save_connection,
)
from services.trading_execution_identity import verify_identity
from services.trading_engines.live_mandate import MandateWrite,save_mandate,emergency_stop
from services.trading_engines.live_protection_management import UserProtectionChange,user_protection_change
from services.trading_order_review import review_order
from services.trading_plans.delegated_cognition import CognitionRequest,submit as submit_cognition,history as cognition_history
from services.trading_plans.account_market_profile import read_profile,save_profile,import_model_profile
from services.trading_portfolio import account_positions, portfolio,portfolio_overview
from services.trading_plan_settings import cancel_pending_entry
from services.trading_plans.equity_shadow import EquityShadowIntent, EquityShadowAction, submit as submit_equity_shadow, action as equity_shadow_action, reconcile as reconcile_equity_shadow
from services.trading_risk_policy import RiskLimits, market_risk_overview
from services.trading_risk_review import review_risk
from services.trading_settings import save_risk_limits
from services.trading_trader_settings import create_trader, save_trader_settings,rename_trader,save_role,save_classic_settings,account_deletion_dependencies,save_dashboard_visibility

router = APIRouter(prefix='/trading')
Source = Literal['hyperliquid', 'binance']
OwnerId = Annotated[int, Header(gt=0, le=2147483647)]
AccountId = Annotated[int, Query(gt=0, le=2147483647)]
Symbol = Annotated[str, Query(min_length=1, max_length=48, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')]


class RiskSettingsWrite(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    limits: RiskLimits
    market_type: Literal['CRYPTO','US_EQUITY'] = 'CRYPTO'


class CancelShadowEntry(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    id: UUID
    expected_revision: int = Field(ge=0)
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1200)]


class TraderCreate(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    initial_capital: float = Field(gt=0, le=100000000)
    matching_timeframe: MatchingTimeframe
    exchange: Source
    engine_type: Literal["FACTOR_DRIVEN","CONFIG_DRIVEN"]="FACTOR_DRIVEN"
    market_type: Literal['CRYPTO','US_EQUITY'] = 'CRYPTO'



class TraderSettingsWrite(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    account_id: int = Field(gt=0, le=2147483647)
    expected_revision: int = Field(ge=0)
    symbols: list[Annotated[str, StringConstraints(pattern=r'^[A-Z0-9]{1,20}$')]] = Field(min_length=1, max_length=20)
    market_source: Source
    default_timeframe: MatchingTimeframe
    execution_timeframe: ExecutionTimeframe
    max_wait_seconds: int = Field(ge=0, le=3600)
    min_score: float = Field(ge=0, le=1)
    min_improvement: float = Field(ge=0, le=1)
    cooldown_seconds: int = Field(ge=0, le=86400)
    auto_match: bool | None = None
    memory_enabled: bool | None = None
    symbol_overrides: dict[str, MatchingTimeframe] | None = None


class IdentityVerification(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    exchange: Source


class RiskReview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    source: Source
    symbol: Annotated[str, StringConstraints(pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$', max_length=48)]
    snapshot_id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]


class OrderReview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    id: UUID


@router.post('/cognition-preview')
def cognition_preview(x_quant_user_id:OwnerId, request:CognitionRequest):
    return submit_cognition(x_quant_user_id,request)


@router.get('/cognition-previews')
def cognition_previews(x_quant_user_id:OwnerId,account_id:AccountId,job_id:UUID|None=None):
    return cognition_history(x_quant_user_id,account_id,str(job_id) if job_id else None)


class EquityShadowAuto(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)
    enabled:bool


@router.post('/equity-shadow-auto')
def write_equity_shadow_auto(x_quant_user_id:OwnerId,draft:EquityShadowAuto):
    from services.trading_plans.equity_shadow import set_auto
    try:
        return set_auto(x_quant_user_id,draft.account_id,draft.enabled)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


@router.post('/equity-shadow-submit')
def write_equity_shadow(x_quant_user_id:OwnerId,draft:EquityShadowIntent):
    try:
        return submit_equity_shadow(x_quant_user_id,draft)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


@router.post('/equity-shadow-action')
def write_equity_shadow_action(x_quant_user_id:OwnerId,draft:EquityShadowAction):
    try:
        return equity_shadow_action(x_quant_user_id,draft)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


class EquityShadowReconcile(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)


@router.post('/equity-shadow-reconcile')
def write_equity_shadow_reconcile(x_quant_user_id:OwnerId,draft:EquityShadowReconcile):
    try:
        return reconcile_equity_shadow(x_quant_user_id,draft.account_id)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


@router.get('/equity-review')
def read_equity_review(x_quant_user_id:OwnerId,account_id:AccountId,plan_id:UUID):
    from services.trading_plans.shadow_portfolio import read_equity_review as read_review
    try:
        return read_review(x_quant_user_id,account_id,plan_id)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


@router.get('/equity-portfolio')
def read_equity_portfolio(x_quant_user_id:OwnerId,account_id:AccountId,market_type:Literal['US_EQUITY']):
    from services.trading_plans.shadow_portfolio import read_equity_shadow_portfolio
    try:
        return read_equity_shadow_portfolio(x_quant_user_id,account_id)
    except ValueError as error:
        raise HTTPException(409,str(error)) from None


@router.get('/portfolio')
def read_portfolio(x_quant_user_id: OwnerId, account_id: AccountId):
    return portfolio(x_quant_user_id, account_id)


@router.get('/positions')
def read_positions(x_quant_user_id: OwnerId, account_id: AccountId, source: Source | None = None,
                   symbol: Symbol | None = None):
    return account_positions(x_quant_user_id, account_id, source, symbol)


@router.get('/trader')
def read_trader(x_quant_user_id: OwnerId, account_id: AccountId):
    return trader(x_quant_user_id, account_id)


@router.post('/trader-create', status_code=201)
def write_trader(x_quant_user_id: OwnerId, draft: TraderCreate):
    return create_trader(x_quant_user_id, draft)


@router.post('/trader-settings')
def update_trader_settings(x_quant_user_id: OwnerId, draft: TraderSettingsWrite):
    return save_trader_settings(x_quant_user_id, draft)


@router.get('/connections')
def read_connections(x_quant_user_id: OwnerId, source: Source | None = None):
    return connections(x_quant_user_id, source)


@router.post('/connection-save')
def write_connection(x_quant_user_id: OwnerId, body: dict):
    try:
        draft = ConnectionSettings.model_validate(body)
    except ValidationError:
        raise HTTPException(422, 'Invalid exchange connection settings') from None
    return save_connection(x_quant_user_id, draft)


@router.post('/connection-link')
def update_connection_link(x_quant_user_id: OwnerId, draft: ConnectionLink):
    return link_connection(x_quant_user_id, draft)


@router.post('/connection-remove')
def delete_connection(x_quant_user_id: OwnerId, draft: ConnectionRemove):
    return remove_connection(x_quant_user_id, draft)


@router.post('/connection-probe')
def read_connection_probe(x_quant_user_id: OwnerId, draft: ConnectionRemove):
    return connection_probe(x_quant_user_id, draft.id)


@router.post('/verify-identity')
def write_verified_identity(x_quant_user_id: OwnerId, draft: IdentityVerification):
    return verify_identity(x_quant_user_id, draft.account_id, draft.exchange)


@router.get('/market-capital')
def read_market_capital(x_quant_user_id:OwnerId,account_id:Annotated[int|None,Query(gt=0,le=2147483647)]=None):
    from services.trading_market_capital import observe_market_capital
    return observe_market_capital(x_quant_user_id,account_id)


@router.get('/market-risk')
def read_market_risk(x_quant_user_id:OwnerId,market_type:Literal['CRYPTO','US_EQUITY']|None=None,
                     account_id:Annotated[int|None,Query(gt=0,le=2147483647)]=None):
    return market_risk_overview(x_quant_user_id,market_type,account_id)


@router.get('/risk')
def read_risk(x_quant_user_id: OwnerId, account_id: AccountId):
    return risk(x_quant_user_id, account_id)


@router.post('/risk-settings')
def write_risk_settings(x_quant_user_id: OwnerId, draft: RiskSettingsWrite):
    return save_risk_limits(x_quant_user_id, draft.account_id, draft.limits, draft.market_type)


@router.post('/review-risk')
def review_recorded_risk(x_quant_user_id: OwnerId, draft: RiskReview):
    return review_risk(x_quant_user_id, draft)


@router.get('/plan-evidence')
def read_plan_evidence(x_quant_user_id: OwnerId,account_id: AccountId):
    return plan_evidence(x_quant_user_id,account_id)


@router.get('/review-order')
def read_order_review_tool(x_quant_user_id: OwnerId, account_id: AccountId, id: UUID):
    return review_order(x_quant_user_id, account_id, id)


@router.post('/review-order')
def read_order_review(x_quant_user_id: OwnerId, draft: OrderReview):
    return review_order(x_quant_user_id, draft.account_id, draft.id)


@router.get('/attribution')
def read_attribution(x_quant_user_id: OwnerId, account_id: AccountId):
    return attribution(x_quant_user_id, account_id)


@router.post('/cancel-entry')
def cancel_entry(x_quant_user_id: OwnerId, draft: CancelShadowEntry):
    return cancel_pending_entry(x_quant_user_id, draft)


class EmergencyStop(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)


@router.post('/live-mandate')
def write_live_mandate(x_quant_user_id:OwnerId,draft:MandateWrite):
    return save_mandate(x_quant_user_id,draft)


@router.post('/emergency-stop')
def stop_live_mandate(x_quant_user_id:OwnerId,draft:EmergencyStop):
    return emergency_stop(x_quant_user_id,draft.account_id)


@router.post('/protection-change')
def write_protection_change(x_quant_user_id:OwnerId,draft:UserProtectionChange):
    return user_protection_change(x_quant_user_id,draft)


class TraderRename(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)
    name:Annotated[str,StringConstraints(strip_whitespace=True,min_length=1,max_length=100)]


@router.post('/trader-rename')
def write_trader_name(x_quant_user_id:OwnerId,draft:TraderRename):
    return rename_trader(x_quant_user_id,draft.account_id,draft.name)


class TraderRoleWrite(BaseModel):
    model_config=ConfigDict(extra='forbid')
    market_type:Literal['CRYPTO','US_EQUITY']='CRYPTO'
    account_id:int=Field(gt=0,le=2147483647)
    role:Literal['analysis','decision','news','reflection','research','approval']
    enabled:bool
    timeout_seconds:int=Field(ge=1,le=3600)
    memory_read_enabled:bool
    memory_write_enabled:bool


class ProfilePeriod(BaseModel):
    model_config=ConfigDict(extra='forbid')
    enabled:bool
    kline_count:int=Field(ge=1,le=200)


class ProfileTopFactors(BaseModel):
    model_config=ConfigDict(extra='forbid')
    period:Literal['3m','15m','1h','4h']
    forward_period:Literal['1h','4h','12h','24h']
    top_n:Literal[3,5,10]


class ProfileEvidence(BaseModel):
    model_config=ConfigDict(extra='forbid')
    enabled:bool
    max_kline_count:int=Field(ge=1,le=100)


class TraderProfileWrite(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)
    expected_revision:int=Field(ge=0)
    timeframes:dict[str,ProfilePeriod]
    data_points:list[str]=Field(min_length=1,max_length=64)
    role:Literal['analysis','decision']|None=None
    record_limits:dict[str,int]|None=None
    top_factors:ProfileTopFactors|None=None
    evidence:ProfileEvidence|None=None


@router.get('/market-profile')
def read_market_profile(x_quant_user_id:OwnerId,account_id:AccountId,role:Literal["analysis","decision"]|None=None):
    return read_profile(x_quant_user_id,account_id,role)


@router.post('/market-profile')
def write_market_profile(x_quant_user_id:OwnerId,draft:TraderProfileWrite):
    return save_profile(x_quant_user_id,draft.account_id,draft.expected_revision,
        {tf:values.model_dump() for tf,values in draft.timeframes.items()},draft.data_points,draft.role,draft.record_limits,
        draft.top_factors.model_dump() if draft.top_factors else None,draft.evidence.model_dump() if draft.evidence else None)


@router.post('/role-settings')
def write_role_settings(x_quant_user_id:OwnerId,draft:TraderRoleWrite):
    return save_role(x_quant_user_id,draft)

class ClassicSettingsWrite(BaseModel):
    model_config=ConfigDict(extra='forbid',allow_inf_nan=False)
    account_id:int=Field(gt=0,le=2147483647)
    price_threshold:float=Field(gt=0,le=10)
    trigger_interval:int=Field(ge=30,le=86400)
    scheduled_trigger_enabled:bool
    signal_pool_ids:list[Annotated[int,Field(gt=0)]]=Field(max_length=100)
    exchange:Source


@router.get('/overview')
def read_portfolio_overview(x_quant_user_id:OwnerId):
    return portfolio_overview(x_quant_user_id)


@router.post('/classic-settings')
def write_classic_settings(x_quant_user_id:OwnerId,draft:ClassicSettingsWrite):
    return save_classic_settings(x_quant_user_id,draft)

class ImportModelProfile(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)
    role:Literal['analysis','decision']
    model_id:int|None=Field(gt=0)
    expected_revision:int=Field(ge=0)


@router.post('/market-profile-import')
def write_profile_import(x_quant_user_id:OwnerId,draft:ImportModelProfile):
    return import_model_profile(x_quant_user_id,draft.account_id,draft.role,draft.model_id,draft.expected_revision)

class DashboardVisibility(BaseModel):
    model_config = ConfigDict(extra='forbid')
    account_id: int = Field(gt=0, le=2147483647)
    show_on_dashboard: bool


@router.post('/dashboard-visibility')
def dashboard_visibility(x_quant_user_id:OwnerId, draft:DashboardVisibility):
    return save_dashboard_visibility(x_quant_user_id,draft.account_id,draft.show_on_dashboard)


@router.get('/legacy-bridge-history')
def read_legacy_bridge_history(x_quant_user_id:OwnerId,account_id:AccountId,
                               offset:Annotated[int,Query(ge=0)]=0,limit:Annotated[int,Query(ge=1,le=100)]=50):
    from services.trading_account_views import legacy_bridge_history
    return legacy_bridge_history(x_quant_user_id,account_id,offset,limit)


@router.get('/account-deletion-dependencies')
def read_deletion_dependencies(x_quant_user_id:OwnerId,account_id:AccountId):
    return account_deletion_dependencies(x_quant_user_id,account_id)

class AccountDeletionWrite(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0,le=2147483647)
    expected_fingerprint:Annotated[str,StringConstraints(pattern=r'^[0-9a-f]{64}$')]


class AccountMemoryCleanupWrite(AccountDeletionWrite):
    request_id:UUID


class DeletionCleanupRetry(BaseModel):
    model_config=ConfigDict(extra='forbid')
    cleanup_id:Annotated[str,StringConstraints(pattern=r'^data[.]deletion[.]cleanup[.][0-9a-f-]{36}$')]


@router.post('/account-deletion-prepare')
def prepare_deletion(x_quant_user_id:OwnerId,draft:AccountMemoryCleanupWrite):
    from services.trader_deletion import prepare_account_memory_cleanup
    return prepare_account_memory_cleanup(x_quant_user_id,draft.account_id,draft.expected_fingerprint,str(draft.request_id))


@router.post('/account-deletion-confirm')
def confirm_deletion(x_quant_user_id:OwnerId,draft:AccountDeletionWrite):
    from services.trader_deletion import delete_confirmed_account
    return delete_confirmed_account(x_quant_user_id,draft.account_id,draft.expected_fingerprint)


@router.get('/account-deletion-receipts')
def deletion_receipts(x_quant_user_id:OwnerId):
    from services.trader_deletion import list_cleanup_receipts
    return list_cleanup_receipts(x_quant_user_id)


@router.post('/account-deletion-retry')
def retry_deletion_cleanup(x_quant_user_id:OwnerId,draft:DeletionCleanupRetry):
    import os
    from services.trader_deletion import finish_cleanup
    if os.getenv('QUANT_ACCOUNT_DELETION_ENABLED','false').lower()!='true':
        raise HTTPException(409,'ACCOUNT_DELETION_NOT_ENABLED')
    return finish_cleanup(x_quant_user_id,draft.cleanup_id)


@router.get('/classic-attribution')
def read_classic_attribution(x_quant_user_id:OwnerId,account_id:AccountId,source:Source,
                             days:Annotated[int,Query(ge=1,le=90)]=30,
                             outcome:Literal['all','wins','losses']='all'):
    return classic_decision_evidence(x_quant_user_id,account_id,source,days,outcome)


@router.get('/reflection-review')
def read_reflection_review(x_quant_user_id:OwnerId,account_id:AccountId,symbol:Symbol|None=None):
    from services.native_reflection import reflection_review
    return reflection_review(x_quant_user_id,account_id,symbol)


from services.native_reflection import FrozenRule
from services.experience_validation import ExperienceValidationService,validation_list
from database.connection import strategy_write_engine
from services.account_scope import require_owned_account


class ExperienceOrigin(BaseModel):
    model_config = ConfigDict(extra='forbid')
    bot_id: str = Field(min_length=1,max_length=128)
    thread_id: str = Field(min_length=1,max_length=128)


class ExperienceCreate(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0)
    rule:FrozenRule
    source_episode_id:UUID|None=None
    origin:ExperienceOrigin|None=None


class ExperienceTask(BaseModel):
    model_config=ConfigDict(extra='forbid')
    account_id:int=Field(gt=0)
    task_id:UUID


@router.get('/experience-validation')
def experience_validations(x_quant_user_id:OwnerId,account_id:AccountId):
    return validation_list(x_quant_user_id,account_id)


@router.post('/experience-validation')
def create_experience(request:ExperienceCreate,x_quant_user_id:OwnerId):
    try:
        with strategy_write_engine().begin() as connection:
            require_owned_account(request.account_id,x_quant_user_id,connection=connection)
            service=ExperienceValidationService()
            return service.summary(service.create(connection,account_id=request.account_id,rule=request.rule.model_dump(mode='json'),
                source_episode_id=str(request.source_episode_id) if request.source_episode_id else None,
                origin=request.origin.model_dump() if request.origin else None))
    except ValueError as error:
        raise HTTPException(409,str(error)) from error


@router.post('/experience-validation/run')
def run_experience(request:ExperienceTask,x_quant_user_id:OwnerId):
    try:
        with strategy_write_engine().begin() as connection:
            require_owned_account(request.account_id,x_quant_user_id,connection=connection)
            service=ExperienceValidationService()
            return service.summary(service.run(connection,account_id=request.account_id,task_id=str(request.task_id)))
    except ValueError as error:
        raise HTTPException(409,str(error)) from error


@router.post('/experience-validation/publish')
def publish_experience(request:ExperienceTask,x_quant_user_id:OwnerId):
    from services.quant_memory import _memory_write_engine,MemoryUnavailable
    try:
        with _memory_write_engine().begin() as connection:
            require_owned_account(request.account_id,x_quant_user_id,connection=connection)
            return ExperienceValidationService().stage_publish(connection,request.account_id,str(request.task_id))
    except MemoryUnavailable as error:
        raise HTTPException(503,str(error)) from error
    except ValueError as error:
        raise HTTPException(409,str(error)) from error
