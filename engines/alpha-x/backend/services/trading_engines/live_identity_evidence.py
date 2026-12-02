"""Recheck the existing mainnet capital binding with its authenticated wallet."""
from hashlib import sha256
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.trading_execution_identity import _wallet
from services.trading_venue_positions import canonical_identity


def scope(connection,owner,account,*,lock=False):
    require_owned_account(account,owner,connection=connection)
    args={'owner':owner,'account':account}
    row=connection.execute(text("""
        SELECT a.id AS account_id,m.exchange,m.identity_binding_id,m.revision,m.policy_hash,
               b.canonical_identity_digest,b.status,b.engine_type
        FROM adaptive_live_mandates m JOIN accounts a ON a.id=m.account_id AND a.user_id=m.owner_id
        JOIN exchange_account_bindings b ON b.id=m.identity_binding_id AND b.account_id=m.account_id
          AND b.exchange=m.exchange AND b.environment='mainnet'
        WHERE a.id=:account AND a.user_id=:owner AND a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted
          AND b.status='ACTIVE' AND b.engine_type='FACTOR_DRIVEN'
    """+(' FOR UPDATE OF a,m,b' if lock else '')),args).mappings().one_or_none()
    if not row or row['exchange'] not in ('binance','hyperliquid'):
        raise ValueError('LIVE_CAPITAL_IDENTITY_BINDING_REQUIRED')
    wallet=_wallet(connection,row['exchange'],args,lock='FOR UPDATE' if lock else '')
    if wallet is None:
        raise ValueError('LIVE_CAPITAL_WALLET_REQUIRED')
    return dict(row),wallet


def verify(binding,wallet):
    venue=binding['exchange']
    canonical=canonical_identity(venue,wallet)
    fingerprint=sha256(f'{venue}:mainnet:{canonical}'.encode()).hexdigest()
    if fingerprint!=binding['canonical_identity_digest']:
        raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
    return fingerprint
