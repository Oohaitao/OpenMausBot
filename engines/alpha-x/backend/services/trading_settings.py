"""Write the Alpha-X trader's existing limit settings within one transaction."""
import json
import os
from functools import cache

from fastapi import HTTPException
from sqlalchemy import create_engine, text
from database.connection import read_engine, source_pool_options

from services.account_scope import require_owned_account
from services.trading_risk_policy import RiskLimits, configured_limits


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
            SELECT a.max_leverage, a.engine_type, m.exchange, m.revision, m.enabled, m.limits,
                   cfg.value::jsonb->>'venue' AS configured_venue
            FROM accounts a LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
            LEFT JOIN system_configs cfg ON a.market_type='US_EQUITY' AND cfg.key='equity.shadow.' || a.id::text
            WHERE a.id=:account
        """), {'account': account_id}).mappings().one()
        venue = saved.exchange or saved.configured_venue
        limits = configured_limits(connection, account_id, venue, saved.max_leverage)
    return {'limits': limits.model_dump(), 'engine_type': saved.engine_type, 'risk_source': venue,
            'mandate': {key: saved[key] for key in ('exchange', 'revision', 'enabled', 'limits')} if saved.revision is not None else None}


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
