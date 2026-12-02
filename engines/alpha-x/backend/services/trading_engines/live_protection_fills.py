"""Associate actual venue-triggered protection fills to an already owned family."""
import time

import requests

from services.trading_engines.live_receipt_windows import read_windows
from services.trading_plans.position_kernel import apply_fill,decimal
from services.trading_venue_positions import HYPERLIQUID_INFO,REQUEST_TIMEOUT,_hyperliquid_address,_payload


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
