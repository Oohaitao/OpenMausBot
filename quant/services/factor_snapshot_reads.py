"""Read the immutable adaptive factor evidence retained by OpenMausBot Quant."""
import time

from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account


def list_factor_snapshots(account_id, user_id, source, symbol, period, cutoff=None):
    require_owned_account(account_id, user_id)
    now = int(time.time())
    cutoff = min(cutoff, now) if cutoff is not None else now
    with read_engine().connect() as conn:
        rows = conn.execute(text('''
            SELECT s.id, s.bar_closed_at, s.asof_at, s.available_at, s.value_hash, s.evidence
            FROM adaptive_factor_snapshots AS s
            JOIN accounts AS a ON a.id = s.account_id
            JOIN users AS u ON u.id = a.user_id
            WHERE a.id = :account_id AND a.user_id = :user_id AND NOT a.is_deleted AND u.is_active = 'true'
                AND s.market_source = :source AND s.symbol = :symbol AND s.matching_timeframe = :period
                AND s.available_at <= :cutoff AND s.bar_closed_at <= :cutoff
            ORDER BY s.bar_closed_at DESC, s.available_at DESC, s.id DESC LIMIT 20
        '''), dict(account_id=account_id, user_id=user_id, source=source, symbol=symbol,
                  period=period, cutoff=cutoff)).mappings().all()
    return {'account_id': account_id, 'source': source, 'symbol': symbol, 'period': period, 'cutoff': cutoff,
            'items': [dict(row) for row in rows]}
