"""OpenMausBot Quant connection settings and owned execution wallet bindings."""
import json
from datetime import datetime, timezone
from typing import Literal

from eth_account import Account as EthereumAccount
from eth_utils import is_address
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import existing_cipher

AccountNumber = Field(gt=0, le=2147483647)


class ConnectionSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int | None = Field(default=None, gt=0, le=2147483647)
    name: str = Field(min_length=1, max_length=100)
    exchange: Literal['hyperliquid', 'binance']
    environment: Literal['mainnet'] = 'mainnet'
    max_leverage: int = Field(ge=1, le=125)
    default_leverage: int = Field(ge=1, le=125)
    master_wallet_address: str | None = Field(default=None, max_length=100)
    private_key: SecretStr | None = Field(default=None, min_length=1, max_length=500)
    api_key: SecretStr | None = Field(default=None, min_length=1, max_length=500)
    secret_key: SecretStr | None = Field(default=None, min_length=1, max_length=500)

    @model_validator(mode='after')
    def validate_venue_limits(self):
        if self.default_leverage > self.max_leverage or self.exchange == 'hyperliquid' and self.max_leverage > 50:
            raise ValueError('CONNECTION_LEVERAGE_INVALID')
        if self.exchange == 'binance' and (self.master_wallet_address or self.private_key):
            raise ValueError('CONNECTION_CREDENTIALS_VENUE_MISMATCH')
        if self.exchange == 'hyperliquid' and (self.api_key or self.secret_key):
            raise ValueError('CONNECTION_CREDENTIALS_VENUE_MISMATCH')
        return self


class ConnectionLink(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int = AccountNumber
    account_id: int = AccountNumber
    bind: bool


class ConnectionRemove(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: int = AccountNumber


def _owned_connection(connection, owner, identifier):
    record = connection.execute(text('''
        SELECT c.id, c.exchange, c.environment, c.credential_encrypted, c.credential_masked,
            c.max_leverage, c.default_leverage
        FROM exchange_connections c JOIN users u ON u.id = c.user_id
        WHERE c.id = :id AND c.user_id = :owner AND c.is_active AND u.is_active = 'true'
        FOR UPDATE OF c
    '''), {'id': identifier, 'owner': owner}).mappings().one_or_none()
    if record is None:
        raise HTTPException(404, 'Exchange connection not found')
    return dict(record)


def _credentials(draft, existing):
    payload = json.loads(existing['credential_encrypted']) if existing else {}
    masked = existing['credential_masked'] if existing else None
    cipher = None
    if draft.private_key or draft.api_key or draft.secret_key:
        try:
            cipher = existing_cipher()
        except (KeyError, OSError, ValueError):
            raise HTTPException(503, 'Exchange credential storage unavailable') from None
    if draft.exchange == 'hyperliquid':
        if draft.private_key:
            plain = draft.private_key.get_secret_value().strip()
            try:
                payload['wallet_address'] = EthereumAccount.from_key(plain).address
            except (TypeError, ValueError):
                raise HTTPException(422, 'Invalid Hyperliquid private key') from None
            payload['private_key'] = cipher.encrypt(plain.encode()).decode()
            payload.pop('agent_valid_until', None)
        if not payload.get('private_key'):
            raise HTTPException(422, 'Hyperliquid private key is required')
        if 'master_wallet_address' in draft.model_fields_set:
            address = draft.master_wallet_address.strip() if draft.master_wallet_address else None
            if address and not is_address(address):
                raise HTTPException(422, 'Invalid Hyperliquid master wallet address')
            if payload.get('master_wallet_address') != address:
                payload.pop('agent_valid_until', None)
            payload['master_wallet_address'] = address
        master = payload.get('master_wallet_address')
        payload['key_type'] = 'agent_key' if master else 'private_key'
        masked = master or payload['wallet_address']
    else:
        for key in ('api_key', 'secret_key'):
            supplied = getattr(draft, key)
            if supplied:
                plain = supplied.get_secret_value().strip()
                if not plain:
                    raise HTTPException(422, 'Binance credential cannot be empty')
                payload[key] = cipher.encrypt(plain.encode()).decode()
                if key == 'api_key':
                    masked = f'{plain[:4]}…{plain[-4:]}' if len(plain) > 10 else '••••••••'
        if not payload.get('api_key') or not payload.get('secret_key'):
            raise HTTPException(422, 'Binance API Key and Secret Key are required')
    return payload, masked


def _sync_wallet(connection, record, account_id):
    wallet = json.loads(record['credential_encrypted'])
    parameters = {'account': account_id, 'environment': record['environment'],
                  'max': record['max_leverage'], 'default': record['default_leverage']}
    if record['exchange'] == 'hyperliquid':
        valid_until = wallet.get('agent_valid_until')
        if valid_until:
            valid_until = datetime.fromisoformat(valid_until)
            if valid_until.tzinfo is not None:
                valid_until = valid_until.astimezone(timezone.utc).replace(tzinfo=None)
        connection.execute(text('''
            INSERT INTO hyperliquid_wallets (account_id, environment, private_key_encrypted, wallet_address,
                max_leverage, default_leverage, key_type, master_wallet_address, agent_valid_until, is_active)
            VALUES (:account, :environment, :private_key, :wallet_address, :max, :default, :key_type,
                :master_wallet_address, :valid_until, 'true')
            ON CONFLICT (account_id, environment) DO UPDATE SET private_key_encrypted = EXCLUDED.private_key_encrypted,
                wallet_address = EXCLUDED.wallet_address, max_leverage = EXCLUDED.max_leverage,
                default_leverage = EXCLUDED.default_leverage, key_type = EXCLUDED.key_type,
                master_wallet_address = EXCLUDED.master_wallet_address, agent_valid_until = EXCLUDED.agent_valid_until,
                is_active = 'true', updated_at = CURRENT_TIMESTAMP
        '''), {**parameters, 'private_key': wallet['private_key'], 'wallet_address': wallet['wallet_address'],
               'key_type': wallet.get('key_type', 'private_key'), 'master_wallet_address': wallet.get('master_wallet_address'),
               'valid_until': valid_until})
    else:
        connection.execute(text('''
            INSERT INTO binance_wallets (account_id, environment, api_key_encrypted, secret_key_encrypted,
                max_leverage, default_leverage, is_active)
            VALUES (:account, :environment, :api_key, :secret_key, :max, :default, 'true')
            ON CONFLICT (account_id, environment) DO UPDATE SET api_key_encrypted = EXCLUDED.api_key_encrypted,
                secret_key_encrypted = EXCLUDED.secret_key_encrypted, max_leverage = EXCLUDED.max_leverage,
                default_leverage = EXCLUDED.default_leverage, is_active = 'true', updated_at = CURRENT_TIMESTAMP
        '''), {**parameters, 'api_key': wallet['api_key'], 'secret_key': wallet['secret_key']})


def _require_wallet_rebind_allowed(connection, account_id, exchange, environment):
    # A disabled mandate can retain its writer identity to protect open positions.
    reserved = connection.execute(text('''
        SELECT EXISTS (
            SELECT FROM exchange_account_bindings b
            WHERE b.account_id = :account AND b.exchange = :exchange AND b.environment = :environment
                AND b.status = 'ACTIVE' AND b.write_enabled
        )
    '''), {'account': account_id, 'exchange': exchange, 'environment': environment}).scalar_one()
    if reserved:
        raise HTTPException(409, 'The existing execution identity still owns write authorization')


def save_connection(owner, draft):
    with trading_write_engine().begin() as connection:
        active = connection.execute(text("SELECT id FROM users WHERE id = :owner AND is_active = 'true'"),
                                    {'owner': owner}).scalar_one_or_none()
        if active is None:
            raise HTTPException(404, 'Trader identity not found')
        saved = _owned_connection(connection, owner, draft.id) if draft.id else None
        if saved and (saved['exchange'] != draft.exchange or saved['environment'] != draft.environment):
            raise HTTPException(422, 'Exchange and environment cannot be changed')
        credentials, masked = _credentials(draft, saved)
        values = {'owner': owner, 'id': draft.id, 'name': draft.name, 'exchange': draft.exchange,
                  'environment': draft.environment, 'max_leverage': draft.max_leverage,
                  'default_leverage': draft.default_leverage, 'credential_encrypted': json.dumps(credentials),
                  'credential_masked': masked}
        if saved:
            identifier = draft.id
            links = connection.execute(text('''
                SELECT a.id FROM trader_exchange_bindings b JOIN accounts a ON a.id = b.account_id
                WHERE b.connection_id = :id AND b.role = 'execution' AND a.user_id = :owner AND NOT a.is_deleted
                ORDER BY a.id FOR UPDATE OF a
            '''), values).scalars().all()
            if credentials != json.loads(saved['credential_encrypted']):
                for account_id in links:
                    _require_wallet_rebind_allowed(connection, account_id, draft.exchange, draft.environment)
            connection.execute(text('''
                UPDATE exchange_connections SET name = :name, credential_encrypted = :credential_encrypted,
                    credential_masked = :credential_masked, max_leverage = :max_leverage,
                    default_leverage = :default_leverage, updated_at = CURRENT_TIMESTAMP WHERE id = :id
            '''), values)
            for account_id in links:
                _sync_wallet(connection, values, account_id)
        else:
            identifier = connection.execute(text('''
                INSERT INTO exchange_connections (user_id, name, exchange, environment, credential_encrypted,
                    credential_masked, max_leverage, default_leverage, is_active)
                VALUES (:owner, :name, :exchange, :environment, :credential_encrypted,
                    :credential_masked, :max_leverage, :default_leverage, true)
                RETURNING id
            '''), values).scalar_one()
    return {'id': identifier}


def link_connection(owner, request):
    scope = {'id': request.id, 'account': request.account_id, 'owner': owner}
    with trading_write_engine().begin() as connection:
        record = _owned_connection(connection, owner, request.id)
        require_owned_account(request.account_id, owner, connection=connection, market_type=None)
        locked = connection.execute(text('''
            SELECT id FROM accounts WHERE id = :account AND user_id = :owner AND NOT is_deleted FOR UPDATE
        '''), scope).scalar_one_or_none()
        if locked is None:
            raise HTTPException(404, 'Account not found')
        scope.update(exchange=record['exchange'], environment=record['environment'])
        existing = connection.execute(text('''
            SELECT EXISTS (
                SELECT FROM trader_exchange_bindings WHERE account_id = :account AND connection_id = :id
                    AND role = 'execution'
            )
        '''), scope).scalar_one()
        if existing == request.bind:
            return {'id': request.id, 'account_id': request.account_id, 'bound': request.bind}
        _require_wallet_rebind_allowed(connection, request.account_id, record['exchange'], record['environment'])
        if request.bind:
            conflict = connection.execute(text('''
                SELECT EXISTS (
                    SELECT FROM trader_exchange_bindings b JOIN exchange_connections e ON e.id = b.connection_id
                    WHERE b.account_id = :account AND b.connection_id <> :id
                        AND e.exchange = :exchange AND e.environment = :environment
                )
            '''), scope).scalar_one()
            if conflict:
                raise HTTPException(409, 'Unbind the existing connection for this exchange first')
            connection.execute(text('''
                INSERT INTO trader_exchange_bindings (account_id, connection_id, role)
                VALUES (:account, :id, 'execution')
                ON CONFLICT (account_id, connection_id, role) DO NOTHING
            '''), scope)
            _sync_wallet(connection, record, request.account_id)
        else:
            removed = connection.execute(text('''
                DELETE FROM trader_exchange_bindings WHERE account_id = :account AND connection_id = :id
                    AND role = 'execution' RETURNING id
            '''), scope).scalar_one_or_none()
            if removed is not None:
                table = 'hyperliquid_wallets' if record['exchange'] == 'hyperliquid' else 'binance_wallets'
                connection.execute(text(f'''
                    UPDATE {table} SET is_active = 'false', updated_at = CURRENT_TIMESTAMP
                    WHERE account_id = :account AND environment = :environment
                '''), scope)
    return {'id': request.id, 'account_id': request.account_id, 'bound': request.bind}


def remove_connection(owner, request):
    scope = {'id': request.id, 'owner': owner}
    with trading_write_engine().begin() as connection:
        record = _owned_connection(connection, owner, request.id)
        used = connection.execute(text('''
            SELECT EXISTS (
                SELECT FROM trader_exchange_bindings b JOIN accounts a ON a.id = b.account_id
                WHERE b.connection_id = :id AND NOT a.is_deleted
            )
        '''), scope).scalar_one()
        if used:
            raise HTTPException(409, 'Unbind the connection from active traders first')
        legacy = json.loads(record['credential_encrypted']).get('_legacy_wallet')
        if legacy:
            exchange, _, wallet_id = legacy.partition(':')
            if exchange == record['exchange'] and wallet_id.isdecimal():
                table = 'hyperliquid_wallets' if exchange == 'hyperliquid' else 'binance_wallets'
                legacy_scope = {**scope, 'wallet': int(wallet_id), 'exchange': exchange,
                                'environment': record['environment']}
                account_id = connection.execute(text(f'''
                    SELECT a.id FROM {table} w JOIN accounts a ON a.id = w.account_id
                    WHERE w.id = :wallet AND a.user_id = :owner FOR UPDATE OF a
                '''), legacy_scope).scalar_one_or_none()
                if account_id is not None:
                    connection.execute(text(f'''
                        DELETE FROM {table} w WHERE w.id = :wallet AND w.account_id = :account
                            AND w.environment = :environment AND w.is_active = 'false'
                            AND NOT EXISTS (
                                SELECT FROM trader_exchange_bindings b JOIN exchange_connections e ON e.id = b.connection_id
                                WHERE b.account_id = :account AND b.connection_id <> :id
                                    AND e.exchange = :exchange AND e.environment = :environment
                            )
                    '''), {**legacy_scope, 'account': account_id})
        connection.execute(text('DELETE FROM trader_exchange_bindings WHERE connection_id = :id'), scope)
        connection.execute(text('DELETE FROM exchange_connections WHERE id = :id AND user_id = :owner'), scope)
    return {'id': request.id, 'deleted': True}
