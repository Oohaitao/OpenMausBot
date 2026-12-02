"""Persist the original Adaptive account and versioned matching settings."""
import json
import time
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.strategy_schema import MatchSettings
from services.trading_settings import trading_write_engine


def create_trader(owner, draft):
    values = MatchSettings(default_timeframe=draft.matching_timeframe, market_source=draft.exchange)
    with trading_write_engine().begin() as connection:
        account = connection.execute(text('''
            INSERT INTO accounts (user_id, version, name, account_type, engine_type, execution_mode,
                auto_trading_enabled, is_active, model, base_url, api_key, initial_capital, current_cash,
                frozen_cash, hyperliquid_enabled, max_leverage, default_leverage, show_on_dashboard)
            SELECT id, 'v1', :name, 'AI', 'FACTOR_DRIVEN', 'SHADOW', 'false', 'true', '', '', '',
                :capital, :capital, 0, 'false', 3, 1, true
            FROM users WHERE id = :owner AND is_active = 'true'
            RETURNING id
        '''), {'owner': owner, 'name': draft.name, 'capital': draft.initial_capital}).scalar_one_or_none()
        if account is None:
            raise HTTPException(404, 'Trader identity not found')
        _save_settings(connection, account, 0, values)
    return {'id': account}


def _save_settings(connection, account, expected, values):
    revision = expected + 1
    timestamp = datetime.now(timezone.utc).isoformat()
    parameters = {'account': account, 'expected': expected, 'revision': revision,
                  'values': values.model_dump_json(), 'now': timestamp}
    if expected == 0:
        update = connection.execute(text('''
            INSERT INTO adaptive_account_settings (account_id, revision, values, effective_at, updated_at)
            VALUES (:account, :revision, CAST(:values AS json), :now, :now)
            ON CONFLICT (account_id) DO NOTHING
        '''), parameters)
    else:
        update = connection.execute(text('''
            UPDATE adaptive_account_settings SET revision = :revision, values = CAST(:values AS json),
                effective_at = :now, updated_at = :now
            WHERE account_id = :account AND revision = :expected
        '''), parameters)
    if update.rowcount != 1:
        raise HTTPException(409, 'Trader settings revision conflict')
    return revision


def save_trader_settings(owner, draft):
    account, expected = draft.account_id, draft.expected_revision
    scope = {'account': account, 'owner': owner}
    with trading_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        engine = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id = :account AND user_id = :owner
                AND NOT is_deleted AND is_active = 'true' FOR UPDATE
        '''), scope).scalar_one_or_none()
        if engine != 'FACTOR_DRIVEN':
            raise HTTPException(409, 'Adaptive account required')
        stored = connection.execute(text('''
            SELECT revision, values FROM adaptive_account_settings WHERE account_id = :account
        '''), scope).mappings().one_or_none()
        if (stored['revision'] if stored else 0) != expected:
            raise HTTPException(409, 'Trader settings revision conflict')
        edits = draft.model_dump(exclude={'account_id', 'expected_revision'})
        previous = stored['values'] if stored else {}
        try:
            values = MatchSettings.model_validate({**previous, **edits})
        except ValidationError:
            raise HTTPException(422, 'Invalid adaptive trader settings') from None
        revision = _save_settings(connection, account, expected, values)
        connection.execute(text('''
            INSERT INTO adaptive_engine_events (id, owner_id, account_id, event_type, target_type, target_id,
                event_key, occurred_at, available_at, payload)
            VALUES (:id, :owner, :account, 'ADAPTIVE_SETTINGS_CHANGED', 'account', :target, :key,
                :now, :now, CAST(:payload AS json))
        '''), {**scope, 'id': str(uuid4()), 'target': str(account), 'key': f'settings:{account}:{revision}',
               'now': int(time.time()), 'payload': json.dumps({'revision': revision, 'values': values.model_dump(),
                                                          'effective': 'NEXT_COMPLETE_BUCKET'})})
    return {'id': account, 'revision': revision}
