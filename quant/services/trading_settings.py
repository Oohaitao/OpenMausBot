"""Read and write the per-account risk settings used by investment mandates."""
import os
import json
from functools import cache

from fastapi import HTTPException
from sqlalchemy import create_engine, text
from database.connection import read_engine, source_pool_options

from services.account_scope import require_owned_account
from services.trading_risk_policy import RISK_BASIS, RiskConfigurationError, RiskLimits, configured_limits, stored_fields


@cache
def trading_write_engine():
    url = os.environ.get('QUANT_TRADING_WRITE_DATABASE_URL', '').strip()
    if not url:
        raise HTTPException(503, 'Trading configuration writer not configured')
    return create_engine(url, pool_pre_ping=True, connect_args={'connect_timeout': 5}, hide_parameters=True, **source_pool_options())


def read_risk_settings(owner, account_id, market_type):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=market_type)
        saved = connection.execute(text("""
            SELECT a.max_leverage, a.engine_type,
                   (SELECT e.exchange FROM trader_exchange_bindings t
                    JOIN exchange_connections e ON e.id=t.connection_id AND e.user_id=a.user_id
                    WHERE t.account_id=a.id AND t.role='execution' AND e.environment='mainnet' AND e.is_active
                    ORDER BY e.id LIMIT 1) AS exchange
            FROM accounts a WHERE a.id=:account
        """), {'account': account_id}).mappings().one()
        venue = saved.exchange
        result = {'engine_type': saved.engine_type, 'risk_source': venue, 'mandate': None}
        try:
            result['limits'] = configured_limits(connection, account_id).model_dump()
        except RiskConfigurationError as error:
            result.update(limits=None, risk_error=str(error))
            if str(error) == "ACCOUNT_RISK_INVALID":
                # A partial row may seed the editor only. It is never a trading policy.
                try:
                    raw = stored_fields(connection, account_id)
                    result['saved_fields'] = {key: raw[key] for key in RiskLimits.model_fields
                                              if type(raw.get(key)) in (int, float) and 0 < raw[key] < float('inf')}
                except RiskConfigurationError:
                    pass
        return result


def save_risk_limits(owner, account_id, limits, market_type='CRYPTO'):
    scope = {'account': account_id, 'owner': owner, 'key': f'agent_risk.{account_id}'}
    with trading_write_engine().begin() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=market_type)
        # Do not mutate the account record or change the exchange's current leverage.
        # Full replacements only. Partial payloads must never reset omitted risk settings.
        limits = RiskLimits.model_validate(limits.model_dump(exclude_unset=True))
        connection.execute(text('''
            INSERT INTO system_configs (key, value) VALUES (:key, :value)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
        '''), {**scope, 'value': json.dumps(dict(basis=RISK_BASIS, **limits.model_dump()))})
        try:
            persisted = configured_limits(connection, account_id)
        except RiskConfigurationError as error:
            raise HTTPException(409, str(error)) from None
        if persisted != limits:
            raise HTTPException(409, 'ACCOUNT_RISK_SAVE_MISMATCH')
    return {'limits': persisted.model_dump()}
