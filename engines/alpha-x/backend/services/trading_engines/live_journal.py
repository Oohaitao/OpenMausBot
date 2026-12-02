"""Pure durable execution journal contracts; no submission or exchange calls."""
from services.evidence_hash import digest
from services.trading_plans.position_kernel import decimal

UNRESOLVED={'INTENT_READY','SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED'}
TERMINAL_BINANCE={'FILLED','EXPIRED','EXPIRED_IN_MATCH','CANCELED','REJECTED'}
TERMINAL_HYPERLIQUID={'filled','canceled','rejected'}


def original_fill(payload):
    # The root reconciliation quantity may have been adjusted by child orders.
    if not payload.get('parent_id') and (payload.get('applied_position_changes') or
            (payload.get('native_submission_request_hash') and payload.get('exchange_result') is not None)):
        if (payload.get('exchange_result') or {}).get('filled_quantity') is None:
            raise ValueError('LIVE_ORIGINAL_FILL_UNAVAILABLE')
        return decimal(payload['exchange_result']['filled_quantity'])
    return decimal((payload.get('reconciliation') or payload.get('exchange_result') or {}).get('filled_quantity',0))


def capital_execution_fingerprint(rows,exclude_client_id=None):
    return digest(sorted((r['id'],r['state'],r['payload'].get('position_revision',0),
        str(decimal((r['payload'].get('reconciliation') or r['payload'].get('exchange_result') or {})
            .get('filled_quantity',0)).normalize()))
        for r in rows if r['client_order_id']!=exclude_client_id))


def position_fingerprint(positions):
    return digest(sorted((p['symbol'],str(decimal(p['quantity']).normalize()))
                         for p in positions if decimal(p['quantity'])))


def order_evidence(journal,observed):
    payload=journal['payload']
    source=payload['exchange']
    status=observed['status']
    terminal=status in (TERMINAL_BINANCE if source=='binance' else TERMINAL_HYPERLIQUID)
    quantity=observed.get('filled_quantity')
    previous=original_fill(payload)
    requested=decimal(payload['quantity'])
    recorded=(payload.get('exchange_result') or payload.get('reconciliation') or {}).get('order_id')
    reasons=[]
    if recorded is not None and observed.get('order_id') is not None and str(recorded)!=str(observed['order_id']):
        reasons.append('LIVE_ORDER_IDENTITY_CHANGED')
    if quantity is None:
        reasons.append('LIVE_FILL_QUANTITY_UNKNOWN')
    else:
        quantity=decimal(quantity)
        if quantity<previous:
            reasons.append('LIVE_CUMULATIVE_FILL_DECREASED')
        if quantity<0 or quantity>requested:
            reasons.append('LIVE_FILL_EXCEEDS_REQUEST')
    if reasons:
        state='RECONCILIATION_REQUIRED'
    elif not terminal:
        state='UNKNOWN'
    elif quantity==0:
        state='CANCELLED'
    else:
        # Filled is not protected or reconciled without position and receipt proof.
        state='RECONCILIATION_REQUIRED'
    return {'observed_order_id':observed.get('order_id'),'observed_status':status,
            'filled_quantity':str(quantity) if quantity is not None else None,
            'terminal':terminal,'suggested_state':state,'blockers':reasons,
            'requires_position_and_fill_receipts':quantity is not None and quantity>0,
            'authority':'ORDER_OBSERVATION_ONLY'}
