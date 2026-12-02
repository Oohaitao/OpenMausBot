"""Actual receipt accounting, adapted from the original live fill ledger."""
from .position_kernel import apply_fill,decimal
from services.trading_engines.live_journal import original_fill


def ingest(payload,receipts,cumulative_quantity):
    if receipts is None:
        return {**payload,'fill_cost_status':'RECEIPTS_NOT_CONFIRMED'}
    prior={r['fill_id']:r for r in payload.get('fill_receipts',[])}
    for receipt in receipts:
        if receipt['fill_id'] in prior and prior[receipt['fill_id']]!=receipt:
            raise ValueError('EXCHANGE_FILL_RECEIPT_CHANGED')
        if decimal(receipt['quantity'])<=0 or decimal(receipt['price'])<=0:
            raise ValueError('INVALID_FILL')
        decimal(receipt['fee'])
        prior[receipt['fill_id']]=receipt
    complete=sum((decimal(r['quantity']) for r in prior.values()),decimal(0))==decimal(cumulative_quantity)
    return {**payload,'fill_receipts':list(prior.values()),
            'fill_cost_status':'COMPLETE' if complete else 'RECEIPT_QUANTITY_INCOMPLETE'}


def rebuild(root,children):
    rows=[root,*[r for r in children if r['payload'].get('parent_id')==root['id']
                 and r['account_id']==root['account_id']]]
    active=[r for r in rows if not r['payload'].get('management_action') and original_fill(r['payload'])>0]
    payload=root['payload']
    if any(r['payload'].get('fill_cost_status')!='COMPLETE' for r in active):
        return {**payload,'ledger_status':'FILL_COST_RECONCILIATION_REQUIRED'}
    fills=[(r,fill) for r in active for fill in r['payload']['fill_receipts']]
    fills.sort(key=lambda pair:(pair[1]['at'],pair[1]['fill_id']))
    if len({fill['fill_id'] for _,fill in fills})!=len(fills):
        raise ValueError('EXCHANGE_FILL_RECEIPT_OWNERSHIP_CONFLICT')
    state={'direction':1 if payload['intent']['operation']=='buy' else -1,
           'funding_paid':str(payload.get('funding_paid',0))}
    for row,fill in fills:
        if row['strategy_version_id']!=root['strategy_version_id']:
            raise ValueError('POSITION_SOURCE_MISMATCH')
        action=row['payload'].get('position_action','CLOSE' if row['payload'].get('closing') else 'OPEN')
        original=action
        if action=='OPEN' and decimal(state.get('quantity',0)):
            action='ADD'
        if action=='CLOSE' and decimal(fill['quantity'])<abs(decimal(state.get('quantity',0))):
            action='REDUCE'
        state=apply_fill(state,action=action,quantity=fill['quantity'],price=fill['price'],
            fee=fill['fee'],at=fill['at'],fill_id=fill['fill_id'],source_id=root['strategy_version_id'],
            action_id=row['id'])
        if original=='OPEN' and action=='ADD':
            state['fills'][-1]['action']='OPEN'
    state['additions']=len({r['id'] for r in active if r['payload'].get('position_action')=='ADD'})
    return {**payload,'fill_ledger':state,'ledger_status':'ACTUAL_FILL_LEDGER_FUNDING_SEPARATE',
            'average_cost':state.get('avg_cost'),'realized_net_pnl':state.get('realized_net_pnl')}
