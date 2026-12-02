"""Original durable order submission record; no exchange dispatch or public entrypoint.

This is the database part of the executor. The future live executor must acquire
the capital fence, validate the actual intent, reserve any new-risk signal, and
commit this record before contacting a venue. This module is not a risk gate.
"""
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import text

from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.trading_engines.live_identity_evidence import scope
from services.trading_plans.position_kernel import decimal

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
    """Persistence only, to be composed inside the future authorized transaction.

    No active caller currently exists. A stored SUBMITTED row represents an
    unresolved outcome, not evidence that the exchange received the request.
    """
    account=record['account_id']
    require_owned_account(account,owner,connection=connection)
    binding,_=scope(connection,owner,account,lock=True)
    previous=existing(connection,account,record['intent_id'],lock=True)
    if previous:
        return _same_request(previous,record)
    payload=record['payload']
    if digest(payload)!=record['request_hash']:
        raise ValueError('LIVE_SUBMISSION_REQUEST_CHANGED')
    if record['client_order_id']!='ax'+digest([account,record['intent_id']])[:28]:
        raise ValueError('LIVE_CLIENT_ORDER_ID_INVALID')
    capital=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,m.enabled,b.write_enabled
        FROM accounts a JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        JOIN exchange_account_bindings b ON b.id=m.identity_binding_id AND b.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner AND b.id=:binding
    """),{'account':account,'owner':owner,'binding':binding['identity_binding_id']}).mappings().one()
    if (capital['execution_mode']!='LIVE' or capital['write_enabled'] is not True
            or (not payload['closing'] and (capital['enabled'] is not True or capital['is_active']!='true'))):
        raise ValueError('LIVE_SUBMISSION_SCOPE_DISABLED')
    expected=(payload['identity_binding_id'],payload['capital_identity_digest'],
              payload['mandate_revision'],payload['mandate_policy_hash'],payload['exchange'])
    current=(binding['identity_binding_id'],binding['canonical_identity_digest'],
             binding['revision'],binding['policy_hash'],binding['exchange'])
    if current!=expected:
        raise ValueError('LIVE_SUBMISSION_BINDING_CHANGED')
    version=connection.execute(text("""
        SELECT definition,definition_hash FROM adaptive_strategy_versions
        WHERE id=:version AND owner_id=:owner FOR SHARE
    """),{'version':record['strategy_version_id'],'owner':owner}).mappings().one_or_none()
    if not version or digest(version['definition'])!=version['definition_hash']:
        raise ValueError('LIVE_STRATEGY_HASH_INVALID')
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
