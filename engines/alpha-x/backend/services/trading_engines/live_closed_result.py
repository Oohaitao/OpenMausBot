"""Original actual funding/fee outcome with explicit family coverage."""
import requests

from services.evidence_hash import digest
from services.trading_engines.live_receipt_windows import read_windows
from services.trading_plans.position_kernel import decimal
from services.trading_venue_positions import (BINANCE_PORTFOLIO_URL,HYPERLIQUID_INFO,REQUEST_TIMEOUT,
    _binance_reader,_hyperliquid_address,_payload)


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
