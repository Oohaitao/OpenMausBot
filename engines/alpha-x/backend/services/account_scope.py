"""Ownership predicates from Alpha-X's account repository and runtime routes."""
from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine


def list_accounts(user_id: int):
    with read_engine().connect() as connection:
        rows = connection.execute(text('''
            SELECT accounts.id, accounts.name, accounts.account_type, accounts.is_active
            FROM accounts JOIN users ON users.id = accounts.user_id
            WHERE accounts.user_id = :user_id AND accounts.is_deleted = false AND users.is_active = 'true'
            ORDER BY accounts.id
        '''), {'user_id': user_id}).mappings().all()
    return [dict(row) for row in rows]


def require_owned_account(account_id: int, user_id: int, *, connection=None):
    if connection is None:
        with read_engine().connect() as conn:
            return require_owned_account(account_id, user_id, connection=conn)
    match = connection.execute(text('''
        SELECT accounts.id
        FROM accounts JOIN users ON users.id = accounts.user_id
        WHERE accounts.id = :account_id AND accounts.user_id = :user_id
            AND accounts.is_deleted = false AND users.is_active = 'true'
    '''), {'user_id': user_id, 'account_id': account_id}).scalar_one_or_none()
    if match is None:
        raise HTTPException(404, 'Account not found')
