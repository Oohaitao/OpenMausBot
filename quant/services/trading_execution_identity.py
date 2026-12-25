"""Record the OpenMausBot Quant capital identity obtained from an authenticated venue read."""
from datetime import datetime, timezone
from hashlib import sha256
from uuid import uuid4

from cryptography.fernet import InvalidToken
from fastapi import HTTPException
from requests.exceptions import RequestException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import canonical_identity


def _wallet(connection, exchange, scope, lock=''):
    if exchange == 'hyperliquid':
        select = 'private_key_encrypted, wallet_address, master_wallet_address'
        table = 'hyperliquid_wallets'
    else:
        select = 'api_key_encrypted, secret_key_encrypted'
        table = 'binance_wallets'
    record = connection.execute(text(f'''
        SELECT {select} FROM {table}
        WHERE account_id = :account AND environment = 'mainnet' AND is_active = 'true' {lock}
    '''), scope).mappings().one_or_none()
    return dict(record) if record is not None else None


def verify_identity(owner, account_id, exchange):
    scope = {'account': account_id, 'owner': owner, 'exchange': exchange}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=None)
        wallet = _wallet(connection, exchange, scope)
    if wallet is None:
        raise HTTPException(409, 'Exchange wallet is not configured')
    try:
        canonical = canonical_identity(exchange, wallet)
    except (RequestException, InvalidToken, KeyError, OSError, TypeError, ValueError):
        raise HTTPException(502, 'Exchange execution identity could not be verified') from None
    fingerprint = sha256(f'{exchange}:mainnet:{canonical}'.encode()).hexdigest()
    timestamp = datetime.now(timezone.utc).isoformat()
    with trading_write_engine().begin() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=None)
        engine = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id = :account AND user_id = :owner
                AND NOT is_deleted AND is_active = 'true' FOR UPDATE
        '''), scope).scalar_one_or_none()
        if engine is None:
            raise HTTPException(404, 'Active trading account not found')
        if _wallet(connection, exchange, scope, lock='FOR UPDATE') != wallet:
            raise HTTPException(409, 'Exchange wallet changed during verification')
        parameters = {**scope, 'verified': timestamp, 'digest': fingerprint, 'engine': engine}
        identifier = connection.execute(text('''
            SELECT id FROM exchange_account_bindings
            WHERE account_id = :account AND exchange = :exchange AND environment = 'mainnet'
                AND canonical_identity_digest = :digest AND status = 'ACTIVE'
            ORDER BY write_enabled DESC, verified_at DESC, id LIMIT 1 FOR UPDATE
        '''), parameters).scalar_one_or_none()
        if identifier:
            connection.execute(text('''
                UPDATE exchange_account_bindings SET verified_at = :verified WHERE id = :id
            '''), {**parameters, 'id': identifier})
        else:
            identifier = str(uuid4())
            connection.execute(text('''
                INSERT INTO exchange_account_bindings (id, account_id, exchange, environment, engine_type,
                    canonical_identity_digest, verified_at, write_enabled, status)
                VALUES (:id, :account, :exchange, 'mainnet', :engine, :digest, :verified, false, 'ACTIVE')
            '''), {**parameters, 'id': identifier})
        connection.execute(text('''
            UPDATE exchange_account_bindings SET status = 'SUPERSEDED'
            WHERE account_id = :account AND exchange = :exchange AND environment = 'mainnet'
                AND id <> :id AND NOT write_enabled AND status = 'ACTIVE'
        '''), {**parameters, 'id': identifier})
    return {'id': identifier, 'verified_at': timestamp}
