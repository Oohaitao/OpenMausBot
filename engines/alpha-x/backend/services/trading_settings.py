"""Write the Alpha-X trader's existing limit settings within one transaction."""
import json
import os
from functools import cache

from fastapi import HTTPException
from sqlalchemy import create_engine, text
from database.connection import source_pool_options

from services.account_scope import require_owned_account
from services.trading_risk_policy import RiskLimits


@cache
def trading_write_engine():
    url = os.environ.get('QUANT_TRADING_WRITE_DATABASE_URL', '').strip()
    if not url:
        raise HTTPException(503, 'Trading configuration writer not configured')
    return create_engine(url, pool_pre_ping=True, connect_args={'connect_timeout': 5}, hide_parameters=True, **source_pool_options())


def save_risk_limits(owner, account_id, limits, market_type='CRYPTO'):
    scope = {'account': account_id, 'owner': owner, 'key': f'agent_risk.{account_id}'}
    with trading_write_engine().begin() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=market_type)
        locked = connection.execute(text('''
            SELECT id FROM accounts WHERE id = :account AND user_id = :owner AND NOT is_deleted FOR UPDATE
        '''), scope).scalar_one_or_none()
        if locked is None:
            raise HTTPException(404, 'Account not found')
        previous = connection.execute(text('SELECT value FROM system_configs WHERE key = :key FOR UPDATE'),
                                      scope).scalar_one_or_none()
        values = limits.model_dump()
        if previous and 'position_portion_tolerance' not in limits.model_fields_set:
            stored = json.loads(previous)
            if 'position_portion_tolerance' in stored:
                values['position_portion_tolerance'] = stored['position_portion_tolerance']
                limits = RiskLimits.model_validate(values)
        connection.execute(text('''
            INSERT INTO system_configs (key, value) VALUES (:key, :value)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
        '''), {**scope, 'value': json.dumps(limits.model_dump(exclude={'max_leverage'}))})
        connection.execute(text('''
            UPDATE accounts SET max_leverage = :leverage, updated_at = CURRENT_TIMESTAMP
            WHERE id = :account
        '''), {**scope, 'leverage': limits.max_leverage})
    return {'limits': limits.model_dump()}
