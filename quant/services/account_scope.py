"""Ownership predicates for OpenMausBot Quant account repository and runtime routes."""
from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.source import MarketType


def list_accounts(user_id: int, market_type: MarketType = 'CRYPTO'):
    with read_engine().connect() as connection:
        rows = connection.execute(text('''
            SELECT accounts.id, accounts.name, accounts.account_type, accounts.is_active, accounts.market_type
            FROM accounts JOIN users ON users.id = accounts.user_id
            WHERE accounts.user_id = :user_id AND accounts.is_deleted = false AND users.is_active = 'true'
                AND accounts.market_type = :market_type
            ORDER BY accounts.id
        '''), {'user_id': user_id, 'market_type': market_type}).mappings().all()
    return [dict(row) for row in rows]


def require_owned_account(account_id: int, user_id: int, *, connection=None, market_type: MarketType | None = 'CRYPTO') -> MarketType:
    if connection is None:
        with read_engine().connect() as conn:
            return require_owned_account(account_id, user_id, connection=conn, market_type=market_type)
    match = connection.execute(text('''
        SELECT accounts.market_type
        FROM accounts JOIN users ON users.id = accounts.user_id
        WHERE accounts.id = :account_id AND accounts.user_id = :user_id
            AND accounts.is_deleted = false AND users.is_active = 'true'
            AND (CAST(:market_type AS text) IS NULL OR accounts.market_type = :market_type)
    '''), {'user_id': user_id, 'account_id': account_id, 'market_type': market_type}).scalar_one_or_none()
    if match is None:
        raise HTTPException(404, 'Account not found')
    return match
