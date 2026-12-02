"""Persist authenticated order/receipt observations without sending exchange orders.

The original execution journal state is authoritative until the full LIVE writer
and position reconciliation are migrated. Native evidence lives in its existing
JSON payload, separately from original execution receipts.
"""
import os
import time
from datetime import datetime,timezone

from sqlalchemy import text

from database.connection import read_engine
from services.evidence_hash import canonical_json,digest
from services.trading_engines.live_identity_evidence import scope,verify
from services.trading_engines.live_journal import order_evidence
from services.trading_engines.live_receipt_reader import fill_receipts
from services.trading_plans.live_fill_ledger import ingest,rebuild
from services.trading_plans.position_kernel import decimal
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_order


def owns_dispatch():
    return os.getenv('QUANT_LIVE_RECONCILIATION_OWNER')=='openmausbot'


def family(connection,account,root_id,*,lock=False,include_management=False):
    rows=[dict(row) for row in connection.execute(text("""
        SELECT id,account_id,strategy_version_id,client_order_id,state,payload,updated_at
        FROM adaptive_execution_journal
        WHERE account_id=:account AND (id=:root OR payload->>'parent_id'=:root)
          AND (:include_management OR payload->>'management_action' IS NULL)
        ORDER BY id
    """+(' FOR UPDATE' if lock else '')),{'account':account,'root':root_id,'include_management':include_management}).mappings()]
    root=next((row for row in rows if row['id']==root_id),None)
    if not root or root['payload'].get('parent_id') or root['payload'].get('closing'):
        raise ValueError('LIVE_ORIGINAL_POSITION_JOURNAL_REQUIRED')
    return root,rows


def observe_receipt(binding,wallet,journal):
    payload=journal['payload']
    venue=binding['exchange']
    if payload.get('exchange')!=venue:
        raise ValueError('LIVE_JOURNAL_VENUE_CHANGED')
    if payload.get('capital_identity_digest') not in (None,binding['canonical_identity_digest']):
        raise ValueError('LIVE_JOURNAL_CAPITAL_IDENTITY_CHANGED')
    observed=observe_order(venue,wallet,payload['intent']['symbol'],journal['client_order_id'])
    assessment=order_evidence(journal,observed)
    prior=payload.get('native_reconciliation') or {}
    same_binding=prior.get('identity_binding_id')==binding['identity_binding_id']
    if prior.get('order_id') is not None and observed.get('order_id') is not None:
        if str(prior['order_id'])!=str(observed['order_id']):
            raise ValueError('LIVE_ORDER_IDENTITY_CHANGED')
        if prior.get('filled_quantity') is not None and observed.get('filled_quantity') is not None:
            if decimal(observed['filled_quantity'])<decimal(prior['filled_quantity']):
                raise ValueError('LIVE_CUMULATIVE_FILL_DECREASED')
    evidence={**observed,'assessment':assessment,'observed_at':int(time.time()),
              'identity_binding_id':binding['identity_binding_id'],
              'capital_identity_digest':binding['canonical_identity_digest'],
              'scope':'AUTHENTICATED_ORDER_OBSERVATION',
              'historical_binding_recorded':payload.get('capital_identity_digest') is not None}
    if assessment['blockers'] or observed['filled_quantity'] is None:
        return {**evidence,'fill_cost_status':'RECEIPTS_NOT_CONFIRMED',
                'prior_confirmed_receipts':prior.get('fill_receipts',prior.get('prior_confirmed_receipts',[]))}
    cumulative=decimal(observed['filled_quantity'])
    receipts=[] if cumulative==0 else fill_receipts(venue,wallet,journal,observed)
    previous={'fill_receipts':prior.get('fill_receipts',prior.get('prior_confirmed_receipts',[]))} if same_binding and prior.get('order_id')==observed['order_id'] else {}
    costs=ingest(previous,receipts,cumulative)
    return {**evidence,**costs}


def project_ledger(root,rows,observations):
    if any(proof.get('fill_cost_status')!='COMPLETE' or not proof['assessment']['terminal']
           for proof in observations.values()):
        return {'status':'FILL_COST_RECONCILIATION_REQUIRED','funding_coverage':'NOT_RECONCILED','authority':'OBSERVATION_ONLY'}
    projected=[]
    for row in rows:
        proof=observations[row['id']]
        payload={**row['payload'],'fill_receipts':proof.get('fill_receipts',[]),
                 'fill_cost_status':'COMPLETE','exchange_result':{'filled_quantity':proof['filled_quantity']},
                 'reconciliation':{'filled_quantity':proof['filled_quantity']}}
        projected.append({**row,'payload':payload})
    original=next(row for row in projected if row['id']==root['id'])
    if not any(decimal(proof['filled_quantity']) for proof in observations.values()):
        return {'status':'NO_CONFIRMED_FILLS','funding_coverage':'NOT_RECONCILED','authority':'OBSERVATION_ONLY'}
    try:
        ledger=rebuild(original,[row for row in projected if row['id']!=root['id']])
    except ValueError as error:
        # Preserve actual receipts even if the family cannot explain a net
        # position (e.g. an external close or conflicting historical lineage).
        return {'status':'FILL_LEDGER_RECONCILIATION_REQUIRED','reason':str(error),
                'funding_coverage':'NOT_RECONCILED','authority':'OBSERVATION_ONLY'}
    return {'status':ledger['ledger_status'],'ledger':ledger.get('fill_ledger'),
            'average_cost':ledger.get('average_cost'),
            'funding_coverage':'NOT_RECONCILED','authority':'OBSERVATION_ONLY'}


def reconcile_family(owner,account,root_id,*,lease):
    if not owns_dispatch() or not lease.owned():
        raise ValueError('NATIVE_LIVE_RECONCILIATION_DISABLED')
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        binding,wallet=scope(connection,owner,account)
        root,rows=family(connection,account,root_id)
        # A family cannot cross strategy or symbol ownership.
        if any(row['strategy_version_id']!=root['strategy_version_id'] or
               row['payload']['intent']['symbol']!=root['payload']['intent']['symbol'] for row in rows):
            raise ValueError('LIVE_POSITION_LINEAGE_CHANGED')
        frozen=digest(rows)
    verify(binding,wallet)
    observations={row['id']:observe_receipt(binding,wallet,row) for row in rows}
    projection=project_ledger(root,rows,observations)
    observed_at=datetime.now(timezone.utc).isoformat()
    with trading_write_engine().begin() as connection:
        current_binding,current_wallet=scope(connection,owner,account,lock=True)
        _,current_rows=family(connection,account,root_id,lock=True)
        if (not owns_dispatch() or not lease.owned() or current_binding!=binding
                or current_wallet!=wallet or digest(current_rows)!=frozen):
            raise ValueError('LIVE_RECONCILIATION_SCOPE_CHANGED')
        for row in current_rows:
            payload={**row['payload'],'native_reconciliation':observations[row['id']]}
            if row['id']==root_id:
                payload['native_fill_ledger']=projection
            connection.execute(text("""
                UPDATE adaptive_execution_journal SET payload=CAST(:payload AS json),updated_at=:at
                WHERE id=:id AND account_id=:account
            """),{'payload':canonical_json(payload),'at':observed_at,'id':row['id'],'account':account})
        if not lease.owned():
            raise ValueError('LIVE_RECONCILIATION_LEASE_LOST')
    return {'root_id':root_id,'observed_orders':len(rows),
            'receipt_status':projection['status'],'orders_submitted':0}
