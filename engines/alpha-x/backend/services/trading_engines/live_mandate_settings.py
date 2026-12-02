"""Native owner-only mandate configuration and original emergency stop.

Configuration is separate from dispatch. Saving a disabled mandate lets
Shadow admission use its explicit drawdown limit without authorizing orders.
"""
from datetime import datetime,timezone
from hashlib import sha256
from typing import Literal

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json,digest
from services.strategy_schema import Strict,MatchSettings
from services.trading_engines.live_mandate import LiveLimits
from services.trading_execution_identity import _wallet
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import canonical_identity,observe_positions
from services.trading_plans.position_kernel import decimal


class MandateWrite(Strict):
    account_id:int=Field(gt=0)
    expected_revision:int=Field(ge=0)
    exchange:Literal['binance','hyperliquid']
    enabled:bool
    authorization:Literal['AUTO_LIVE','SHADOW_ONLY']
    limits:LiveLimits


def _account(connection,owner,account):
    require_owned_account(account,owner,connection=connection)
    params={'owner':owner,'account':account}
    row=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,a.engine_type,s.values
        FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner AND NOT a.is_deleted
        FOR UPDATE OF a,s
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
    if set(LiveLimits.model_fields)-draft.limits.model_fields_set:
        raise HTTPException(422,'LIVE_MANDATE_LIMITS_INCOMPLETE')
    if draft.enabled and (draft.authorization!='AUTO_LIVE' or not dispatch_enabled()):
        raise HTTPException(409,'EXPLICIT_AUTO_LIVE_AND_DEPLOYMENT_HANDOFF_REQUIRED')
    try:
        with trading_write_engine().begin() as connection:
            state=_account(connection,owner,account)
            old=connection.execute(text("""
                SELECT * FROM adaptive_live_mandates WHERE account_id=:account AND owner_id=:owner FOR UPDATE
            """),params).mappings().one_or_none()
            revision=old['revision'] if old else 0
            if revision!=draft.expected_revision:
                raise ValueError('LIVE_MANDATE_REVISION_CONFLICT')
            settings=MatchSettings.model_validate(state['values'])
            limits=draft.limits.model_dump()
            if not set(limits['symbols'])<=set(settings.symbols):
                raise ValueError('LIVE_SYMBOL_NOT_AUTHORIZED')
            if old and old['exchange']!=draft.exchange:
                raise ValueError('LIVE_MANDATE_EXCHANGE_CHANGE_REQUIRES_HANDOFF')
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
                    raise ValueError('LIVE_IDENTITY_CHANGE_REQUIRES_HANDOFF')
                if draft.enabled:
                    if state['execution_mode']!='LIVE' or state['is_active']!='true':
                        raise ValueError('LIVE_ACCOUNT_MODE_REQUIRED')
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
                        if root['payload'].get('capital_identity_digest')!=fingerprint:
                            raise ValueError('LIVE_HISTORICAL_BINDING_UNCONFIRMED')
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
                    limits=EXCLUDED.limits,policy_hash=EXCLUDED.policy_hash,updated_at=EXCLUDED.updated_at
            """),{**params,'enabled':draft.enabled,'revision':revision+1,'binding':binding_id,
                  'limits':canonical_json(limits),'hash':policy_hash,'at':stamp})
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
