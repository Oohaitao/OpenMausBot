"""Order reconciliation and protection recovery for the authorized capital account."""
import time
from datetime import datetime,timezone

from sqlalchemy import text
from requests.exceptions import RequestException
from redis.exceptions import RedisError

from services.evidence_hash import canonical_json,digest
from services.trading_engines.live_execution_gate import dispatch_enabled,gate
from services.trading_engines.live_capital import apply_closed_result,disable_mandate
from services.trading_engines.live_mandate import LiveLimits
from services.trading_engines.live_exchange_adapters import exchange_adapter,load_equity_contract
from services.trading_engines.live_executor import owned_protections
from services.trading_engines.live_mandate import scope,verify
from services.trading_engines.live_reconciliation import (family,observe_receipt,project_ledger,closed_result,confirmed_flat_exit,venue_closed_result,
    observe_equity_receipt,project_equity_family,native_equity_settlement,equity_fee_valuation,value_binance_equity_settlement)
from services.trading_engines.live_risk_observation import frozen_context
from services.trading_plans.position_kernel import decimal
from services.trading_engines.live_journal import same_quantity
from services.trading_risk_policy import configured_limits
from services.trading_settings import trading_write_engine
from services.trading_venue_positions import observe_positions,observe_open_orders


def _write(connection,account,row,state,payload):
    connection.execute(text("""
        UPDATE adaptive_execution_journal SET state=:state,payload=CAST(:payload AS json),updated_at=:stamp
        WHERE account_id=:account AND id=:id
    """),{'account':account,'id':row['id'],'state':state,'payload':canonical_json(payload),
          'stamp':datetime.now(timezone.utc).isoformat()})




def compatible_binding(rows,binding):
    return all(row['payload'].get('identity_binding_id',binding['identity_binding_id'])==binding['identity_binding_id']
               and row['payload'].get('capital_identity_digest',binding['canonical_identity_digest'])==binding['canonical_identity_digest']
               and row['payload'].get('exchange',binding['exchange'])==binding['exchange'] for row in rows)


def _expected(root,rows,observations,quantity):
    quantity=decimal(quantity)
    intent=dict(root['payload']['intent'])
    filled_children=[r for r in rows if r['id']!=root['id'] and decimal(observations[r['id']]['filled_quantity'])>0]
    ordered=sorted(filled_children,key=lambda r:(r['payload']['submitted_at'],r['id']))
    for child in ordered:
        if child['payload']['position_action']=='ADD' and child['id'] not in root['payload'].get('applied_position_changes',{}):
            intent.update(stop_loss=child['payload']['intent']['stop_loss'],
                          take_profit=child['payload']['intent']['take_profit'])
    return quantity,intent,ordered


def recover_native_family(owner,account,root_id,*,lease,market_type='CRYPTO'):
    if not dispatch_enabled() or not lease.owned():
        raise ValueError('LIVE_RECOVERY_DISABLED_OR_LEASE_LOST')
    native=market_type=='US_EQUITY'
    engine=trading_write_engine()
    with engine.begin() as connection:
        binding,wallet=scope(connection,owner,account,market_type=market_type)
        root,all_rows=family(connection,account,root_id,include_management=True)
        rows=[row for row in all_rows if not row['payload'].get('management_action')]
        management=[row for row in all_rows if row['payload'].get('management_action')
                    and row['state'] in ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED')]
        if not compatible_binding(all_rows,binding):
            raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
        symbol=root['payload']['intent']['symbol']
        if any(row['strategy_version_id']!=root['strategy_version_id'] or
               row['payload']['intent']['symbol']!=symbol for row in all_rows):
            raise ValueError('LIVE_POSITION_LINEAGE_CHANGED')
        item=None
        if native:
            from services.canonical_market.source import require_market_instrument
            item=require_market_instrument(market_type,root['payload']['instrument_id'],connection=connection)
        gate(connection,owner,account,root['strategy_version_id'],symbol,closing=True,lease=lease,instrument=item)
        context=frozen_context(connection,owner,account,market_type=market_type)
        if any(j['id'] not in {r['id'] for r in all_rows}
                and j['payload'].get('intent',{}).get('symbol')==symbol
                and j['state'] in ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED','PROTECTED')
                for j in context['journals']):
            raise ValueError('LIVE_OTHER_SYMBOL_FAMILY_UNRESOLVED')
        frozen=digest(all_rows)
    verify(binding,wallet)
    if native:
        if any(row['state']=='INTENT_READY' or row['payload'].get('native_submission_phase')=='PREPARED_NOT_DISPATCHED' for row in rows):
            raise ValueError('EQUITY_LIVE_ORDER_NOT_DISPATCHED')
        observations={row['id']:observe_equity_receipt(binding,wallet,row,item) for row in rows}
        projection=project_equity_family(root,rows,observations)
        native_scope={'native':True,'dexes':(item['dex'],)} if item['venue']=='hyperliquid' else {'native':True}
    else:
        observations={row['id']:observe_receipt(binding,wallet,row) for row in rows}
        projection=project_ledger(root,rows,observations)
        native_scope={}
    proof=observe_positions(binding['exchange'],wallet,**native_scope)
    orders=observe_open_orders(binding['exchange'],wallet,**native_scope)
    if proof['status']!='available' or orders['status']!='available':
        raise ValueError('LIVE_RECOVERY_OBSERVATION_UNAVAILABLE')
    matching=[p for p in proof['items'] if p['symbol']==symbol]
    if len(matching)>1 or (binding['exchange']=='hyperliquid' and any(not p['id'].startswith((item['dex'] if native else '')+':') for p in matching)) or (native and binding['exchange']=='binance' and any(p['id']!=symbol+':BOTH' for p in matching)):
        raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
    actual=decimal(matching[0]['quantity']) if matching else decimal(0)
    ledger=projection.get('ledger')
    protection=None
    reason=None
    quantity=None
    intent=None
    cost_pending=False
    protection_exit=None
    venue_exit=None
    children=[]
    owned=owned_protections(all_rows,root_id)
    if native:
        if projection.get('quantity') is None:
            reason='LIVE_FILL_LEDGER_RECONCILIATION_REQUIRED'
        else:
            quantity,intent,children=_expected(root,rows,observations,projection['quantity'])
            if actual!=quantity:
                reason='LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR'
    elif projection['status']=='NO_CONFIRMED_FILLS':
        if actual:
            reason='LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR'
        quantity=decimal(0)
    elif projection['status']!='ACTUAL_FILL_LEDGER_FUNDING_SEPARATE' or not ledger:
        # Known cumulative quantities and ownership are enough to restore
        # protection. Missing fee receipts still block new risk and final PnL.
        if all(proof['assessment']['terminal'] and not proof['assessment']['blockers']
               and proof.get('filled_quantity') is not None for proof in observations.values()):
            total=decimal(observations[root_id]['filled_quantity'])
            for child in rows:
                if child['id']==root_id:
                    continue
                action=child['payload']['position_action']
                if action not in ('ADD','REDUCE','CLOSE'):
                    raise ValueError('LIVE_POSITION_ACTION_INVALID')
                total+=decimal(observations[child['id']]['filled_quantity'])*(1 if action=='ADD' else -1)
            if total<0:
                raise ValueError('LIVE_POSITION_REDUCTION_EXCEEDS_OWNERSHIP')
            signed=total*(1 if root['payload']['intent']['operation']=='buy' else -1)
            quantity,intent,children=_expected(root,rows,observations,signed)
            cost_pending=True
            if not same_quantity(actual,quantity):
                reason='LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR'
        else:
            reason='LIVE_FILL_LEDGER_RECONCILIATION_REQUIRED'
    else:
        quantity,intent,children=_expected(root,rows,observations,ledger['quantity'])
        if not same_quantity(actual,quantity) and actual==0 and quantity:
            protection_exit=confirmed_flat_exit(binding,wallet,root,ledger,owned)
            if protection_exit:
                ledger=protection_exit['ledger']
                projection={**projection,'ledger':ledger,'protection_exit_receipts':protection_exit['receipts']}
                quantity=decimal(ledger['quantity'])
        if not same_quantity(actual,quantity):
            reason='LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR'
    # OpenMausBot Quant closes an owned protected position using actual venue
    # symbol income when the position is flat. Preserve incomplete ledger evidence.
    known_flat=not actual and (root['state']=='PROTECTED' or root['payload'].get('position_closed_observed_at')
                       or (root['payload'].get('exchange_result') or {}).get('protected'))
    if known_flat and not native:
        if reason or cost_pending or (quantity and not protection_exit):
            venue_exit=root['payload'].get('native_closed_result') if root['payload'].get('capital_outcome_hash') else venue_closed_result(binding['exchange'],wallet,root)
            if venue_exit and venue_exit.get('status')=='COMPLETE':
                quantity=decimal(0)
                intent=root['payload']['intent']
                reason=None
                cost_pending=False
                projection={**projection,'funding_coverage':'VENUE_SYMBOL_INCOME','ledger_coverage':'INCOMPLETE'}
    if reason is None and quantity:
        quantity=actual
    if len(management)>1:
        reason='LIVE_PROTECTION_CHANGE_CONFLICT'
    change=management[0] if len(management)==1 else None
    if change and reason is None:
        p=change['payload']
        if p.get('expected_parent_revision',root['payload'].get('position_revision',0))!=root['payload'].get('position_revision',0) or (quantity and decimal(p['quantity'])!=abs(quantity)):
            reason='LIVE_PROTECTION_CHANGE_REVISION_CHANGED'
        elif quantity:
            intent=p['intent']
    if reason is None and (quantity or any(o['symbol']==symbol for o in orders['items'])):
        new_children=[child for child in children if child['id'] not in root['payload'].get('applied_position_changes',{})]
        previous=next((row for row in all_rows if row['id']==root['payload'].get('protection_revision')),None)
        latest=change or (new_children[-1] if new_children else previous or (children[-1] if children else root))
        def check_recovery_scope():
            with engine.begin() as connection:
                _,current_wallet,_,_,limits,_=gate(connection,owner,account,root['strategy_version_id'],
                    symbol,closing=True,lease=lease,expected_binding=binding,instrument=item)
                if current_wallet!=wallet:
                    raise ValueError('LIVE_CAPITAL_IDENTITY_CHANGED')
                if native and quantity:
                    configured_limits(connection,account)
                    return limits.max_slippage
        slippage=None
        def guard(*,closing):
            if not closing:
                raise ValueError('LIVE_RECOVERY_REDUCE_ONLY')
            current_slippage=check_recovery_scope()
            if slippage is not None and current_slippage<slippage:
                raise ValueError('LIVE_EXECUTION_CONTEXT_CHANGED')
            fresh=observe_positions(binding['exchange'],wallet,**native_scope)
            positions=[p for p in fresh['items'] if p['symbol']==symbol]
            if (fresh['status']!='available' or len(positions)>1
                    or (decimal(positions[0]['quantity']) if positions else decimal(0))!=quantity):
                raise ValueError('LIVE_PROTECTION_POSITION_CHANGED')
        contract=load_equity_contract(item) if native else None
        adapter=exchange_adapter(binding,wallet,guard,owned_protection_ids=owned,
                                 timeout=context['rules'].exchange_request_timeout_seconds,contract=contract)
        try:
            if quantity:
                protection_intent=intent
                if native:
                    slippage=check_recovery_scope()
                    protection_intent={**intent,'protection_slippage':slippage}
                protection=adapter.protect(symbol,abs(quantity),quantity>0,protection_intent,latest['client_order_id'])
                if not protection or protection['status']!='protected':
                    reason='LIVE_PROTECTION_NOT_CONFIRMED'
            else:
                residual=[o for o in orders['items'] if o['symbol']==symbol]
                # Never clear unknown or regular orders, even for a flat position.
                if any(not o['reduce_only'] or o['trigger_price'] is None or str(o['order_id']) not in owned for o in residual):
                    raise ValueError('LIVE_FLAT_POSITION_EXTERNAL_ORDER_CONFLICT')
                for order in residual:
                    adapter.cancel_owned_protection(symbol,order)
                final=observe_open_orders(binding['exchange'],wallet,**native_scope)
                if final['status']!='available' or any(o['symbol']==symbol for o in final['items']):
                    raise ValueError('LIVE_FLAT_POSITION_PROTECTION_CLEANUP_UNCONFIRMED')
        except (ValueError,RuntimeError,KeyError,TypeError,RequestException,RedisError) as error:
            reason=type(error).__name__
    outcome=venue_exit or (root['payload'].get('native_closed_result') if root['payload'].get('capital_outcome_hash') else None)
    if native and reason is None and quantity==0 and any(decimal(r['filled_quantity']) for r in observations.values()):
        outcome=native_equity_settlement(wallet,item,observations,projection,int(time.time()))
    elif not native and reason is None and quantity==0 and not outcome and (ledger or known_flat):
        try:
            outcome=closed_result(binding['exchange'],wallet,symbol,ledger) if ledger else {'status':'FILL_COST_RECONCILIATION_REQUIRED'}
        except (ValueError,KeyError,TypeError,RequestException) as error:
            outcome={'status':'FUNDING_OBSERVATION_UNAVAILABLE','error':type(error).__name__}
        if outcome.get('status')!='COMPLETE':
            fallback=venue_closed_result(binding['exchange'],wallet,root)
            if fallback:
                outcome=fallback
    root_state=None
    with engine.begin() as connection:
        current_binding,current_wallet=scope(connection,owner,account,lock=True,market_type=market_type)
        _,current_rows=family(connection,account,root_id,lock=True,include_management=True)
        if (not dispatch_enabled() or not lease.owned() or current_binding!=binding
                or current_wallet!=wallet or digest(current_rows)!=frozen):
            raise ValueError('LIVE_RECOVERY_CONTEXT_CHANGED')
        if native:
            known_at=int(time.time())
            projection['fee_valuation']=equity_fee_valuation(connection,observations,known_at)
            if outcome:
                outcome=value_binance_equity_settlement(connection,item,outcome,projection['fee_valuation'],known_at)
        for row in current_rows:
            if row['payload'].get('management_action'):
                if change and row['id']==change['id']:
                    managed={**row['payload']}
                    if reason:
                        managed['reconcile_error']=reason
                    elif protection:
                        managed['protection_result']=protection
                        managed.pop('reconcile_error',None)
                    elif not quantity:
                        managed['resolution']='POSITION_ALREADY_FLAT'
                    _write(connection,account,row,'RECONCILIATION_REQUIRED' if reason else 'RECONCILED',managed)
                continue
            receipt=observations[row['id']]
            payload={**row['payload'],'native_reconciliation':receipt}
            if receipt.get('fill_cost_status')=='COMPLETE':
                payload.update(fill_receipts=receipt.get('fill_receipts',[]),fill_cost_status='COMPLETE')
            if row['id']==root_id and known_flat:
                payload['position_closed_observed_at']=payload.get('position_closed_observed_at') or int(time.time())
            if reason:
                if row['id']==root_id or row['state'] in ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED'):
                    state='RECONCILIATION_REQUIRED'
                else:
                    state=row['state']
                payload['reconcile_error']=reason
                if row['id']==root_id:
                    payload['native_fill_ledger']=projection
                    if protection and protection.get('status')=='protected':
                        payload['native_pending_protection']={
                            'proof':protection,'client_order_id':latest['client_order_id'],
                            'quantity':str(abs(quantity))}

                if row['id']==root_id:
                    root_state=state
                _write(connection,account,row,state,payload)
                continue
            if row['id']==root_id and (venue_exit or (known_flat and outcome and outcome['status']=='COMPLETE')):
                venue_exit=venue_exit or outcome
                payload.update(native_fill_ledger=projection,native_closed_result=venue_exit,
                               realized_pnl=venue_exit['realized_net_pnl'],
                               reconciliation={**(payload.get('reconciliation') or {}),'filled_quantity':'0','protected':False})
                payload=apply_closed_result(connection,owner,account,payload,
                    LiveLimits.model_validate(context['settings']['limits']),venue_exit)
                payload.pop('reconcile_error',None)
                root_state='RECONCILED'
                _write(connection,account,row,root_state,payload)
                continue
            if receipt['filled_quantity'] is None or receipt['assessment']['blockers']:
                if row['id']!=root_id or not venue_exit:
                    payload['reconcile_error']='LIVE_ORDER_RECEIPT_UNAVAILABLE'
                    _write(connection,account,row,'RECONCILIATION_REQUIRED',payload)
                    if row['id']==root_id:
                        root_state='RECONCILIATION_REQUIRED'
                    continue
                # Use the recorded original acknowledgement without fabricating a fill.
                receipt={**receipt,**(payload.get('exchange_result') or {})}
                if receipt.get('filled_quantity') is None:
                    payload['reconcile_error']='LIVE_ORIGINAL_FILL_UNAVAILABLE'
                    _write(connection,account,row,'RECONCILIATION_REQUIRED',payload)
                    continue
            filled=decimal(receipt['filled_quantity'])
            result={'order_id':receipt['order_id'],'filled_quantity':str(filled),'terminal':True}
            if row['id']==root_id:
                original={**(payload.get('exchange_result') or {}),**result}
                applied={child['id']:str(decimal(observations[child['id']]['filled_quantity'])) for child in children}
                old_changes=payload.get('applied_position_changes',{})
                changed=old_changes!=applied
                # Keep original order size/receipt distinct from net position.
                payload.update(exchange_result=original,reconciliation={**result,'filled_quantity':str(abs(quantity)),
                    'protection':protection},native_fill_ledger=projection,applied_position_changes=applied,
                    position_revision=payload.get('position_revision',0)+int(changed or bool(change and quantity)))
                if intent is not None:
                    payload['intent']=intent
                if ledger and not venue_exit:
                    payload.update(fill_ledger=ledger,additions=ledger.get('additions',0),
                        last_action_at=ledger['last_action_at'],intent=intent)
                if protection:
                    payload.pop('native_pending_protection',None)
                    payload['protection_result']=protection
                    if change:
                        payload['protection_revision']=change['id']
                    elif new_children:
                        payload['protection_revision']=new_children[-1]['id']
                    payload['reconciliation']['protected']=True
                if not quantity and (filled or venue_exit):
                    if protection_exit:
                        payload['native_protection_exit_receipts']=protection_exit['receipts']
                    payload['position_closed_observed_at']=payload.get('position_closed_observed_at') or int(time.time())
                    if outcome and native:
                        payload['native_fill_ledger']['native_settlement']=outcome
                        if outcome['status']=='COMPLETE':
                            payload['realized_pnl']=outcome['realized_net_pnl']
                            payload=apply_closed_result(connection,owner,account,payload,
                                LiveLimits.model_validate(context['settings']['limits']),outcome)
                    elif outcome:
                        payload['native_closed_result']=outcome
                        if outcome['status']=='COMPLETE':
                            payload['realized_pnl']=outcome['realized_net_pnl']
                            payload=apply_closed_result(connection,owner,account,payload,
                                LiveLimits.model_validate(context['settings']['limits']),outcome)
                state='PROTECTED' if quantity else ('RECONCILED' if outcome and outcome.get('status')=='COMPLETE' else 'RECONCILIATION_REQUIRED') if filled or venue_exit else 'CANCELLED'
            else:
                payload['reconciliation']=result
                state='RECONCILED' if filled else 'CANCELLED'
            payload.pop('reconcile_error',None)
            _write(connection,account,row,state,payload)
            if row['id']==root_id:
                root_state=state
        if reason:
            disable_mandate(connection,owner,account,reason,symbol=symbol)
        if not lease.owned():
            raise ValueError('LIVE_RECOVERY_LEASE_LOST')
    return {'root_id':root_id,'state':root_state or 'RECONCILIATION_REQUIRED',
            'reason':reason,'receipt_status':projection['status'],
            'closed_result_status':outcome['status'] if outcome else None}



def close_expired_position(owner,account,root_id,*,lease,market_type='CRYPTO'):
    """Original deterministic holding expiry, independent of model inference."""
    from services.trading_engines.live_executor import execute_intent
    from services.trading_engines.live_journal import existing
    with trading_write_engine().begin() as connection:
        binding,_=scope(connection,owner,account,lock=True,market_type=market_type)
        root,rows=family(connection,account,root_id,lock=True,include_management=True)
        if root['state']!='PROTECTED' or not compatible_binding(rows,binding):
            return None
        payload=root['payload']
        holding=payload.get('holding_policy')
        if not holding or time.time()<payload['submitted_at']+holding['max_holding_seconds']:
            return None
        revision=payload.get('position_revision',0)
        # Only an observed terminal zero-fill may create a subsequent attempt.
        # An unknown response remains owned by its original durable client ID.
        prefix=f'holding-expiry:{root_id}:{revision}'
        context=frozen_context(connection,owner,account,market_type=market_type)
        intent_id=prefix
        for attempt in range(context['rules'].recovery_retry_limit+1):
            intent_id=prefix if attempt==0 else f'{prefix}:{attempt}'
            saved=existing(connection,account,intent_id)
            if not saved:
                break
            if (saved['state']!='CANCELLED' or
                    (saved['payload'].get('reconciliation') or saved['payload'].get('exchange_result') or {}).get('filled_quantity') is None or
                    decimal((saved['payload'].get('reconciliation') or saved['payload'].get('exchange_result'))['filled_quantity'])!=0):
                return None
        else:
            return None
        intent={**payload['intent'],'operation':'close','position_action':'CLOSE',
                'portion':1,'expected_position_revision':revision,
                'reason':'MAX_HOLDING_EXPIRED'}
        version=root['strategy_version_id']
    return execute_intent(owner,account,version,intent_id,intent,lease=lease,deadline=time.time()+60)


def equity_protection_recovery(contract,prepared,actual_quantity,expected_quantity,orders,owned_ids):
    """Assess a scoped observation; never perform a cancellation or submission.

    A missing trigger may have filled, expired, or been submitted with an
    unknown outcome. Only a fully observed replacement pair permits listing
    older owned triggers as cancellation candidates.
    """
    instrument=contract['instrument_id']
    result={'market_type':'US_EQUITY','instrument_id':instrument,
            'orders_authorized':False,'protected':False,'cancel_candidates':[],'cancel_requests':[]}
    if (prepared['instrument_id']!=instrument or prepared['market_type']!='US_EQUITY'
            or decimal(actual_quantity)!=decimal(expected_quantity)):
        return {**result,'status':'POSITION_OR_SCOPE_MISMATCH'}
    quantity=decimal(actual_quantity)
    if not quantity:
        return {**result,'status':'FLAT_REQUIRES_EXIT_RECONCILIATION'}
    expected={}
    if contract['venue']=='binance' and prepared['transport']=='BINANCE_PAPI_UM':
        for p in prepared['parameters']:
            if p['symbol']!=contract['symbol'] or p['reduceOnly']!='true':
                raise ValueError('EQUITY_PROTECTION_SCOPE_MISMATCH')
            expected[p['clientAlgoId']]=(p['side'].lower(),decimal(p['quantity']),
                                        decimal(p['triggerPrice']),p['type'])
    elif contract['venue']=='hyperliquid' and prepared['transport']=='HYPERLIQUID_HIP3':
        for wire in prepared['action']['orders']:
            if wire['a']!=contract['asset'] or wire['r'] is not True:
                raise ValueError('EQUITY_PROTECTION_SCOPE_MISMATCH')
            trigger=wire['t']['trigger']
            expected[wire['c']]=('buy' if wire['b'] else 'sell',decimal(wire['s']),
                decimal(trigger['triggerPx']),'STOP_MARKET' if trigger['tpsl']=='sl' else 'TAKE_PROFIT_MARKET')
    else:
        raise ValueError('EQUITY_PROTECTION_SCOPE_MISMATCH')
    side='sell' if quantity>0 else 'buy'
    if (len(expected)!=2 or {v[3] for v in expected.values()}!={'STOP_MARKET','TAKE_PROFIT_MARKET'}
            or any(v[0]!=side or v[1]!=abs(quantity) for v in expected.values())):
        return {**result,'status':'PROTECTION_QUANTITY_OR_DIRECTION_MISMATCH'}
    owned={str(x) for x in owned_ids}
    candidates=[o for o in orders if o['symbol']==contract['symbol'] and o['trigger_price'] is not None]
    # Do not mistake manual triggers or an unclassified trigger for owned protection.
    if any(o['reduce_only'] is not True or
           (str(o['order_id']) not in owned and o['client_order_id'] not in expected) for o in candidates):
        return {**result,'status':'EXTERNAL_PROTECTION_CONFLICT'}
    confirmed={}
    for client,(expected_side,size,trigger,kind) in expected.items():
        found=[o for o in candidates if o['client_order_id']==client]
        if len(found)!=1:
            return {**result,'status':'PROTECTION_OUTCOME_UNCONFIRMED'}
        order=found[0]
        if (order['side']!=expected_side or order['order_type']!=kind
                or decimal(order['quantity'])!=size or decimal(order['trigger_price'])!=trigger):
            return {**result,'status':'PROTECTION_IDENTITY_CONFLICT'}
        confirmed[kind]=str(order['order_id'])
    if len(set(confirmed.values()))!=2:
        return {**result,'status':'PROTECTION_IDENTITY_CONFLICT'}
    older=[str(o['order_id']) for o in candidates if o['client_order_id'] not in expected]
    # Only old, owned orders, never an ambiguous duplicate ID or a member
    # of the newly observed protection pair.
    if len(set(older))!=len(older) or set(older)&set(confirmed.values()):
        return {**result,'status':'PROTECTION_IDENTITY_CONFLICT'}
    from services.trading_engines.live_exchange_adapters import prepare_equity_cancel
    cancel_requests=[prepare_equity_cancel(contract,oid) for oid in sorted(older)]
    return {**result,'cancel_requests':cancel_requests,'status':'REPLACEMENT_PAIR_OBSERVED' if older else 'PAIR_CONFIRMED',
            'protected':not older,'sl_order_id':confirmed['STOP_MARKET'],
            'tp_order_id':confirmed['TAKE_PROFIT_MARKET'],'cancel_candidates':older}


def observe_equity_protection(binding,wallet,root,rows,contract,prepared,projection):
    """Read exact native position and trigger orders on the verified identity."""
    from services.trading_venue_positions import (_binance_reader,BINANCE_PORTFOLIO_URL,
        BINANCE_POSITION_RISK,_hyperliquid_info,_hyperliquid_address)
    base=root['payload']
    if (base.get('market_type')!='US_EQUITY' or base.get('instrument_id')!=contract['instrument_id']
            or binding['exchange']!=contract['venue']
            or not compatible_binding(rows,binding)
            or base.get('capital_identity_digest')!=binding['canonical_identity_digest']
            or projection.get('instrument_id')!=contract['instrument_id']
            or projection.get('quantity') is None):
        raise ValueError('EQUITY_LIVE_PROTECTION_SCOPE_MISMATCH')
    if any(r['account_id']!=root['account_id'] or r['payload'].get('instrument_id')!=contract['instrument_id']
           or (r['id']!=root['id'] and r['payload'].get('parent_id')!=root['id']) for r in rows):
        raise ValueError('EQUITY_LIVE_POSITION_LINEAGE_CHANGED')
    verify(binding,wallet)
    symbol=contract['symbol']
    orders=[]
    if contract['venue']=='binance':
        get=_binance_reader(wallet,synchronize=True)
        positions=[p for p in get(BINANCE_POSITION_RISK) if p['symbol']==symbol and decimal(p['positionAmt'])]
        if len(positions)>1 or any(p.get('positionSide')!='BOTH' for p in positions):
            raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
        actual=decimal(positions[0]['positionAmt']) if positions else decimal(0)
        reply=get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/algo/openAlgoOrders',symbol=symbol)
        raw=reply['orders'] if isinstance(reply,dict) else reply
        for o in raw:
            if o['symbol']!=symbol:
                continue
            orders.append({'symbol':symbol,'order_id':str(o['algoId']),'client_order_id':o.get('clientAlgoId'),
                'side':o['side'].lower(),'order_type':o.get('orderType') or o.get('type'),
                'quantity':o['quantity'],'trigger_price':o['triggerPrice'],
                'reduce_only':o.get('reduceOnly') is True})
    else:
        address=_hyperliquid_address(wallet)
        state=_hyperliquid_info('clearinghouseState',address,contract['dex'])
        positions=[a['position'] for a in state['assetPositions'] if a['position']['coin']==symbol
                   and decimal(a['position']['szi'])]
        if len(positions)>1:
            raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
        actual=decimal(positions[0]['szi']) if positions else decimal(0)
        kinds={'Stop Market':'STOP_MARKET','Take Profit Market':'TAKE_PROFIT_MARKET'}
        for o in _hyperliquid_info('frontendOpenOrders',address,contract['dex']):
            if o['coin']!=symbol or not o.get('isTrigger'):
                continue
            orders.append({'symbol':symbol,'order_id':str(o['oid']),'client_order_id':o.get('cloid'),
                'side':'buy' if o['side']=='B' else 'sell' if o['side']=='A' else None,
                'order_type':kinds.get(o['orderType'],o['orderType']),'quantity':o['sz'],
                'trigger_price':o['triggerPx'],'reduce_only':o.get('reduceOnly') is True})
    return {**equity_protection_recovery(contract,prepared,actual,projection['quantity'],orders,
                owned_protections(rows,root['id'])),'observed_quantity':str(actual),'observed_at':int(time.time())}
