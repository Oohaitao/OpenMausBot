"""Existing mandate contract and local authorization evidence. No exchange writer."""
from datetime import datetime, timezone

from pydantic import ConfigDict, Field, field_validator
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.evidence_hash import digest
from services.strategy_schema import Strict, MatchSettings
from services.trading_approval import approved_evidence
from services.trading_risk_policy import configured_limits

class LiveLimits(Strict):
    # The mandate payload may still contain retired duplicate fields. Ignore
    # them at the transport boundary; runtime risk comes from trader limits.
    model_config = ConfigDict(extra='ignore', allow_inf_nan=False, strict=True)
    symbols: list[str] = Field(default_factory=lambda: ['BTC', 'ETH'], min_length=1, max_length=20)
    max_trade_risk: float = Field(default=.005, gt=0, le=.05)
    max_daily_loss: float = Field(default=.02, gt=0, le=.2)
    max_drawdown: float = Field(default=.1, gt=0, le=.5)
    max_slippage: float = Field(default=.002, gt=0, le=.02)
    max_positions: int = Field(default=2, ge=1, le=20)
    max_orders_per_hour: int = Field(default=4, ge=1, le=100)
    max_consecutive_losses: int = Field(default=3, ge=1, le=20)
    cooldown_seconds: int = Field(default=3600, ge=0, le=86400)

    @field_validator('symbols')
    @classmethod
    def validate_symbols(cls, values):
        import re
        result = list(dict.fromkeys(v.strip().upper() for v in values))
        if any(not re.fullmatch(r'[A-Z0-9]{1,20}', v) for v in result):
            raise ValueError('LIVE_SYMBOL_INVALID')
        return result



def authorization_evidence(connection, owner, account):
    require_owned_account(account,owner,connection=connection)
    scope={'owner':owner,'account':account}
    saved=connection.execute(text("""
        SELECT a.engine_type,a.execution_mode,a.is_active,a.max_leverage,s.values,s.revision,
            m.enabled,m.revision AS mandate_revision,m.exchange,m.limits,m.policy_hash,
            b.id AS binding_id,b.status AS binding_status,b.write_enabled,b.engine_type AS binding_engine,
            b.verified_at
        FROM accounts a LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        LEFT JOIN exchange_account_bindings b ON b.id=m.identity_binding_id AND b.account_id=a.id
            AND b.exchange=m.exchange AND b.environment='mainnet'
        WHERE a.id=:account AND a.user_id=:owner AND NOT a.is_deleted
    """),scope).mappings().one()
    reasons=[]
    if saved['engine_type']!='FACTOR_DRIVEN' or saved['is_active']!='true':
        reasons.append('LIVE_ACCOUNT_UNAVAILABLE')
    if saved['execution_mode']!='LIVE':
        reasons.append('LIVE_ACCOUNT_MODE_REQUIRED')
    if saved['mandate_revision'] is None or saved['enabled'] is not True:
        reasons.append('LIVE_MANDATE_REQUIRED')
    if not saved['limits'] or digest(saved['limits'])!=saved['policy_hash']:
        reasons.append('LIVE_MANDATE_POLICY_HASH_INVALID')
        mandate=None
    else:
        try:
            # Do not silently fill missing capital limits in a saved mandate.
            missing=set(LiveLimits.model_fields)-set(saved['limits'])
            if missing:
                raise ValueError('LIVE_MANDATE_LIMITS_INCOMPLETE')
            mandate=LiveLimits.model_validate(saved['limits'])
        except ValueError:
            mandate=None
            reasons.append('LIVE_MANDATE_LIMITS_INVALID')
    if (not saved['binding_id'] or saved['binding_status']!='ACTIVE'
            or saved['write_enabled'] is not True or saved['binding_engine']!='FACTOR_DRIVEN'
            or not saved['verified_at']):
        reasons.append('LIVE_IDENTITY_NOT_OWNED')
    settings=None
    if saved['values']:
        try:
            settings=MatchSettings.model_validate(saved['values'])
        except ValueError:
            reasons.append('LIVE_ACCOUNT_CONFIGURATION_UNSUPPORTED')
    if not settings:
        reasons.append('ADAPTIVE_ACCOUNT_CONFIGURATION_REQUIRED')
    elif saved['values'].get('execution_exchange') not in (None,saved['exchange']):
        reasons.append('LIVE_EXECUTION_EXCHANGE_CHANGED')
    symbols=sorted(set(settings.symbols)&set(mandate.symbols)) if settings and mandate else []
    # MatchSettings.execution_mode is the original matching mode (SHADOW).
    # Capital execution mode belongs to accounts.execution_mode, checked above.
    if not symbols:
        reasons.append('LIVE_SYMBOL_NOT_AUTHORIZED')
    unresolved=connection.execute(text("""
        SELECT count(*) FROM adaptive_execution_journal WHERE account_id=:account
          AND state IN ('INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED')
    """),scope).scalar_one()
    if unresolved:
        reasons.append('LIVE_UNRESOLVED_ORDER')
    versions=[]
    if settings and saved['exchange'] in ('binance','hyperliquid') and saved['engine_type']=='FACTOR_DRIVEN':
        risk_hash=digest(configured_limits(connection,account,saved['exchange'],saved['max_leverage']).model_dump())
        rows=connection.execute(text("""
            SELECT d.strategy_version_id,d.state,d.evidence
            FROM adaptive_execution_admissions d JOIN adaptive_strategy_versions v ON v.id=d.strategy_version_id
            WHERE d.account_id=:account AND v.owner_id=:owner AND v.deleted_at IS NULL
            ORDER BY d.strategy_version_id
        """),scope).mappings()
        for admission in rows:
            proof=approved_evidence(connection,owner,account,admission['strategy_version_id'])
            blockers=list(proof['blockers'])
            if admission['state']!='LIVE_ELIGIBLE':
                blockers.append('LIVE_SHADOW_GATE_FAILED')
            if (proof['report'] or {}).get('risk_policy_version')!=risk_hash:
                blockers.append('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
            if (admission['evidence'].get('evaluation_id')!=proof['evaluation_id']
                    or admission['evidence'].get('approval_review_id')!=proof['review_id']
                    or admission['evidence'].get('risk_policy_version')!=risk_hash):
                blockers.append('LIVE_ADMISSION_EVIDENCE_CHANGED')
            versions.append({'strategy_version_id':admission['strategy_version_id'],
                'blockers':sorted(set(blockers))})
    if not any(not version['blockers'] for version in versions):
        reasons.append('LIVE_APPROVED_ADMISSION_REQUIRED')
    return {'scope':'LOCAL_EVIDENCE_ONLY','local_blockers':sorted(set(reasons)),
            'authorized_symbols':symbols,'unresolved_orders':unresolved,'versions':versions,
            'checked_at':datetime.now(timezone.utc).isoformat(),'orders_authorized':False,
            'remaining_gates':['AUTHENTICATED_CAPITAL_IDENTITY','NATIVE_LIVE_RISK_PROOF','LIVE_EXECUTION_HANDOFF_AND_RUNTIME_ACCEPTANCE_REQUIRED']}
