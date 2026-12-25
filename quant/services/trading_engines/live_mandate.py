"""Existing mandate contract and local authorization evidence. No exchange writer."""

from datetime import datetime, timezone
from pydantic import ConfigDict, Field, field_validator
from sqlalchemy import text
from services.account_scope import require_owned_account
from services.strategy_schema import Strict, MatchSettings
from services.trading_approval import approved_evidence
from services.trading_risk_policy import configured_limits
from hashlib import sha256
from services.trading_execution_identity import _wallet
from typing import Literal
from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError
from services.evidence_hash import canonical_json,digest
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import canonical_identity,observe_positions
from services.trading_plans.position_kernel import decimal

class LiveLimits(Strict):
    # The mandate payload may still contain retired duplicate fields. Ignore
    # them at the transport boundary; runtime risk comes from trader limits.
    model_config = ConfigDict(extra='ignore', allow_inf_nan=False, strict=True)
    symbols: list[str] = Field(default_factory=lambda: ['BTC', 'ETH'], max_length=20)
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




def scope(connection,owner,account,*,lock=False,market_type='CRYPTO'):
    require_owned_account(account,owner,connection=connection,market_type=market_type)
    args={'owner':owner,'account':account}
    row=connection.execute(text("""
        SELECT a.id AS account_id,m.exchange,m.identity_binding_id,m.revision,m.policy_hash,
               b.canonical_identity_digest,b.status,b.engine_type
        FROM adaptive_live_mandates m JOIN accounts a ON a.id=m.account_id AND a.user_id=m.owner_id
        JOIN exchange_account_bindings b ON b.id=m.identity_binding_id AND b.account_id=m.account_id
          AND b.exchange=m.exchange AND b.environment='mainnet'
        WHERE a.id=:account AND a.user_id=:owner AND a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted
          AND b.status='ACTIVE' AND b.engine_type='FACTOR_DRIVEN'
    """+(' FOR UPDATE OF a,m,b' if lock else '')),args).mappings().one_or_none()
    if not row or row['exchange'] not in ('binance','hyperliquid'):
        raise ValueError('LIVE_CAPITAL_IDENTITY_BINDING_REQUIRED')
    wallet=_wallet(connection,row['exchange'],args,lock='FOR UPDATE' if lock else '')
    if wallet is None:
        raise ValueError('LIVE_CAPITAL_WALLET_REQUIRED')
    return dict(row),wallet


def verify(binding,wallet):
    venue=binding['exchange']
    canonical=canonical_identity(venue,wallet)
    fingerprint=sha256(f'{venue}:mainnet:{canonical}'.encode()).hexdigest()
    if fingerprint!=binding['canonical_identity_digest']:
        raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
    return fingerprint





class MandateWrite(Strict):
    account_id:int=Field(gt=0)
    expected_revision:int=Field(ge=0)
    exchange:Literal['binance','hyperliquid']
    enabled:bool
    authorization:Literal['AUTO_LIVE','SHADOW_ONLY']
    limits:LiveLimits


def _account(connection,owner,account):
    require_owned_account(account,owner,connection=connection,market_type=None)
    params={'owner':owner,'account':account}
    row=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,a.engine_type,a.market_type,s.values,
            cfg.value::jsonb->>'venue' AS configured_venue
        FROM accounts a LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        LEFT JOIN system_configs cfg ON cfg.key='equity.shadow.' || a.id::text
        WHERE a.id=:account AND a.user_id=:owner AND NOT a.is_deleted
        FOR UPDATE OF a
    """),params).mappings().one_or_none()
    if not row or row['engine_type']!='FACTOR_DRIVEN':
        raise HTTPException(409,'ADAPTIVE_ACCOUNT_REQUIRED')
    return row


def _audit(connection,owner,account,revision,exchange,enabled,policy_hash,at):
    connection.execute(text("""
        INSERT INTO system_configs(key,value) VALUES (:key,:value)
    """),{'key':f'adaptive.mandate.audit.{account}.{revision}',
          'value':canonical_json({'owner_id':owner,'enabled':enabled,'policy_hash':policy_hash,
                                  'exchange':exchange,'at':at})})


def save_mandate(owner,draft):
    from services.trading_engines.live_execution_gate import dispatch_enabled
    from services.trading_engines.live_risk_observation import _balance
    from services.trading_engines.live_executor import _owned
    account=draft.account_id
    params={'owner':owner,'account':account,'exchange':draft.exchange}
    if draft.enabled and (draft.authorization!='AUTO_LIVE' or not dispatch_enabled()):
        raise HTTPException(409,'EXPLICIT_AUTO_LIVE_AND_DEPLOYMENT_HANDOFF_REQUIRED')
    try:
        with trading_write_engine().begin() as connection:
            state=_account(connection,owner,account)
            equity=state['market_type']=='US_EQUITY'
            required=set(LiveLimits.model_fields)-({'symbols'} if equity else set())
            if required-draft.limits.model_fields_set:
                raise HTTPException(422,'LIVE_MANDATE_LIMITS_INCOMPLETE')
            # The actual equity scheduler/portfolio budget has not been wired
            # yet. Save the existing account configuration in SHADOW; never
            # change its mode before there is a working execution path.
            if equity and draft.enabled:
                raise ValueError('EQUITY_LIVE_DISPATCH_NOT_ENABLED')
            old=connection.execute(text("""
                SELECT * FROM adaptive_live_mandates WHERE account_id=:account AND owner_id=:owner FOR UPDATE
            """),params).mappings().one_or_none()
            revision=old['revision'] if old else 0
            if revision!=draft.expected_revision:
                raise ValueError('LIVE_MANDATE_REVISION_CONFLICT')
            limits=draft.limits.model_dump()
            if equity:
                if state['configured_venue']!=draft.exchange:
                    raise ValueError('EQUITY_ACCOUNT_CONFIGURATION_REQUIRED')
                # No duplicate authorization list; the saved strategy selects
                # its native instrument.
                limits['symbols']=[]
            else:
                settings=MatchSettings.model_validate(state['values'])
                if not limits['symbols'] or not set(limits['symbols'])<=set(settings.symbols):
                    raise ValueError('LIVE_SYMBOL_NOT_AUTHORIZED')
            if old and not draft.enabled and old['exchange']!=draft.exchange:
                raise ValueError('DISABLED_MANDATE_EXCHANGE_MUST_MATCH')
            if old and not draft.enabled:
                binding_id=old['identity_binding_id']
            else:
                wallet=_wallet(connection,draft.exchange,params,lock='FOR UPDATE')
                if wallet is None:
                    raise ValueError('LIVE_CAPITAL_WALLET_REQUIRED')
                canonical=canonical_identity(draft.exchange,wallet)
                fingerprint=sha256(f'{draft.exchange}:mainnet:{canonical}'.encode()).hexdigest()
                binding=connection.execute(text("""
                    SELECT id,write_enabled FROM exchange_account_bindings
                    WHERE account_id=:account AND exchange=:exchange AND environment='mainnet'
                      AND engine_type='FACTOR_DRIVEN' AND status='ACTIVE' AND canonical_identity_digest=:fingerprint
                    ORDER BY write_enabled DESC,verified_at DESC,id LIMIT 1 FOR UPDATE
                """),{**params,'fingerprint':fingerprint}).mappings().one_or_none()
                if not binding:
                    raise ValueError('LIVE_VERIFIED_BINDING_REQUIRED')
                binding_id=binding['id']
                if old and old['identity_binding_id']!=binding_id:
                    if connection.execute(text("""
                        SELECT EXISTS(SELECT 1 FROM adaptive_execution_journal WHERE account_id=:account
                          AND state IN ('PROTECTED','INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED'))
                    """),params).scalar_one():
                        raise ValueError('LIVE_IDENTITY_HAS_UNRESOLVED_POSITIONS')
                    connection.execute(text("UPDATE exchange_account_bindings SET write_enabled=FALSE WHERE id=:id"),
                        {'id':old['identity_binding_id']})
                if draft.enabled:
                    if state['is_active']!='true':
                        raise ValueError('LIVE_ACCOUNT_UNAVAILABLE')
                    # Keep the legacy writer conflict check. The unique index
                    # only protects registered identities, not older wallets.
                    others=connection.execute(text("""
                        SELECT DISTINCT a.id,a.user_id
                        FROM accounts a JOIN trader_exchange_bindings t ON t.account_id=a.id
                        JOIN exchange_connections c ON c.id=t.connection_id
                        WHERE a.id<>:account AND NOT a.is_deleted AND a.is_active='true'
                          AND a.engine_type='CONFIG_DRIVEN' AND t.role='execution'
                          AND c.exchange=:exchange AND c.is_active
                    """),params).mappings().all()
                    for other in others:
                        other_wallet=_wallet(connection,draft.exchange,{'account':other['id']},lock='FOR UPDATE')
                        if other_wallet is None or canonical_identity(draft.exchange,other_wallet)==canonical:
                            raise ValueError('LIVE_CAPITAL_IDENTITY_CLASSIC_CONFLICT_OR_UNVERIFIED')
                    balance=_balance(draft.exchange,wallet)
                    positions=observe_positions(draft.exchange,wallet)
                    if not balance['venue_capable'] or positions['status']!='available':
                        raise ValueError('LIVE_ACCOUNT_STATE_UNAVAILABLE')
                    journals=[dict(row) for row in connection.execute(text("""
                        SELECT id,strategy_version_id,state,payload FROM adaptive_execution_journal
                        WHERE account_id=:account FOR UPDATE
                    """),params).mappings()]
                    if any(j['state'] in ('INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED') for j in journals):
                        raise ValueError('LIVE_UNRESOLVED_ORDER')
                    for position in positions['items']:
                        roots=[j for j in journals if j['state']=='PROTECTED' and not j['payload'].get('parent_id')
                               and j['payload']['intent']['symbol']==position['symbol']]
                        if len(roots)!=1:
                            raise ValueError('LIVE_EXISTING_POSITION_NOT_OWNED')
                        root=_owned(journals,position,position['symbol'],roots[0]['strategy_version_id'])
                        if root['payload'].get('capital_identity_digest',fingerprint)!=fingerprint:
                            raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
                    connection.execute(text("""
                        UPDATE exchange_account_bindings SET write_enabled=TRUE WHERE id=:id
                    """),{'id':binding_id})
            stamp=datetime.now(timezone.utc).isoformat()
            policy_hash=digest(limits)
            connection.execute(text("""
                INSERT INTO adaptive_live_mandates
                  (account_id,owner_id,enabled,revision,exchange,identity_binding_id,limits,policy_hash,updated_at)
                VALUES (:account,:owner,:enabled,:revision,:exchange,:binding,CAST(:limits AS json),:hash,:at)
                ON CONFLICT(account_id) DO UPDATE SET enabled=EXCLUDED.enabled,revision=EXCLUDED.revision,
                    exchange=EXCLUDED.exchange,identity_binding_id=EXCLUDED.identity_binding_id,
                    limits=EXCLUDED.limits,policy_hash=EXCLUDED.policy_hash,updated_at=EXCLUDED.updated_at
            """),{**params,'enabled':draft.enabled,'revision':revision+1,'binding':binding_id,
                  'limits':canonical_json(limits),'hash':policy_hash,'at':stamp})
            if draft.enabled:
                if state['execution_mode']=='SHADOW' and connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM adaptive_trading_plans WHERE account_id=:account
                      AND execution_mode='SHADOW' AND state IN ('ENTRY_PENDING','PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING','RECONCILIATION_REQUIRED'))
                """),params).scalar_one():
                    raise ValueError('SHADOW_POSITION_PENDING')
                connection.execute(text("UPDATE accounts SET execution_mode='LIVE' WHERE id=:account"),params)
            elif state['execution_mode']=='LIVE' and not equity:
                wallet=_wallet(connection,draft.exchange,params)
                positions=observe_positions(draft.exchange,wallet)
                if positions['status']=='available' and not positions['items'] and not connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM adaptive_execution_journal WHERE account_id=:account
                      AND state IN ('PROTECTED','INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED'))
                """),params).scalar_one():
                    connection.execute(text("UPDATE accounts SET execution_mode='SHADOW' WHERE id=:account"),params)
            _audit(connection,owner,account,revision+1,draft.exchange,draft.enabled,policy_hash,stamp)
        return {'account_id':account,'revision':revision+1,'enabled':draft.enabled,'orders_authorized':False}
    except (ValueError,IntegrityError) as exc:
        raise HTTPException(409,'LIVE_MANDATE_CONFLICT' if isinstance(exc,IntegrityError) else str(exc)) from None


def emergency_stop(owner,account):
    with trading_write_engine().begin() as connection:
        _account(connection,owner,account)
        stamp=datetime.now(timezone.utc).isoformat()
        saved=connection.execute(text("""
            UPDATE adaptive_live_mandates SET enabled=FALSE,revision=revision+1,updated_at=:at
            WHERE account_id=:account AND owner_id=:owner
            RETURNING revision,exchange,policy_hash
        """),{'account':account,'owner':owner,'at':stamp}).mappings().one_or_none()
        if saved:
            _audit(connection,owner,account,saved['revision'],saved['exchange'],False,saved['policy_hash'],stamp)
    return {'new_orders_stopped':True,'existing_protection_retained':True,'positions_liquidated':False}
