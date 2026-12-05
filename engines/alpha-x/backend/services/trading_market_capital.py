"""Read-only physical-wallet evidence; never an execution authorization.

One observation per verified venue identity, separate from the USD shadow ledger.
Incomplete scopes are explicit instead of assigning an unknown balance to zero.
"""
from hashlib import sha256
from time import time

from cryptography.fernet import InvalidToken
from requests.exceptions import RequestException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.trading_execution_identity import _wallet
from services.trading_venue_positions import (
    _binance_reader, _hyperliquid_info, _hyperliquid_address, _payload,
    BINANCE_PORTFOLIO_URL, BINANCE_POSITION_RISK, HYPERLIQUID_INFO,
    REQUEST_TIMEOUT, canonical_identity,
)
from services.trading_plans.position_kernel import decimal
from services.canonical_market.source import instrument_catalog
from services.canonical_market.equity_market import conversion_at
import requests


def _scope(connection,owner):
    rows=connection.execute(text("""
        SELECT b.account_id,b.exchange,b.canonical_identity_digest,a.market_type
        FROM exchange_account_bindings b JOIN accounts a ON a.id=b.account_id
        JOIN users u ON u.id=a.user_id
        WHERE a.user_id=:owner AND NOT a.is_deleted AND u.is_active='true'
          AND b.environment='mainnet' AND b.status='ACTIVE'
        ORDER BY b.exchange,b.account_id
    """),{'owner':owner}).mappings().all()
    groups={}
    for row in rows:
        key=(row['exchange'],row['canonical_identity_digest'])
        group=groups.setdefault(key,{'accounts':{},'wallets':{}})
        group['accounts'][row['account_id']]=row['market_type']
        wallet=_wallet(connection,row['exchange'],{'account':row['account_id']})
        if wallet:
            group['wallets'][row['account_id']]=wallet
    return groups


def native_position(venue,symbol,quantity,mark,observed_at,*,dex=None):
    return {'venue':venue,'venue_symbol':symbol,'dex':dex,'quantity':str(decimal(quantity)),
            'mark_price':None if mark is None else str(decimal(mark)),'observed_at':observed_at}


def native_order(venue,symbol,order_id,quantity,price,reduce_only,*,dex=None,price_kind='LIMIT',order_scope='REGULAR'):
    return {'venue':venue,'venue_symbol':symbol,'dex':dex,'order_id':str(order_id),
            'quantity':str(decimal(quantity)) if quantity is not None else None,
            'price':str(decimal(price)) if price is not None else None,
            'reduce_only':reduce_only is True,'price_kind':price_kind,'order_scope':order_scope,'observed_at':int(time())}


def observe_binance(wallet):
    get=_binance_reader(wallet,synchronize=True)
    account=get(BINANCE_PORTFOLIO_URL+'/papi/v1/account')
    observed=int(time())
    positions=[]
    for row in get(BINANCE_POSITION_RISK):
        q=decimal(row['positionAmt'])
        if q:
            positions.append(native_position('binance',row['symbol'],q,row.get('markPrice'),observed))
    orders=[]
    for row in get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/openOrders'):
        remaining=max(decimal(0),decimal(row['origQty'])-decimal(row.get('executedQty','0')))
        orders.append(native_order('binance',row['symbol'],row['orderId'],remaining,row.get('price'),row.get('reduceOnly'),
            price_kind='LIMIT' if row.get('type')=='LIMIT' else 'OTHER'))
    errors=[]
    try:
        reply=get(BINANCE_PORTFOLIO_URL+'/papi/v1/um/algo/openAlgoOrders')
        for row in reply['orders'] if isinstance(reply,dict) else reply:
            orders.append(native_order('binance',row['symbol'],row['algoId'],row.get('quantity'),
                                       row.get('price') or row.get('triggerPrice'),row.get('reduceOnly'),
                                       price_kind='CONDITIONAL',order_scope='ALGO'))
    except (RequestException,ValueError,KeyError,TypeError):
        errors.append('BINANCE_UM_ALGO_ORDERS_UNAVAILABLE')
    # UM is not the complete portfolio: do not count omitted spot holdings,
    # COIN-M positions, or cash/margin commitments as zero.
    return {'balance_scope':'BINANCE_PORTFOLIO_MARGIN_ACCOUNT',
            'venue_reported_equity':str(decimal(account['accountEquity'])),
            'venue_reported_available':str(decimal(account['totalAvailableBalance'])),
            'venue_reported_margin':str(decimal(account['accountInitialMargin'])),
            'positions':positions,'orders':orders,'position_scope':'BINANCE_UM',
            'coverage_complete':False,'blockers':['SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED',*errors]}


def observe_hyperliquid(wallet,dexes):
    address=_hyperliquid_address(wallet)
    abstraction=_hyperliquid_info('userAbstraction',address)
    positions=[];orders=[];balances=[];blockers=[]
    for dex in dexes:
        try:
            state=_hyperliquid_info('clearinghouseState',address,dex)
            summary=state.get('crossMarginSummary') or state['marginSummary']
            balances.append({'dex':dex,'account_value':str(decimal(summary['accountValue'])),
                             'used_margin':str(decimal(summary['totalMarginUsed']))})
            for asset in state['assetPositions']:
                row=asset['position'];q=decimal(row['szi'])
                if q:
                    mark=abs(decimal(row['positionValue'])/q) if row.get('positionValue') is not None else None
                    symbol=row['coin']
                    if dex and ':' not in symbol: symbol=dex+':'+symbol
                    positions.append(native_position('hyperliquid',symbol,q,mark,int(time()),dex=dex))
            for row in _hyperliquid_info('frontendOpenOrders',address,dex):
                symbol=row['coin']
                if dex and ':' not in symbol and not symbol.startswith('@'): symbol=dex+':'+symbol
                orders.append(native_order('hyperliquid',symbol,row['oid'],row['sz'],row.get('limitPx'),
                                           row.get('reduceOnly'),dex=dex,
                                           price_kind='LIMIT' if row.get('isTrigger') is False and row.get('orderType')=='Limit' else 'OTHER'))
        except (RequestException,ValueError,KeyError,TypeError):
            blockers.append('HYPERLIQUID_DEX_SCOPE_UNAVAILABLE:'+dex)
    spot=None
    try:
        spot=[{'coin':r['coin'],'token':r.get('token'),'total':str(decimal(r['total'])),
               'hold':str(decimal(r['hold']))} for r in _hyperliquid_info('spotClearinghouseState',address)['balances']]
    except (RequestException,ValueError,KeyError,TypeError):
        blockers.append('HYPERLIQUID_SPOT_BALANCE_UNAVAILABLE')
    # Do not add DEX margin summaries and spot USDC: unified/portfolio modes
    # can share collateral, and separate modes may have other quote currencies.
    return {'balance_scope':'HYPERLIQUID_NATIVE_COLLATERAL','abstraction':abstraction,
            'dex_balances':balances,'spot_balances':spot,'positions':positions,'orders':orders,
            'position_scope':'HYPERLIQUID_REQUESTED_DEXES','coverage_complete':False,
            'blockers':['SHARED_COLLATERAL_AND_SPOT_VALUATION_UNCONFIRMED',*blockers]}


def equity_position_marks(report,catalog,now):
    """Value only catalog-confirmed units, never classify by stripped ticker."""
    for position in report['positions']:
        item=catalog.get((position['venue'],position['venue_symbol']))
        position.update(instrument_id=None,market_type=None,gross_notional_usd=None)
        if not item:
            continue
        position.update(instrument_id=item['instrument_id'],market_type='US_EQUITY')
        if item['instrument_type']!='PERPETUAL' or item['contract_multiplier']!=1 or position['mark_price'] is None or decimal(position['mark_price'])<=0:
            continue
        _,_,fx,fx_at=conversion_at(item,now,now)
        if fx is not None and fx_at is not None and 0<=now-fx_at<=120 and decimal(fx)>0:
            position['gross_notional_usd']=str(abs(decimal(position['quantity']))*decimal(position['mark_price'])*decimal(fx))
            position.update(valuation_at=now,fx_observed_at=fx_at)
    for order in report['orders']:
        item=catalog.get((order['venue'],order['venue_symbol']))
        order.update(instrument_id=item['instrument_id'] if item else None,
                     market_type='US_EQUITY' if item else None,indicative_notional_usd=None)
        # Only actual remaining limit-order quantity and limit price, not a
        # trigger price, market price approximation or an execution guarantee.
        if (not item or item['contract_multiplier']!=1 or order['reduce_only']
                or order.get('price_kind')!='LIMIT' or order['quantity'] is None or order['price'] is None):
            continue
        quantity,price=map(decimal,(order['quantity'],order['price']))
        if quantity<=0 or price<=0:
            continue
        _,_,fx,fx_at=conversion_at(item,now,now)
        if fx is not None and fx_at is not None and 0<=now-fx_at<=120 and decimal(fx)>0:
            order.update(indicative_notional_usd=str(quantity*price*decimal(fx)),
                         valuation_at=now,fx_observed_at=fx_at)
    return report


def observed_equity_exposure(identities,now):
    """Subtotal only: fresh, classified USD marks from verified identity scopes.

    Count hedge legs separately for gross exposure; do not net them or sum
    collateral balances. Unknown products and unobserved scopes stay unknown.
    """
    positions=[p for identity in identities if identity['status']=='partial'
               for p in identity.get('positions',[])]
    equity=[p for p in positions if p.get('market_type')=='US_EQUITY']
    valued=[]
    for p in equity:
        stamps=(p.get('observed_at'),p.get('valuation_at'),p.get('fx_observed_at'))
        value=p.get('gross_notional_usd')
        if value is not None and all(t is not None and 0<=now-t<=120 for t in stamps):
            valued.append(decimal(value))
    orders=[o for identity in identities if identity['status']=='partial'
            for o in identity.get('orders',[]) if not o.get('reduce_only')]
    equity_orders=[o for o in orders if o.get('market_type')=='US_EQUITY']
    valued_orders=[decimal(o['indicative_notional_usd']) for o in equity_orders
                   if o.get('indicative_notional_usd') is not None
                   and all(o.get(k) is not None and 0<=now-o[k]<=120
                           for k in ('observed_at','valuation_at','fx_observed_at'))]
    return {'status':'partial' if valued or valued_orders else 'unavailable',
            'observed_limit_order_notional_usd':str(sum(valued_orders,decimal(0))) if valued_orders else None,
            'identified_equity_orders':len(equity_orders),'valued_equity_orders':len(valued_orders),
            'unvalued_equity_orders':len(equity_orders)-len(valued_orders),
            'unclassified_non_reduce_only_orders':sum(o.get('market_type') is None for o in orders),
            'observed_gross_usd':str(sum(valued,decimal(0))) if valued else None,
            'observed_positions':len(positions),'identified_equity_positions':len(equity),
            'valued_equity_positions':len(valued),'unvalued_equity_positions':len(equity)-len(valued),
            'unclassified_positions':sum(p.get('market_type') is None for p in positions),
            'unavailable_identity_scopes':sum(r['status']!='partial' for r in identities),
            'observed_non_reduce_only_orders':sum(not o.get('reduce_only')
                for r in identities if r['status']=='partial' for o in r.get('orders',[])),
            'coverage_complete':False}


def observe_market_capital(owner,account_id=None):
    with read_engine().connect() as connection:
        if account_id is not None:
            require_owned_account(account_id,owner,connection=connection,market_type=None)
        groups=_scope(connection,owner)
        catalog={(r['venue'],r['venue_symbol']):r for r in instrument_catalog(
            'US_EQUITY',connection=connection)['instruments'] if r['instrument_type']=='PERPETUAL'}
    results=[];dexes=None
    for (venue,identity),group in groups.items():
        if account_id is not None and account_id not in group['accounts']:
            continue
        result={'venue':venue,'account_ids':sorted(group['accounts']),
                'markets':sorted(set(group['accounts'].values())),'status':'unavailable',
                'orders_authorized':False}
        if venue not in ('binance','hyperliquid'):
            results.append({**result,'reason':'VENUE_UNSUPPORTED'});continue
        # Verify the current read identity before using its response. A stale
        # binding is not permission to merge unrelated accounts.
        wallet=None
        for candidate in group['wallets'].values():
            try:
                canonical=canonical_identity(venue,candidate)
                if sha256(f'{venue}:mainnet:{canonical}'.encode()).hexdigest()==identity:
                    wallet=candidate;break
            except (RequestException,InvalidToken,ValueError,KeyError,TypeError,OSError):
                continue
        if wallet is None:
            results.append({**result,'reason':'CURRENT_IDENTITY_UNVERIFIED'});continue
        try:
            if venue=='hyperliquid' and dexes is None:
                data=_payload(requests.post(HYPERLIQUID_INFO,json={'type':'perpDexs'},
                                            timeout=REQUEST_TIMEOUT,allow_redirects=False))
                dexes=['',*sorted({d['name'] for d in data if d and d.get('name')})]
            observed=observe_binance(wallet) if venue=='binance' else observe_hyperliquid(wallet,dexes)
            observed=equity_position_marks(observed,catalog,int(time()))
            result.update(status='partial',observed_at=int(time()),**observed)
        except (RequestException,InvalidToken,ValueError,KeyError,TypeError,OSError) as error:
            result['reason']=type(error).__name__
        results.append(result)
    now=int(time())
    return {'as_of':now,'scope':'VERIFIED_PHYSICAL_IDENTITIES',
            'observed_equity_exposure':observed_equity_exposure(results,now),
            'status':'partial' if any(r['status']=='partial' for r in results) else 'unavailable',
            'identities':results,'physical_equity_usd':None,'global_gross_exposure_usd':None,
            'orders_authorized':False,'manual_orders':'observe_only'}
