"""Compare durable order evidence with the exchange's view of the same client ID."""
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation

from cryptography.fernet import InvalidToken
from fastapi import HTTPException
from requests.exceptions import RequestException

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.trading_portfolio import _wallets, row
from services.trading_venue_positions import observe_order
from services.trading_engines.live_journal import order_evidence


def review_order(owner, account_id, identifier):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        evidence = row(connection, '''
            SELECT j.id, j.client_order_id, j.state, j.payload,
                j.payload->>'exchange' AS source,
                j.payload->'intent'->>'symbol' AS symbol,
                CASE WHEN j.payload->>'parent_id' IS NULL AND j.payload->>'applied_position_changes' IS NOT NULL THEN
                    j.payload->'exchange_result'->>'filled_quantity'
                ELSE COALESCE(j.payload->'reconciliation'->>'filled_quantity',
                    j.payload->'exchange_result'->>'filled_quantity') END AS recorded_quantity
            FROM adaptive_execution_journal j
            WHERE j.account_id = :account AND j.id = :id AND j.payload->>'management_action' IS NULL
        ''', {'account': account_id, 'id': str(identifier)})
        if evidence is None:
            raise HTTPException(404, 'Execution order journal not found')
        source = evidence['source']
        if source not in {'binance', 'hyperliquid'} or not evidence['symbol']:
            raise HTTPException(409, 'Execution venue or order symbol was not recorded')
        wallet = _wallets(connection, account_id, (source,))[source]
        if wallet is None:
            raise HTTPException(409, 'Exchange wallet is not configured')
    try:
        observed = observe_order(source, wallet, evidence['symbol'], evidence['client_order_id'])
        observed_quantity, recorded_quantity = observed['filled_quantity'], evidence['recorded_quantity']
        differs = (Decimal(observed_quantity) != Decimal(recorded_quantity)
                   if observed_quantity is not None and recorded_quantity is not None else None)
    except (RequestException, InvalidToken, KeyError, TypeError, ValueError, OSError, InvalidOperation):
        raise HTTPException(502, 'Venue order status could not be observed') from None
    try:
        assessment=order_evidence(evidence,observed)
    except (ValueError,KeyError,TypeError) as error:
        assessment={'suggested_state':'RECONCILIATION_REQUIRED',
            'blockers':[str(error) if isinstance(error,ValueError) else 'LIVE_ORDER_EVIDENCE_INCOMPLETE'],
            'authority':'ORDER_OBSERVATION_ONLY'}
    return {**observed, 'assessment':assessment,'journal_state': evidence['state'], 'recorded_quantity': recorded_quantity,
            'quantity_differs': differs, 'source': source, 'observed_at': datetime.now(timezone.utc).isoformat()}
