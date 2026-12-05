"""Pure durable execution journal contracts; no submission or exchange calls."""

from services.trading_plans.position_kernel import decimal
from datetime import datetime, timezone
from uuid import uuid4
from sqlalchemy import text
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest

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


def same_quantity(left,right):
    left,right=decimal(left),decimal(right)
    return abs(left-right)<=max(abs(right)*decimal('0.000001'),decimal('0.000000000001'))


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
    requested=max(decimal(payload['quantity']),previous) if not payload.get('native_submission_request_hash') else decimal(payload['quantity'])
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




ACTIONS={'OPEN','ADD','REDUCE','CLOSE'}
PENDING={'SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED'}


def prepare(account, version_id, intent_id, intent, binding, *, quantity, reference_price,
            equity, risk_policy_version, holding_policy, account_risk, parent=None):
    """Freeze the original executor's already-normalized intent and lineage.

    This function does not authorize or calculate a trade.
    """
    action=intent['position_action']
    operation=intent['operation']
    closing=action in ('REDUCE','CLOSE')
    if action not in ACTIONS or (operation=='close')!=closing:
        raise ValueError('LIVE_ACTION_OPERATION_MISMATCH')
    if not closing and operation not in ('buy','sell'):
        raise ValueError('LIVE_ACTION_OPERATION_MISMATCH')
    if not isinstance(intent_id,str) or not 1<=len(intent_id)<=64:
        raise ValueError('LIVE_INTENT_ID_INVALID')
    if decimal(quantity)<=0 or decimal(reference_price)<=0:
        raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
    if (action=='OPEN' and parent is not None) or (action!='OPEN' and parent is None):
        raise ValueError('LIVE_POSITION_LINEAGE_REQUIRED')
    revision=parent['payload'].get('position_revision',0) if parent else 0
    if parent and (parent['account_id']!=account or parent['strategy_version_id']!=version_id
                   or parent['payload']['intent']['symbol']!=intent['symbol']
                   or revision!=intent.get('expected_position_revision')):
        raise ValueError('LIVE_POSITION_REVISION_CHANGED')
    if not holding_policy or not risk_policy_version or (not closing and not account_risk):
        raise ValueError('LIVE_ORDER_RISK_EVIDENCE_REQUIRED')
    frozen={'intent':intent,'exchange':binding['exchange'],'closing':closing,
            'position_action':action,'parent_id':parent['id'] if parent else None,
            'position_revision':0,'expected_parent_revision':revision if parent else None,
            'prior_position_quantity':str(decimal(intent.get('prior_position_quantity',0))),
            'quantity':str(decimal(quantity)),'reference_price':str(decimal(reference_price)),
            'equity':str(decimal(equity)),'mandate_policy_hash':binding['policy_hash'],
            'mandate_revision':binding['revision'],'identity_binding_id':binding['identity_binding_id'],
            'capital_identity_digest':binding['canonical_identity_digest'],
            'risk_policy_version':risk_policy_version,'holding_policy':holding_policy,
            'account_risk':account_risk}
    return {'account_id':account,'strategy_version_id':version_id,'intent_id':intent_id,
            'client_order_id':'ax'+digest([account,intent_id])[:28],
            'request_hash':digest(frozen),'payload':frozen}


def prepare_equity(account,version_id,intent_id,intent,binding,contract,*,quantity,reference_price,
                   slippage,equity,risk_policy_version,holding_policy,account_risk,parent=None):
    """Freeze exact rounded request in the existing journal contract, without dispatch."""
    from services.trading_engines.live_exchange_adapters import prepare_equity_ioc
    instrument=contract['instrument_id']
    if (intent.get('market_type')!='US_EQUITY' or intent.get('instrument_id')!=instrument
            or intent['symbol']!=contract['symbol'] or binding['exchange']!=contract['venue']):
        raise ValueError('EQUITY_LIVE_JOURNAL_SCOPE_MISMATCH')
    if parent and (parent['payload'].get('market_type')!='US_EQUITY'
            or parent['payload'].get('instrument_id')!=instrument
            or parent['payload'].get('capital_identity_digest')!=binding['canonical_identity_digest']):
        raise ValueError('EQUITY_LIVE_POSITION_LINEAGE_CHANGED')
    closing=intent['position_action'] in ('REDUCE','CLOSE')
    direction=parent['payload']['intent']['operation'] if parent else intent['operation']
    side=('sell' if direction=='buy' else 'buy') if closing else intent['operation']
    if direction not in ('buy','sell') or (not closing and side!=direction):
        raise ValueError('EQUITY_LIVE_DIRECTION_MISMATCH')
    client_id='ax'+digest([account,intent_id])[:28]
    native=prepare_equity_ioc(contract,side,quantity,reference_price,slippage,client_id,closing=closing)
    if closing and decimal(native['quantity'])!=decimal(quantity):
        raise ValueError('EQUITY_LIVE_REDUCTION_PRECISION_MISMATCH')
    record=prepare(account,version_id,intent_id,intent,binding,quantity=native['quantity'],
        reference_price=reference_price,equity=equity,risk_policy_version=risk_policy_version,
        holding_policy=holding_policy,account_risk=account_risk,parent=parent)
    payload={**record['payload'],'market_type':'US_EQUITY','instrument_id':instrument,
             'venue_symbol':contract['symbol'],'venue_asset_id':str(contract['asset']),
             'native_request':native,'native_side':side,'native_slippage':str(decimal(slippage))}
    return {**record,'payload':payload,'request_hash':digest(payload),'dispatch_permitted':False}



def existing(connection, account, intent_id, *, lock=False):
    result=connection.execute(text("""
        SELECT id,account_id,strategy_version_id,intent_id,client_order_id,state,payload,updated_at
        FROM adaptive_execution_journal WHERE account_id=:account AND intent_id=:intent
    """+(' FOR UPDATE' if lock else '')),{'account':account,'intent':intent_id}).mappings().one_or_none()
    return dict(result) if result else None


def _same_request(row,record):
    # Old journals also own their intent IDs. Never send them again; do not
    # invent a historical request hash when the old writer did not store one.
    previous=row['payload'].get('native_submission_request_hash')
    if previous is not None and previous!=record['request_hash']:
        raise ValueError('LIVE_INTENT_ID_CONFLICT')
    return {**row,'new_record':False,'dispatch_permitted':False}


def persist_before_dispatch(connection,owner,record):
    """Persist once inside the already authorized, account-locked transaction."""
    if record['payload'].get('market_type')=='US_EQUITY':
        raise ValueError('EQUITY_LIVE_DISPATCH_NOT_ENABLED')
    account=record['account_id']
    previous=existing(connection,account,record['intent_id'],lock=True)
    if previous:
        return _same_request(previous,record)
    payload=record['payload']
    if payload['parent_id']:
        parent=connection.execute(text("""
            SELECT account_id,strategy_version_id,state,payload FROM adaptive_execution_journal
            WHERE id=:id AND account_id=:account FOR UPDATE
        """),{'id':payload['parent_id'],'account':account}).mappings().one_or_none()
        if (not parent or parent['state']!='PROTECTED'
                or parent['strategy_version_id']!=record['strategy_version_id']
                or parent['payload'].get('position_revision',0)!=payload['expected_parent_revision']):
            raise ValueError('LIVE_POSITION_REVISION_CHANGED')
    now=datetime.now(timezone.utc)
    body={**payload,'native_submission_request_hash':record['request_hash'],
          'submitted_at':int(now.timestamp()),'native_submission_phase':'DURABLE_BEFORE_VENUE'}
    identifier=str(uuid4())
    inserted=connection.execute(text("""
        INSERT INTO adaptive_execution_journal
          (id,account_id,strategy_version_id,intent_id,client_order_id,state,payload,updated_at)
        VALUES (:id,:account_id,:strategy_version_id,:intent_id,:client_order_id,
                'SUBMITTED',CAST(:payload AS json),:updated_at)
        ON CONFLICT (account_id,intent_id) DO NOTHING
    """),{**record,'id':identifier,'payload':canonical_json(body),'updated_at':now.isoformat()}).rowcount
    if inserted!=1:
        return _same_request(existing(connection,account,record['intent_id'],lock=True),record)
    return {'id':identifier,**record,'state':'SUBMITTED','payload':body,
            'new_record':True,'dispatch_permitted':False}


def persist_equity_prepared(connection,owner,record):
    """Persist an unsigned native intent only; no submission state or writer.

    Reuse the existing intent uniqueness and account/parent locking. This
    internal source contract is not callable from a route or worker.
    """
    from services.trading_engines.live_execution_gate import equity_mandate_evidence
    account=record['account_id'];payload=record['payload']
    if (payload.get('market_type')!='US_EQUITY' or record.get('dispatch_permitted') is not False
            or digest(payload)!=record['request_hash'] or payload['native_request'].get('orders_authorized') is not False):
        raise ValueError('EQUITY_LIVE_PREPARED_RECORD_INVALID')
    proof=equity_mandate_evidence(connection,owner,account,record['strategy_version_id'],
                                  payload['instrument_id'],lock=True)
    if (proof['local_blockers'] or proof['mandate_revision']!=payload['mandate_revision']
            or proof['identity_binding_id']!=payload['identity_binding_id']
            or proof['policy_hash']!=payload['mandate_policy_hash']
            or proof['capital_identity_digest']!=payload['capital_identity_digest']
            or proof['baseline']!=payload['intent'].get('baseline')):
        raise ValueError('EQUITY_LIVE_LOCAL_AUTHORIZATION_UNAVAILABLE')
    previous=existing(connection,account,record['intent_id'],lock=True)
    if previous:
        if (previous['payload'].get('market_type')!='US_EQUITY'
                or previous['payload'].get('native_submission_request_hash')!=record['request_hash']):
            raise ValueError('LIVE_INTENT_ID_CONFLICT')
        return _same_request(previous,record)
    if payload['parent_id']:
        parent=connection.execute(text("""
            SELECT strategy_version_id,state,payload FROM adaptive_execution_journal
            WHERE id=:id AND account_id=:account FOR UPDATE
        """),{'id':payload['parent_id'],'account':account}).mappings().one_or_none()
        if (not parent or parent['state']!='PROTECTED' or parent['strategy_version_id']!=record['strategy_version_id']
                or parent['payload'].get('instrument_id')!=payload['instrument_id']
                or parent['payload'].get('capital_identity_digest')!=payload['capital_identity_digest']
                or parent['payload'].get('position_revision',0)!=payload['expected_parent_revision']):
            raise ValueError('LIVE_POSITION_REVISION_CHANGED')
    now=datetime.now(timezone.utc).isoformat()
    body={**payload,'native_submission_request_hash':record['request_hash'],
          'native_submission_phase':'PREPARED_NOT_DISPATCHED','local_authorization':proof}
    identifier=str(uuid4())
    inserted=connection.execute(text("""
        INSERT INTO adaptive_execution_journal
          (id,account_id,strategy_version_id,intent_id,client_order_id,state,payload,updated_at)
        VALUES (:id,:account_id,:strategy_version_id,:intent_id,:client_order_id,
                'INTENT_READY',CAST(:payload AS json),:updated_at)
        ON CONFLICT (account_id,intent_id) DO NOTHING
    """),{**record,'id':identifier,'payload':canonical_json(body),'updated_at':now}).rowcount
    if inserted!=1:
        return _same_request(existing(connection,account,record['intent_id'],lock=True),record)
    return {**record,'id':identifier,'state':'INTENT_READY','payload':body,
            'new_record':True,'dispatch_permitted':False}


def unresolved_outcome(row,error_code):
    """A timeout or failed transport acknowledgement is never a retry ticket."""
    if row['state'] not in PENDING:
        raise ValueError('LIVE_JOURNAL_STATE_CHANGED')
    return {'state':'UNKNOWN','payload':{**row['payload'],
            'error_code':error_code,'native_submission_phase':'OUTCOME_UNCONFIRMED'},
            'dispatch_permitted':False}


def persist_unknown_outcome(connection,owner,account,intent_id,request_hash,error_code):
    """Retain an unresolved attempt without overwriting a reconciler's result."""
    require_owned_account(account,owner,connection=connection)
    row=existing(connection,account,intent_id,lock=True)
    if not row or row['payload'].get('native_submission_request_hash')!=request_hash:
        raise ValueError('LIVE_SUBMISSION_RECORD_CHANGED')
    if row['state'] not in ('SUBMITTED','UNKNOWN'):
        return {**row,'dispatch_permitted':False}
    result=unresolved_outcome(row,error_code)
    now=datetime.now(timezone.utc).isoformat()
    connection.execute(text("""
        UPDATE adaptive_execution_journal SET state='UNKNOWN',payload=CAST(:payload AS json),updated_at=:now
        WHERE account_id=:account AND id=:id
    """),{'account':account,'id':row['id'],'payload':canonical_json(result['payload']),'now':now})
    return {**row,**result,'updated_at':now}
