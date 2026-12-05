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
from services.trading_engines.live_mandate import scope,verify
from services.trading_engines.live_journal import order_evidence
from services.trading_plans.live_fill_ledger import ingest,rebuild
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_order
import requests
from services.trading_venue_positions import (
    BINANCE_PORTFOLIO_URL, HYPERLIQUID_INFO, REQUEST_TIMEOUT,
    _binance_reader, _hyperliquid_address, _payload,
)
from services.trading_plans.position_kernel import apply_fill,decimal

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


def observe_equity_receipt(binding,wallet,journal,item):
    """Read an original equity order only, retaining native settlement units.

    Reuse the journal's cumulative-fill assessment. No submission, wallet
    mutation, replacement order or conversion of fee currencies by assumption.
    """
    from services.canonical_market.source import instrument_id
    payload=journal['payload']
    source=item['venue'];symbol=item['venue_symbol']
    if (item['market_type']!='US_EQUITY' or item['instrument_type']!='PERPETUAL'
            or source not in ('binance','hyperliquid')
            or item['instrument_id']!=instrument_id('US_EQUITY',source,'PERPETUAL',symbol)
            or payload.get('market_type')!='US_EQUITY' or payload.get('instrument_id')!=item['instrument_id']
            or payload['intent']['symbol']!=symbol or payload['exchange']!=source
            or binding['exchange']!=source or payload.get('capital_identity_digest')!=binding['canonical_identity_digest']):
        raise ValueError('EQUITY_LIVE_RECEIPT_SCOPE_MISMATCH')
    verify(binding,wallet)
    observed=observe_order(source,wallet,symbol,journal['client_order_id'],native=True)
    assessment=order_evidence(journal,observed)
    prior=payload.get('native_reconciliation') or {}
    if prior.get('order_id') is not None:
        if observed.get('order_id') is not None and str(prior['order_id'])!=str(observed['order_id']):
            raise ValueError('LIVE_ORDER_IDENTITY_CHANGED')
        if (prior.get('filled_quantity') is not None and observed.get('filled_quantity') is not None
                and decimal(observed['filled_quantity'])<decimal(prior['filled_quantity'])):
            raise ValueError('LIVE_CUMULATIVE_FILL_DECREASED')
    previous={'fill_receipts':prior.get('fill_receipts',[])}
    cumulative=observed.get('filled_quantity')
    receipts=None
    if not assessment['blockers'] and cumulative is not None:
        receipts=[] if not decimal(cumulative) else fill_receipts(source,wallet,journal,observed,native=True)
    costs=ingest(previous,receipts,cumulative) if cumulative is not None else {
        **previous,'fill_cost_status':'RECEIPTS_NOT_CONFIRMED'}
    fees={}
    for row in costs.get('fill_receipts',[]):
        currency=row.get('fee_currency')
        if not currency:
            raise ValueError('EQUITY_LIVE_FEE_CURRENCY_UNAVAILABLE')
        fees[currency]=fees.get(currency,decimal(0))+decimal(row['fee'])
    return {**observed,**costs,'market_type':'US_EQUITY','instrument_id':item['instrument_id'],
            'venue_symbol':symbol,'assessment':assessment,'fees_by_currency':{k:str(v) for k,v in fees.items()},
            'scope':'AUTHENTICATED_ORDER_OBSERVATION','observed_at':int(time.time()),
            'funding_coverage':'NOT_RECONCILED','orders_authorized':False}


def project_equity_family(root,rows,observations,*,item=None):
    """Project native signed quantity and fee currencies; no unverified USD PnL."""
    base=root['payload'];instrument=base['instrument_id']
    if root['payload'].get('parent_id') or base.get('position_action')!='OPEN':
        raise ValueError('LIVE_ORIGINAL_POSITION_JOURNAL_REQUIRED')
    if len({row['id'] for row in rows})!=len(rows) or root['id'] not in {row['id'] for row in rows}:
        raise ValueError('EQUITY_LIVE_FAMILY_INVALID')
    total=decimal(0);fees={};fill_ids=set();complete=True;ordered_fills=[]
    reported_pnl=decimal(0);pnl_count=0
    pnl_field='venue_closed_pnl' if base.get('exchange')=='hyperliquid' else 'venue_realized_pnl'
    direction=1 if base['intent']['operation']=='buy' else -1
    for row in rows:
        p=row['payload'];proof=observations.get(row['id'])
        if (row['account_id']!=root['account_id'] or row['strategy_version_id']!=root['strategy_version_id']
                or p.get('market_type')!='US_EQUITY' or p.get('instrument_id')!=instrument
                or p.get('capital_identity_digest')!=base.get('capital_identity_digest')
                or p.get('exchange')!=base.get('exchange')
                or (row['id']!=root['id'] and p.get('parent_id')!=root['id'])):
            raise ValueError('EQUITY_LIVE_POSITION_LINEAGE_CHANGED')
        if not proof or proof.get('instrument_id')!=instrument or not proof['assessment']['terminal'] or proof['assessment']['blockers']:
            return {'status':'ORDER_RECONCILIATION_REQUIRED','quantity':None,'orders_authorized':False}
        action=p['position_action']
        if action not in (('OPEN',) if row['id']==root['id'] else ('ADD','REDUCE','CLOSE')):
            raise ValueError('LIVE_POSITION_ACTION_INVALID')
        q=decimal(proof['filled_quantity'])
        if q<0:
            raise ValueError('LIVE_FILL_QUANTITY_INVALID')
        total+=q*(1 if action in ('OPEN','ADD') else -1)
        receipts=proof.get('fill_receipts',[])
        complete=complete and proof.get('fill_cost_status')=='COMPLETE' and sum(
            (decimal(r['quantity']) for r in receipts),decimal(0))==q
        for receipt in receipts:
            if receipt['fill_id'] in fill_ids:
                raise ValueError('EXCHANGE_FILL_RECEIPT_OWNERSHIP_CONFLICT')
            fill_ids.add(receipt['fill_id'])
            currency=receipt['fee_currency']
            fees[currency]=fees.get(currency,decimal(0))+decimal(receipt['fee'])
            ordered_fills.append((row,receipt))
            if receipt.get(pnl_field) is not None:
                reported_pnl+=decimal(receipt[pnl_field])
                pnl_count+=1
    if total<0:
        raise ValueError('LIVE_POSITION_REDUCTION_EXCEEDS_OWNERSHIP')
    result={'status':'NATIVE_RECEIPTS_COMPLETE' if complete else 'FILL_COST_RECONCILIATION_REQUIRED',
            'instrument_id':instrument,'quantity':str(total*direction),
            'fees_by_currency':{k:str(v) for k,v in fees.items()},'fill_count':len(fill_ids),
            'funding_coverage':'NOT_RECONCILED','net_pnl_usd':None,'orders_authorized':False,
            'native_price_accounting':None,
            'venue_cashflows':{'source':base.get('exchange'),
                'reported_pnl_field':'closedPnl' if pnl_field=='venue_closed_pnl' else 'realizedPnl',
                'reported_realized_pnl':str(reported_pnl) if pnl_count else None,
                'reported_pnl_fill_count':pnl_count,'fill_count':len(fill_ids),
                'fees_by_currency':{k:str(v) for k,v in fees.items()}}}
    if complete and item and item['instrument_id']==instrument and item.get('contract_multiplier')==1:
        # Use the shared position kernel for average-cost gross price PnL.
        # Keep fees in actual fee currencies, not in the product quote currency.
        # Do not return the kernel's synthetic zero-fee net PnL.
        ledger={'direction':direction}
        try:
            ordered_fills.sort(key=lambda pair:(pair[1]['at'],pair[1]['fill_id']))
            for row,receipt in ordered_fills:
                action=row['payload']['position_action']
                if action=='OPEN' and decimal(ledger.get('quantity',0)):
                    action='ADD'
                if action=='CLOSE' and decimal(receipt['quantity'])<abs(decimal(ledger.get('quantity',0))):
                    action='REDUCE'
                ledger=apply_fill(ledger,action=action,quantity=receipt['quantity'],price=receipt['price'],
                    fee=0,at=receipt['at'],fill_id=receipt['fill_id'],source_id=root['strategy_version_id'],action_id=row['id'])
            if decimal(ledger.get('quantity',0))!=total*direction:
                raise ValueError('EQUITY_LIVE_LEDGER_QUANTITY_MISMATCH')
            result['native_price_accounting']={'quote_currency':item['quote_currency'],
                'average_entry_price':ledger.get('avg_cost'),'realized_gross_price_pnl':ledger.get('realized_gross_pnl','0'),
                'fees_included':False,'funding_included':False}
        except ValueError as error:
            result.update(status='NATIVE_PRICE_ACCOUNTING_RECONCILIATION_REQUIRED',reason=str(error))
    return result


def equity_fee_valuation(connection,observations,known_at):
    """Convert each actual fee at its own fill time using observed FX.

    This is fee evidence, not settled net PnL. Never infer a stablecoin peg,
    use the product quote currency for a different fee token, or extrapolate
    the current exchange rate back to older receipts.
    """
    from math import floor
    result={'status':'INCOMPLETE','fees_usd':None,'observed_fees_usd':None,
            'valued_fills':0,'missing_fx_fill_ids':[],'receipts':[],'known_at':known_at}
    if any(p.get('fill_cost_status')!='COMPLETE' or not p['assessment']['terminal']
           or p['assessment']['blockers'] for p in observations.values()):
        return result
    total=decimal(0);cache={};seen=set()
    for proof in observations.values():
        for receipt in proof.get('fill_receipts',[]):
            identifier=receipt['fill_id']
            if identifier in seen:
                raise ValueError('EXCHANGE_FILL_RECEIPT_OWNERSHIP_CONFLICT')
            seen.add(identifier)
            fee=decimal(receipt['fee']);currency=receipt['fee_currency'];at=floor(receipt['at'])
            if at>known_at:
                result['missing_fx_fill_ids'].append(identifier)
                continue
            if fee==0:
                rate,fx_at,source=decimal(1),None,'ZERO_FEE'
            elif currency=='USD':
                rate,fx_at,source=decimal(1),at,'USD_IDENTITY'
            else:
                key=(currency,at)
                if key not in cache:
                    cache[key]=connection.execute(text("""
                        SELECT quote_to_usd,observed_at,received_at,source FROM quant_equity_quote_fx
                        WHERE currency=:currency AND observed_at<=:at AND received_at<=:known
                          AND observed_at>=:at-120
                        ORDER BY observed_at DESC,received_at DESC,source LIMIT 1
                    """),{'currency':currency,'at':at,'known':known_at}).mappings().one_or_none()
                row=cache[key]
                if (not row or not 0<=at-row['observed_at']<=120
                        or row['received_at']>known_at or decimal(row['quote_to_usd'])<=0):
                    result['missing_fx_fill_ids'].append(identifier)
                    continue
                rate,fx_at,source=decimal(row['quote_to_usd']),row['observed_at'],row['source']
            amount=fee*rate
            total+=amount
            result['valued_fills']+=1
            result['receipts'].append({'fill_id':identifier,'fee_currency':currency,'fee':str(fee),
                'fee_usd':str(amount),'fx':str(rate) if fee else None,'fx_observed_at':fx_at,'fx_source':source})
    complete=not result['missing_fx_fill_ids']
    return {**result,'status':'COMPLETE' if complete else 'INCOMPLETE',
            'fees_usd':str(total) if complete else None,
            'observed_fees_usd':str(total) if complete or result['valued_fills'] else None,
            'known_at':known_at}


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
                # Never replace a recovery lane's recorded settlement or risk
                # outcome with a read-only display projection.
                prior=row['payload'].get('native_fill_ledger') or {}
                if prior:
                    payload['native_fill_ledger']={**prior,'venue_cashflows':projection.get('venue_cashflows')}
                else:
                    payload['native_fill_ledger']=projection
            connection.execute(text("""
                UPDATE adaptive_execution_journal SET payload=CAST(:payload AS json),updated_at=:at
                WHERE id=:id AND account_id=:account
            """),{'payload':canonical_json(payload),'at':observed_at,'id':row['id'],'account':account})
        if not lease.owned():
            raise ValueError('LIVE_RECONCILIATION_LEASE_LOST')
    return {'root_id':root_id,'observed_orders':len(rows),
            'receipt_status':projection['status'],'orders_submitted':0}

def binance_equity_settlement(wallet,item,observations,projection,now):
    """Observe actual UM cashflow for a closed, exclusively owned native family.

    A complete read window is evidence of the returned income records, not
    proof that all delayed settlements have posted. Do not claim net PnL
    until the funding window and final account outcome are reconciled.
    """
    base={'status':'UNAVAILABLE','funding_coverage':'NOT_RECONCILED',
          'net_pnl_usd':None,'orders_authorized':False}
    if item['venue']!='binance' or item['instrument_type']!='PERPETUAL':
        return {**base,'reason':'NATIVE_SETTLEMENT_CURRENCY_UNCONFIRMED'}
    if (projection['status']!='NATIVE_RECEIPTS_COMPLETE'
            or projection.get('quantity') is None or decimal(projection['quantity'])!=0):
        return {**base,'reason':'POSITION_NOT_RECONCILED_FLAT'}
    receipts=[r for proof in observations.values() for r in proof.get('fill_receipts',[])]
    if not receipts:
        return {**base,'reason':'NO_CONFIRMED_FILLS'}
    pair=item['venue_symbol'];prefix=f'binance:{pair}:'
    if any(not r['fill_id'].startswith(prefix) or r.get('venue_realized_pnl') is None for r in receipts):
        return {**base,'reason':'NATIVE_SETTLEMENT_RECEIPTS_UNAVAILABLE'}
    expected={r['fill_id'][len(prefix):]:r for r in receipts}
    begin=min(round(r['at']*1000) for r in receipts)
    end=max(round(r['at']*1000) for r in receipts)
    # PAPI income retains the most recent three months. Conservative 89-day
    # boundary avoids treating aged-out empty replies as complete.
    if len(expected)!=len(receipts) or not now*1000-89*86400000<=begin<=end<=now*1000:
        return {**base,'reason':'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE'}
    get=_binance_reader(wallet,synchronize=True)
    trades=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
        symbol=pair,startTime=left,endTime=right,limit=1000),begin,end,limit=1000)
    if trades is None or len(trades)!=len(expected):
        return {**base,'reason':'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED'}
    seen=set()
    for row in trades:
        tid=str(row['id']);r=expected.get(tid)
        if (not r or tid in seen or row['symbol']!=pair or row.get('positionSide')!='BOTH'
                or str(row['orderId'])!=r.get('order_id') or round(r['at']*1000)!=int(row['time'])
                or decimal(row['qty'])!=decimal(r['quantity'])
                or decimal(row['price'])!=decimal(r['price'])
                or row.get('commissionAsset')!=r['fee_currency']
                or decimal(row['commission'])!=decimal(r['fee'])
                or decimal(row['realizedPnl'])!=decimal(r['venue_realized_pnl'])):
            return {**base,'reason':'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED'}
        seen.add(tid)
    income=[]
    for kind in ('REALIZED_PNL','FUNDING_FEE'):
        rows=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/income',
            symbol=pair,incomeType=kind,startTime=left,endTime=right,limit=1000),begin,end,limit=1000)
        if rows is None:
            return {**base,'reason':'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE'}
        income.extend(rows)
    ids=set();matched_pnl={};totals={};records=[]
    for row in income:
        kind=row['incomeType'];tid=str(row.get('tradeId') or '')
        identity=(kind,str(row['tranId']))
        at=int(row['time']);asset=row.get('asset')
        if (row['symbol']!=pair or kind not in ('REALIZED_PNL','FUNDING_FEE') or not asset
                or not row.get('tranId') or identity in ids):
            return {**base,'reason':'NATIVE_SETTLEMENT_SCOPE_UNCONFIRMED'}
        amount=decimal(row['income'])
        if kind=='REALIZED_PNL':
            if tid not in expected or tid in matched_pnl or amount!=decimal(expected[tid]['venue_realized_pnl']):
                return {**base,'reason':'NATIVE_REALIZED_PNL_UNCONFIRMED'}
            matched_pnl[tid]=amount
        elif not begin<at<end:
            return {**base,'reason':'FUNDING_BOUNDARY_UNCONFIRMED'}
        ids.add(identity)
        totals.setdefault(kind,{})
        totals[kind][asset]=totals[kind].get(asset,decimal(0))+amount
        records.append({'income_type':kind,'transaction_id':identity[1],'trade_id':tid or None,
                        'currency':asset,'amount':str(amount),'at_ms':at})
    # Zero-PnL entry fills need not have a realized-income row.
    if any(decimal(r['venue_realized_pnl'])!=0 and tid not in matched_pnl for tid,r in expected.items()):
        return {**base,'reason':'NATIVE_REALIZED_PNL_UNCONFIRMED'}
    result={**base,'status':'OBSERVED','reason':None,'begin_ms':begin,'end_ms':end,
            'instrument_id':item['instrument_id'],'observed_at':now,
            'records':sorted(records,key=lambda r:(r['at_ms'],r['income_type'],r['transaction_id'])),
            'amounts_by_type_currency':{kind:{a:str(v) for a,v in values.items()} for kind,values in totals.items()}}
    return {**result,'evidence_hash':digest(result)}


def hyperliquid_equity_settlement(wallet,item,observations,projection,now):
    """Read native XYZ cashflow receipts, without interpreting closedPnl as gross or net."""
    base={'status':'UNAVAILABLE','funding_coverage':'NOT_RECONCILED',
          'net_pnl_usd':None,'orders_authorized':False}
    if (item.get('dex')!='xyz' or item.get('venue_metadata',{}).get('collateral_token_index')!=0
            or item.get('contract_multiplier')!=1 or item.get('instrument_type')!='PERPETUAL'):
        return {**base,'reason':'NATIVE_SETTLEMENT_CURRENCY_UNCONFIRMED'}
    if projection.get('status')!='NATIVE_RECEIPTS_COMPLETE' or projection.get('quantity') is None or decimal(projection['quantity']):
        return {**base,'reason':'POSITION_NOT_RECONCILED_FLAT'}
    receipts=[r for proof in observations.values() for r in proof.get('fill_receipts',[])]
    symbol=item['venue_symbol'];prefix=f'hyperliquid:{symbol}:'
    if not receipts or any(not r['fill_id'].startswith(prefix) or r.get('venue_closed_pnl') is None for r in receipts):
        return {**base,'reason':'NATIVE_SETTLEMENT_RECEIPTS_UNAVAILABLE'}
    expected={r['fill_id'][len(prefix):]:r for r in receipts}
    begin=min(round(r['at']*1000) for r in receipts)
    end=max(round(r['at']*1000) for r in receipts)
    if len(expected)!=len(receipts) or not 0<=begin<end<=now*1000:
        return {**base,'reason':'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE'}
    address=_hyperliquid_address(wallet)
    def read(kind,left,right,**extra):
        return _payload(requests.post(HYPERLIQUID_INFO,json={'type':kind,'user':address,
            'startTime':left,'endTime':right,**extra},timeout=REQUEST_TIMEOUT,allow_redirects=False))
    trades=read_windows(lambda l,r:read('userFillsByTime',l,r,aggregateByTime=False),begin,end,limit=500)
    funding=read_windows(lambda l,r:read('userFunding',l,r),begin,end,limit=500)
    if trades is None or funding is None:
        return {**base,'reason':'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE'}
    seen=set();native_fills=[]
    for row in trades:
        if row['coin']!=symbol:
            continue
        tid=str(row['tid']);r=expected.get(tid)
        if (not r or tid in seen or str(row['oid'])!=r['order_id']
                or int(row['time'])!=round(r['at']*1000)
                or decimal(row['sz'])!=decimal(r['quantity']) or decimal(row['px'])!=decimal(r['price'])
                or row['feeToken']!=r['fee_currency'] or decimal(row['fee'])!=decimal(r['fee'])
                or decimal(row['closedPnl'])!=decimal(r['venue_closed_pnl'])):
            return {**base,'reason':'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED'}
        seen.add(tid)
        native_fills.append({'fill_id':r['fill_id'],'at_ms':int(row['time']),
                             'closed_pnl_reported':str(decimal(row['closedPnl'])),'settlement_currency':'USDC',
                             'fee':r['fee'],'fee_currency':r['fee_currency']})
    if seen!=set(expected):
        return {**base,'reason':'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED'}
    events=[];ids=set()
    for row in funding:
        delta=row['delta']
        if delta.get('coin')!=symbol:
            continue
        at=int(row['time']);identifier=(at,row['hash'])
        if delta.get('type')!='funding' or identifier in ids or not begin<at<end:
            return {**base,'reason':'FUNDING_BOUNDARY_OR_SCOPE_UNCONFIRMED'}
        ids.add(identifier)
        events.append({'transaction_id':row['hash'],'at_ms':at,'currency':'USDC',
                       'amount':str(decimal(delta['usdc'])),'quantity':str(decimal(delta['szi'])),
                       'funding_rate':str(decimal(delta['fundingRate']))})
    return {**base,'status':'OBSERVED','reason':'NATIVE_FUNDING_COVERAGE_AND_PNL_SEMANTICS_UNCONFIRMED',
            'instrument_id':item['instrument_id'],'begin_ms':begin,'end_ms':end,'observed_at':now,
            'native_fills':native_fills,'funding_receipts':events,
            'observed_funding_usdc':str(sum((decimal(r['amount']) for r in events),decimal(0)))}


def native_equity_settlement(wallet,item,observations,projection,now):
    if item['venue']=='hyperliquid':
        return hyperliquid_equity_settlement(wallet,item,observations,projection,now)
    return binance_equity_settlement(wallet,item,observations,projection,now)


def value_binance_equity_settlement(connection,item,outcome,fees,known_at):
    """Close actual native accounting only when the official funding window
    and authenticated income match; no inferred fees or stablecoin peg."""
    from collections import Counter
    from services.canonical_market.equity_market import EquityRepository
    from services.trading_plans.equity_shadow import funding_window_keys
    if outcome.get('status')!='OBSERVED' or item['venue']!='binance':
        return outcome
    if fees.get('status')!='COMPLETE' or fees.get('fees_usd') is None:
        return {**outcome,'reason':'NATIVE_FEE_FX_UNAVAILABLE'}
    begin,end=outcome['begin_ms'],outcome['end_ms']
    if begin>=end or end>=known_at*1000:
        return {**outcome,'reason':'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE'}
    windows=list(EquityRepository().client.query("""
        SELECT toUnixTimestamp64Milli(starts_at) AS start_ms,
          toUnixTimestamp64Milli(ends_at) AS end_ms,event_keys,response_hash
        FROM equity_market.market_funding_windows
        WHERE instrument_id={instrument:String}
          AND starts_at<=fromUnixTimestamp({end:Int64})
          AND ends_at>fromUnixTimestamp({start:Int64})
          AND received_at>=ends_at AND received_at<=fromUnixTimestamp({known:Int64})
        ORDER BY starts_at,ends_at,received_at DESC,response_hash DESC
        LIMIT 1 BY starts_at,ends_at
    """,parameters={'instrument':item['instrument_id'],'start':max(0,(begin-1)//1000),
        'end':end//1000,'known':known_at}).named_results())
    expected=funding_window_keys(windows,max(0,(begin-1)//1000),end//1000)
    actual=Counter(r['at_ms'] for r in outcome['records'] if r['income_type']=='FUNDING_FEE')
    if (expected is None or any(ms in (begin,end) for ms,_ in expected)
            or actual!=Counter(ms for ms,_ in expected if begin<ms<end)):
        return {**outcome,'reason':'NATIVE_FUNDING_COVERAGE_UNCONFIRMED'}
    total=decimal(0)
    valued=[]
    for r in outcome['records']:
        at=r['at_ms']//1000
        amount=decimal(r['amount'])
        currency=r['currency']
        if not amount:
            fx=fx_at=None
        elif currency=='USD':
            fx=decimal(1)
            fx_at=at
        else:
            quote=connection.execute(text("""
                SELECT quote_to_usd,observed_at FROM quant_equity_quote_fx
                WHERE currency=:currency AND observed_at BETWEEN :at-120 AND :at
                  AND received_at<=:known
                ORDER BY observed_at DESC,received_at DESC,source LIMIT 1
            """),{'currency':currency,'at':at,'known':known_at}).mappings().one_or_none()
            if not quote or decimal(quote['quote_to_usd'])<=0:
                return {**outcome,'reason':'NATIVE_SETTLEMENT_FX_UNAVAILABLE'}
            fx=decimal(quote['quote_to_usd'])
            fx_at=quote['observed_at']
        usd=amount*fx if fx is not None else decimal(0)
        total+=usd
        valued.append({**r,'amount_usd':str(usd),'fx':str(fx) if fx is not None else None,'fx_observed_at':fx_at})
    net=total-decimal(fees['fees_usd'])
    accounting={'instrument_id':item['instrument_id'],'begin_ms':begin,'end_ms':end,
                'records':valued,'fee_receipts':sorted(fees.get('receipts',[]),key=lambda r:r['fill_id']),
                'fees_usd':fees['fees_usd'],'realized_net_pnl':str(net)}
    return {**outcome,**accounting,'status':'COMPLETE','reason':None,
            'funding_coverage':'COMPLETE','net_pnl_usd':str(net),'outcome_hash':digest(accounting)}



def reconcile_equity_family(owner,account,root_id,*,lease):
    """Reuse the existing two-phase observation transaction for equity.

    The original journal state remains authoritative. Never interpret a
    prepared-but-unsent intent as a venue order, and never promote protection.
    """
    from services.canonical_market.source import require_market_instrument
    if not owns_dispatch() or not lease.owned():
        raise ValueError('NATIVE_LIVE_RECONCILIATION_DISABLED')
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        binding,wallet=scope(connection,owner,account,market_type='US_EQUITY')
        root,rows=family(connection,account,root_id)
        instrument=root['payload'].get('instrument_id')
        item=require_market_instrument('US_EQUITY',instrument,connection=connection)
        for row in rows:
            p=row['payload']
            if (p.get('market_type')!='US_EQUITY' or p.get('instrument_id')!=instrument
                    or p.get('identity_binding_id')!=binding['identity_binding_id']
                    or p.get('capital_identity_digest')!=binding['canonical_identity_digest']
                    or p.get('exchange')!=binding['exchange']
                    or row['strategy_version_id']!=root['strategy_version_id']):
                raise ValueError('EQUITY_LIVE_POSITION_LINEAGE_CHANGED')
            if row['state']=='INTENT_READY' or p.get('native_submission_phase')=='PREPARED_NOT_DISPATCHED':
                raise ValueError('EQUITY_LIVE_ORDER_NOT_DISPATCHED')
        frozen=digest(rows)
    verify(binding,wallet)
    observations={row['id']:observe_equity_receipt(binding,wallet,row,item) for row in rows}
    projection=project_equity_family(root,rows,observations)
    # A display refresh reads actual funding, without downloading the same
    # authenticated fills again or reconstructing the exchange's settlement.
    receipts=[r for proof in observations.values() for r in proof.get('fill_receipts',[])]
    cashflows=projection.get('venue_cashflows')
    if cashflows is not None and receipts:
        cashflows['reported_pnl_currency']=(item.get('quote_currency') if item['venue']=='binance'
            else 'USDC' if item.get('venue_metadata',{}).get('collateral_token_index')==0 else None)
        begin=min(round(r['at']*1000) for r in receipts)
        end=max(round(r['at']*1000) for r in receipts) if projection['quantity']=='0' else int(time.time()*1000)
        symbol=item['venue_symbol']
        try:
            if item['venue']=='binance':
                get=_binance_reader(wallet,synchronize=True)
                funding=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/income',
                    symbol=symbol,incomeType='FUNDING_FEE',startTime=left,endTime=right,limit=1000),
                    begin,end,limit=1000)
                records=None if funding is None else {
                    str(r['tranId']):{'at_ms':int(r['time']),'currency':r['asset'],'amount':r['income']}
                    for r in funding if r['symbol']==symbol and r['incomeType']=='FUNDING_FEE'}
            else:
                address=_hyperliquid_address(wallet)
                funding=read_windows(lambda left,right:_payload(requests.post(HYPERLIQUID_INFO,json={
                    'type':'userFunding','user':address,'startTime':left,'endTime':right},
                    timeout=REQUEST_TIMEOUT,allow_redirects=False)),begin,end,limit=500)
                records=None if funding is None else {
                    f"{r['time']}:{r['hash']}":{'at_ms':int(r['time']),'currency':'USDC' if item.get('venue_metadata',{}).get('collateral_token_index')==0 else None,
                        'amount':r['delta']['usdc']}
                    for r in funding if r['delta'].get('coin')==symbol}
            cashflows['funding_receipts']=None if records is None else list(records.values())
        except (requests.RequestException,ValueError,KeyError,TypeError,OSError):
            cashflows['funding_receipts']=None
        cashflows['funding_scope']='VENUE_SYMBOL_TIME_WINDOW'
        cashflows['funding_begin_ms']=begin
        cashflows['funding_end_ms']=end
    observed_at=datetime.now(timezone.utc).isoformat()
    with trading_write_engine().begin() as connection:
        current_binding,current_wallet=scope(connection,owner,account,lock=True,market_type='US_EQUITY')
        _,current_rows=family(connection,account,root_id,lock=True)
        if (not owns_dispatch() or not lease.owned() or current_binding!=binding
                or current_wallet!=wallet or digest(current_rows)!=frozen):
            raise ValueError('LIVE_RECONCILIATION_SCOPE_CHANGED')
        # The read-only report uses native fee currencies. Historical FX and
        # public funding coverage are not prerequisites for display.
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
    return {'market_type':'US_EQUITY','root_id':root_id,'observed_orders':len(rows),
            'receipt_status':projection['status'],'orders_submitted':0,'orders_authorized':False}


def read_windows(fetch,begin,end,*,limit,window_ms=6*86400*1000):
    """Inclusive millisecond windows, bisect saturated pages.

    A saturated single millisecond cannot be resolved by a time cursor.
    Return None instead of asserting complete coverage.
    """
    if begin<0 or end<begin:
        raise ValueError('LIVE_RECEIPT_WINDOW_INVALID')
    pending=[]
    cursor=begin
    while cursor<=end:
        right=min(end,cursor+window_ms-1)
        pending.append((cursor,right))
        cursor=right+1
    output=[]
    while pending:
        left,right=pending.pop()
        page=fetch(left,right)
        if not isinstance(page,list):
            return None
        if len(page)<limit:
            if any(not left<=int(row['time'])<=right for row in page):
                return None
            output.extend(page)
        elif left==right:
            return None
        else:
            middle=(left+right)//2
            pending.extend(((middle+1,right),(left,middle)))
    return sorted(output,key=lambda row:int(row['time']))





def fill_receipts(source, wallet, journal, observed, *, native=False):
    order_id = observed.get('order_id')
    if order_id is None:
        return None
    payload = journal['payload']
    symbol = payload['intent']['symbol']
    if source == 'binance':
        pair = symbol if native or symbol.endswith('USDT') else symbol+'USDT'
        get = _binance_reader(wallet, synchronize=True)
        if native:
            # PAPI UM documents symbol/time windows, not orderId. Query the
            # original submitted interval and filter by actual orderId locally.
            submitted=payload.get('submitted_at')
            if submitted is None:
                return None
            trades=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
                symbol=pair,startTime=left,endTime=right,limit=1000),
                int(submitted*1000),int(time.time()*1000),limit=1000)
        else:
            trades=get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
                       symbol=pair,orderId=order_id,limit=1000)
        if not isinstance(trades,list):
            return None
        if not native and len(trades)>=1000:
            trades=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
                symbol=pair,startTime=left,endTime=right,limit=1000),
                int(payload['submitted_at']*1000),int(time.time()*1000),limit=1000)
            if trades is None:
                return None
        matched = [row for row in trades if str(row.get('orderId'))==str(order_id)]
        if any(row['symbol']!=pair or (not native and row.get('commissionAsset')!='USDT') for row in matched):
            return None
        if native and any(not row.get('commissionAsset') or row.get('side','').lower()!=payload.get('native_side')
                or row.get('positionSide')!='BOTH' for row in matched):
            return None
        return [{'fill_id':f"binance:{pair}:{row['id']}",'quantity':str(row['qty']),
                 'price':str(row['price']),'fee':str(row['commission']),'at':int(row['time'])/1000,
                 **({'fee_currency':row['commissionAsset'],'order_id':str(order_id),
                     'venue_realized_pnl':str(row['realizedPnl']) if row.get('realizedPnl') is not None else None} if native else {})}
                for row in matched]
    if source != 'hyperliquid':
        raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
    def fetch(left,right):
        return _payload(requests.post(HYPERLIQUID_INFO,json={
            'type':'userFillsByTime','user':_hyperliquid_address(wallet),
            'startTime':left,'endTime':right,'aggregateByTime':False},
            timeout=REQUEST_TIMEOUT,allow_redirects=False))
    reply=read_windows(fetch,int(payload['submitted_at']*1000),int(time.time()*1000),limit=500)
    if reply is None:
        return None
    matched=[row for row in reply if str(row.get('oid'))==str(order_id) and row.get('coin')==symbol]
    if not native and any(row.get('feeToken')!='USDC' for row in matched):
        return None
    if native and any(not row.get('feeToken') or row.get('side')!=('B' if payload.get('native_side')=='buy' else 'A')
                      for row in matched):
        return None
    return [{'fill_id':f"hyperliquid:{symbol}:{row['tid']}",'quantity':str(row['sz']),
             'price':str(row['px']),'fee':str(row['fee']),'at':int(row['time'])/1000,
             **({'fee_currency':row['feeToken'],'order_id':str(order_id),
                 'venue_closed_pnl':str(row['closedPnl']) if row.get('closedPnl') is not None else None} if native else {})}
            for row in matched]




def closed_result(source,wallet,symbol,ledger):
    if decimal(ledger['quantity'])!=0 or not ledger.get('fills'):
        return {'status':'POSITION_NOT_CLOSED'}
    fills=ledger['fills']
    begin=int(min(f['at'] for f in fills)*1000)
    end=int(max(f['at'] for f in fills)*1000)+1
    expected={f['fill_id'] for f in fills}
    if source=='binance':
        pair=symbol if symbol.endswith('USDT') else symbol+'USDT'
        get=_binance_reader(wallet,synchronize=True)
        trades=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
            symbol=pair,startTime=left,endTime=right,limit=1000),begin,end,limit=1000)
        records=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/income',
            symbol=pair,incomeType='FUNDING_FEE',startTime=left,endTime=right,limit=1000),begin,end,limit=1000)
        if trades is None or records is None:
            return {'status':'FUNDING_OR_FILL_COVERAGE_INCOMPLETE'}
        ids=[f"binance:{pair}:{r['id']}" for r in trades if r['symbol']==pair]
        actual=set(ids)
        if any(r.get('asset')!='USDT' or r.get('symbol')!=pair or r.get('incomeType')!='FUNDING_FEE' for r in records):
            return {'status':'FUNDING_CURRENCY_OR_SCOPE_UNCONFIRMED'}
        funding=[{'id':str(r['tranId']),'at':int(r['time']),'amount':str(decimal(r['income']))}
                 for r in records]
    elif source=='hyperliquid':
        address=_hyperliquid_address(wallet)
        def read(kind,left,right,**extra):
            return _payload(requests.post(HYPERLIQUID_INFO,json={'type':kind,'user':address,
                'startTime':left,'endTime':right,**extra},timeout=REQUEST_TIMEOUT,allow_redirects=False))
        trades=read_windows(lambda left,right:read('userFillsByTime',left,right,aggregateByTime=False),
                            begin,end,limit=500)
        records=read_windows(lambda left,right:read('userFunding',left,right),begin,end,limit=500)
        if trades is None or records is None:
            return {'status':'FUNDING_OR_FILL_COVERAGE_INCOMPLETE'}
        ids=[f"hyperliquid:{symbol}:{r['tid']}" for r in trades if r['coin']==symbol]
        actual=set(ids)
        funding=[{'id':str(r['hash']),'at':int(r['time']),'amount':str(decimal(r['delta']['usdc']))}
                 for r in records if r.get('delta',{}).get('coin')==symbol]
    else:
        raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
    if actual!=expected or len(ids)!=len(actual) or len({r['id'] for r in funding})!=len(funding):
        return {'status':'FUNDING_OR_FILL_LINEAGE_UNCONFIRMED'}
    # Exact fill-time boundary settlements cannot be assigned without the
    # original settlement sequencing. Keep them unresolved.
    if any(not begin<r['at']<end-1 for r in funding):
        return {'status':'FUNDING_BOUNDARY_UNCONFIRMED'}
    net=decimal(ledger['realized_gross_pnl'])-decimal(ledger['fees'])+sum(
        (decimal(r['amount']) for r in funding),decimal(0))
    result={'status':'COMPLETE','market_source':source,'symbol':symbol,'begin_ms':begin,'end_ms':end,
            'closed_at':(end-1)/1000,'fill_ids':sorted(expected),
            'funding':sorted(funding,key=lambda r:(r['at'],r['id'])),
            'realized_net_pnl':str(net)}
    return {**result,'outcome_hash':digest(result)}





def confirmed_flat_exit(binding,wallet,root,ledger,owned_order_ids):
    """Only final closes with verified order IDs; no inferred external trades.

    Binance algoId-to-executed-order mapping is not present in the original
    reader, so that venue remains unresolved rather than guessing identity.
    """
    if binding['exchange']!='hyperliquid' or not owned_order_ids or not ledger.get('fills'):
        return None
    symbol=root['payload']['intent']['symbol']
    quantity=decimal(ledger['quantity'])
    if not quantity:
        return None
    last=max(f['at'] for f in ledger['fills'])
    begin=int(last*1000)+1
    previous=root['payload'].get('native_protection_exit_receipts')
    end=int(max(item['at'] for item in previous)*1000) if previous else int(time.time()*1000)
    if end<begin:
        return None
    def fetch(left,right):
        return _payload(requests.post(HYPERLIQUID_INFO,json={
            'type':'userFillsByTime','user':_hyperliquid_address(wallet),
            'startTime':left,'endTime':right,'aggregateByTime':False},
            timeout=REQUEST_TIMEOUT,allow_redirects=False))
    raw=read_windows(fetch,begin,end,limit=500)
    if raw is None:
        return None
    matched=[r for r in raw if r.get('coin')==symbol]
    if not matched or any(str(r.get('oid')) not in owned_order_ids for r in matched):
        return None
    # The actual venue start position must agree with the current reconstructed
    # quantity at every step, and no fill may cross zero or open new risk.
    state=ledger
    receipts=[]
    seen={f['fill_id'] for f in state['fills']}
    for item in sorted(matched,key=lambda r:(int(r['time']),int(r['tid']))):
        current=decimal(state['quantity'])
        identifier=f"hyperliquid:{symbol}:{item['tid']}"
        size=decimal(item['sz'])
        if (not current or identifier in seen or item.get('feeToken')!='USDC'
                or item.get('dir')!=('Close Long' if current>0 else 'Close Short')
                or item.get('side')!=('A' if current>0 else 'B')
                or decimal(item['startPosition'])!=current or not 0<size<=abs(current)):
            return None
        receipt={'fill_id':identifier,'order_id':str(item['oid']),'quantity':str(size),
                 'price':str(item['px']),'fee':str(item['fee']),'at':int(item['time'])/1000}
        state=apply_fill(state,action='CLOSE' if size==abs(current) else 'REDUCE',
                         quantity=size,price=receipt['price'],fee=receipt['fee'],at=receipt['at'],
                         fill_id=identifier,source_id=root['strategy_version_id'],
                         action_id='protection:'+receipt['order_id'])
        receipts.append(receipt)
        seen.add(identifier)
    if decimal(state['quantity'])!=0:
        return None
    old=root['payload'].get('native_protection_exit_receipts')
    if old is not None and old!=receipts:
        raise ValueError('LIVE_PROTECTION_EXIT_RECEIPTS_CHANGED')
    return {'ledger':state,'receipts':receipts}

def venue_closed_result(source,wallet,root):
    symbol=root['payload']['intent']['symbol']
    begin=int(root['payload']['submitted_at']*1000)
    end=int(time.time()*1000)
    if source=='binance':
        pair=symbol if symbol.endswith('USDT') else symbol+'USDT'
        get=_binance_reader(wallet,synchronize=True)
        records=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/income',
            symbol=pair,startTime=left,endTime=right,limit=1000),begin,end,limit=1000)
        if records is None:
            return None
        relevant=[r for r in records if r.get('symbol')==pair and
                  r.get('incomeType') in ('REALIZED_PNL','COMMISSION','FUNDING_FEE')]
        if not any(r.get('incomeType')=='REALIZED_PNL' for r in relevant) or any(r.get('asset')!='USDT' for r in relevant):
            return None
        pnl=sum((decimal(r['income']) for r in relevant),decimal(0))
        at=max(int(r['time']) for r in relevant)
    else:
        address=_hyperliquid_address(wallet)
        def read(kind,left,right,**extra):
            return _payload(requests.post(HYPERLIQUID_INFO,json={'type':kind,'user':address,
                'startTime':left,'endTime':right,**extra},timeout=REQUEST_TIMEOUT,allow_redirects=False))
        fills=read_windows(lambda left,right:read('userFillsByTime',left,right,aggregateByTime=False),
                            begin,end,limit=500)
        funding=read_windows(lambda left,right:read('userFunding',left,right),begin,end,limit=500)
        if fills is None or funding is None:
            return None
        fills=[f for f in fills if f['coin']==symbol]
        if not any('Close' in f.get('dir','') for f in fills):
            return None
        pnl=sum((decimal(f.get('closedPnl',0))-decimal(f['fee']) for f in fills),decimal(0))
        pnl+=sum((decimal(f['delta']['usdc']) for f in funding if f['delta'].get('coin')==symbol),decimal(0))
        at=max(int(f['time']) for f in fills)
    result={'status':'COMPLETE','scope':'VENUE_SYMBOL_INCOME','market_source':source,
            'symbol':symbol,'begin_ms':begin,'closed_at':at/1000,
            'realized_net_pnl':str(pnl),'fill_lineage':'NOT_REQUIRED_FOR_ORIGINAL_VENUE_PNL'}
    return {**result,'outcome_hash':digest(result)}
