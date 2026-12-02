"""Read actual venue fill receipts using the existing authenticated clients."""
import requests
import time

from services.trading_engines.live_receipt_windows import read_windows

from services.trading_venue_positions import (
    BINANCE_PORTFOLIO_URL, HYPERLIQUID_INFO, REQUEST_TIMEOUT,
    _binance_reader, _hyperliquid_address, _payload,
)


def fill_receipts(source, wallet, journal, observed):
    order_id = observed.get('order_id')
    if order_id is None:
        return None
    payload = journal['payload']
    symbol = payload['intent']['symbol']
    if source == 'binance':
        pair = symbol if symbol.endswith('USDT') else symbol+'USDT'
        get = _binance_reader(wallet, synchronize=True)
        trades = get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
                     symbol=pair, orderId=order_id, limit=1000)
        if not isinstance(trades,list):
            return None
        if len(trades)>=1000:
            trades=read_windows(lambda left,right:get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/userTrades',
                symbol=pair,startTime=left,endTime=right,limit=1000),
                int(payload['submitted_at']*1000),int(time.time()*1000),limit=1000)
            if trades is None:
                return None
        matched = [row for row in trades if str(row.get('orderId'))==str(order_id)]
        if any(row['symbol']!=pair or row.get('commissionAsset')!='USDT' for row in matched):
            return None
        return [{'fill_id':f"binance:{pair}:{row['id']}",'quantity':str(row['qty']),
                 'price':str(row['price']),'fee':str(row['commission']),'at':int(row['time'])/1000}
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
    if any(row.get('feeToken')!='USDC' for row in matched):
        return None
    return [{'fill_id':f"hyperliquid:{symbol}:{row['tid']}",'quantity':str(row['sz']),
             'price':str(row['px']),'fee':str(row['fee']),'at':int(row['time'])/1000}
            for row in matched]
