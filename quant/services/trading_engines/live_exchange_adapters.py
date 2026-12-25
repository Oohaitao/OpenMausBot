"""OpenMausBot Quant's two adaptive execution adapters, on the native account contracts.

Source migration only: internal live cycle and recovery may call this factory after handoff.
The caller must supply the original capital/position authorization fence.
"""
import math
import time

from requests.exceptions import RequestException

from services.canonical_market.realtime_cache import market_redis
from services.evidence_hash import digest
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_engines.live_mandate import verify
from services.trading_engines.live_journal import TERMINAL_BINANCE, TERMINAL_HYPERLIQUID,same_quantity
from services.trading_engines.live_reconciliation import fill_receipts
from services.trading_plans.position_kernel import decimal
from services.trading_venue_positions import existing_cipher, observe_positions, observe_order, _hyperliquid_address


class Adapter:
    def __init__(self, binding, wallet, guard, *, owned_protection_ids, contract=None):
        if not callable(guard) or not binding['canonical_identity_digest']:
            raise ValueError('LIVE_TRANSPORT_FENCE_REQUIRED')
        self.binding, self.wallet, self.guard = binding, wallet, guard
        self.source = binding['exchange']
        self.contract=contract
        self.dex=(contract or {}).get('dex','')
        if contract and (contract['venue']!=self.source or contract.get('contract_multiplier')!=1):
            raise ValueError('EQUITY_NATIVE_CONTRACT_UNCONFIRMED')
        self.owned_protection_ids = {str(value) for value in owned_protection_ids}

    def fill_receipts(self,journal,result):
        return fill_receipts(self.source,self.wallet,journal,result,native=bool(self.contract))

    def reconcile(self,journal):
        """Observe the original order ID; never send a replacement order."""
        return observe_order(self.source,self.wallet,journal['payload']['intent']['symbol'],
                             journal['client_order_id'],native=bool(self.contract))

    def require_position(self,symbol,quantity,is_buy):
        response=observe_positions(self.source,self.wallet,native=bool(self.contract),
                                   dexes=(self.dex,) if self.contract and self.source=='hyperliquid' else ('','xyz'))
        matches=[p for p in response['items'] if p['symbol']==symbol]
        current=matches[0] if response['status']=='available' and len(matches)==1 else None
        if (not current or (self.contract and self.source=='binance' and current['id']!=symbol+':BOTH')
                or (self.source=='hyperliquid' and not current['id'].startswith(self.dex+':'))
                or (abs(decimal(current['quantity']))!=decimal(quantity) if self.contract else
                    not same_quantity(abs(decimal(current['quantity'])),quantity))
                or (decimal(current['quantity'])>0)!=is_buy):
            raise ValueError('LIVE_PROTECTION_POSITION_CHANGED')

    def _protect_after_fill(self,result,symbol,side,intent,client_id,closing):
        # The known fill receipt must survive a failed protection request.
        result.update(protected=False,protection=None)
        filled=decimal(result['filled_quantity'])
        prior=decimal(intent.get('prior_position_quantity',0))
        quantity=prior-filled if closing else prior+filled
        if filled and (not closing or (self.contract and quantity>0)):
            try:
                protection=self.protect(symbol,quantity,(side=='sell') if closing else (side=='buy'),intent,client_id)
                result.update(protection=protection,protected=protection['status']=='protected')
            except (ValueError,RuntimeError,RequestException,KeyError,TypeError) as error:
                result['protection_error']=type(error).__name__
        return result


class BinanceAdaptiveAdapter(Adapter):
    """Original authenticated Portfolio Margin transport and IOC lifecycle."""
    def __init__(self,binding,wallet,guard,*,owned_protection_ids,timeout,contract=None):
        super().__init__(binding,wallet,guard,owned_protection_ids=owned_protection_ids,contract=contract)
        cipher=existing_cipher()
        self.client=BinanceTradingClient(
            cipher.decrypt(wallet['api_key_encrypted'].encode()).decode(),
            cipher.decrypt(wallet['secret_key_encrypted'].encode()).decode(),
            account_id=binding['account_id'],guard=guard,wallet=wallet,
            capital_identity=binding['canonical_identity_digest'],timeout=timeout,
            native_symbol=contract['symbol'] if contract else None)

    def price(self,symbol):
        return self.client.get_mark_price(symbol)

    def protect(self,symbol,quantity,is_buy,intent,client_id):
        self.require_position(symbol,quantity,is_buy)
        return self.client.replace_position_protection(symbol,float(intent['stop_loss']),
            float(intent['take_profit']),position_size=quantity,is_long=is_buy,
            protection_link_id=client_id,allowed_protection_ids=self.owned_protection_ids)

    def cancel_owned_protection(self,symbol,order):
        if (order['symbol']!=symbol or not order['reduce_only'] or order['trigger_price'] is None
                or not order['id'].startswith('binance:algo:')
                or str(order['order_id']) not in self.owned_protection_ids):
            raise ValueError('LIVE_PROTECTION_OWNERSHIP_REQUIRED')
        self.client.cancel_algo_order(symbol,int(order['order_id']))

    def submit(self,symbol,side,quantity,reference,intent,client_id,slippage,closing,*,native_request=None):
        if not client_id or side not in ('buy','sell'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        if decimal(reference)<=0 or decimal(quantity)<=0 or not 0<=decimal(slippage)<1:
            raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
        bound=decimal(reference)*(1+decimal(slippage) if side=='buy' else 1-decimal(slippage))
        if self.contract:
            params=native_request['parameters']
            if (params['newClientOrderId']!=client_id or params['side']!=side.upper()
                    or (params.get('reduceOnly')=='true')!=closing):
                raise ValueError('LIVE_NATIVE_ORDER_MISMATCH')
            result=self.client.submit_ioc(symbol,params,leverage=None if closing else int(intent['leverage']))
        else:
            result=self.client.place_order(symbol,side.upper(),quantity,order_type='LIMIT',
                price=bound,time_in_force='IOC',reduce_only=closing,
                leverage=None if closing else int(intent['leverage']),client_order_id=client_id)
        response={'order_id':result['order_id'],'filled_quantity':result['executed_qty'],
                  'terminal':result['status'] in TERMINAL_BINANCE}
        return self._protect_after_fill(response,symbol,side,intent,client_id,closing)


class HyperliquidAdaptiveAdapter(Adapter):
    """Original official SDK; no Classic client or alternative account identity."""
    def __init__(self,binding,wallet,guard,*,owned_protection_ids,timeout,contract=None):
        super().__init__(binding,wallet,guard,owned_protection_ids=owned_protection_ids,contract=contract)
        from eth_account import Account as EthAccount
        from hyperliquid.exchange import Exchange
        from hyperliquid.utils.constants import MAINNET_API_URL
        self.address=_hyperliquid_address(wallet)
        private_key=existing_cipher().decrypt(wallet['private_key_encrypted'].encode()).decode()
        self.exchange=Exchange(EthAccount.from_key(private_key),MAINNET_API_URL,
                               account_address=self.address,timeout=timeout,
                               perp_dexs=[self.dex] if contract else None)
        self.info=self.exchange.info
        self.meta={item['name']:item for item in self.info.meta(dex=self.dex)['universe']}
        if contract and self.info.name_to_asset(contract['symbol'])!=contract['asset']:
            raise ValueError('EQUITY_NATIVE_ASSET_MISMATCH')

    def price(self,symbol):
        return float(self.info.all_mids(dex=self.dex)[symbol])

    def rounded(self,symbol,quantity,price):
        if symbol not in self.meta:
            raise ValueError('LIVE_EXCHANGE_PRECISION_UNAVAILABLE')
        decimals=self.meta[symbol]['szDecimals']
        size=math.floor(float(quantity)*10**decimals)/10**decimals
        px=round(float(f'{float(price):.5g}'),max(0,6-decimals))
        if size<=0 or px<=0:
            raise ValueError('LIVE_ORDER_BELOW_EXCHANGE_PRECISION')
        return size,px

    @staticmethod
    def cloid(value):
        from hyperliquid.utils.types import Cloid
        return Cloid.from_str('0x'+digest(value)[:32])

    def protect(self,symbol,quantity,is_buy,intent,client_id):
        self.require_position(symbol,quantity,is_buy)
        redis=market_redis()
        if redis is None:
            raise ValueError('LIVE_PROTECTION_LEASE_UNAVAILABLE')
        capital=self.binding['canonical_identity_digest']
        lease=redis.lock(f'hyperliquid-protection:{capital}:{symbol}',timeout=180,blocking_timeout=0)
        if not lease.acquire(blocking=False):
            raise ValueError('LIVE_PROTECTION_LEASE_UNAVAILABLE')
        try:
            return self._protect(symbol,quantity,is_buy,intent,client_id,redis,lease,capital)
        finally:
            if lease.owned():
                lease.release()

    def _protect(self,symbol,quantity,is_buy,intent,client_id,redis,lease,capital):
        existing=self.info.frontend_open_orders(self.address,dex=self.dex)
        keep={str(self.cloid(client_id+':'+kind)) for kind in ('sl','tp')}
        owned=self.owned_protection_ids|keep
        candidates=[order for order in existing if order.get('coin')==symbol
                    and order.get('reduceOnly') and order.get('isTrigger')]
        if any(order.get('cloid') not in owned and str(order.get('oid')) not in owned for order in candidates):
            raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
        result={'status':'unconfirmed','sl_order_id':None,'tp_order_id':None,'errors':[]}
        expected={}
        for kind,field in [('sl','stop_loss'),('tp','take_profit')]:
            if self.contract:
                size=float(quantity)
                trigger=float(_equity_hl_price(intent[field],self.contract['sz_decimals'],up=is_buy))
                bound=decimal(trigger)*(1-decimal(intent['protection_slippage']) if is_buy else 1+decimal(intent['protection_slippage']))
                limit_price=float(_equity_hl_price(bound,self.contract['sz_decimals'],up=is_buy))
            else:
                size,trigger=self.rounded(symbol,quantity,float(intent[field]))
                limit_price=trigger
            if decimal(size)!=decimal(quantity):
                raise ValueError('LIVE_PROTECTION_QUANTITY_PRECISION_MISMATCH')
            identifier=self.cloid(client_id+':'+kind)
            raw=str(identifier)
            expected[kind]=(size,trigger,raw)
            matches=[order for order in candidates if order.get('cloid')==raw]
            if matches:
                if (len(matches)!=1 or not self._matches(matches[0],size,trigger,is_buy)):
                    raise ValueError('LIVE_PROTECTION_IDENTITY_CONFLICT')
                continue
            if not lease.owned():
                raise ValueError('LIVE_PROTECTION_LEASE_LOST')
            self.require_position(symbol,quantity,is_buy)
            self.guard(closing=True)
            marker=f'hyperliquid:protection:submission:{capital}:{raw}'
            if not redis.set(marker,'unconfirmed',nx=True):
                raise ValueError('LIVE_PREVIOUS_PROTECTION_SUBMISSION_UNCONFIRMED')
            response=self.exchange.order(symbol,not is_buy,size,limit_price,
                {'trigger':{'triggerPx':trigger,'isMarket':True,'tpsl':kind}},
                reduce_only=True,cloid=identifier)
            statuses=response.get('response',{}).get('data',{}).get('statuses',[])
            if response.get('status')!='ok' or len(statuses)!=1 or 'resting' not in statuses[0]:
                # A filled trigger is not evidence that the remaining position is protected.
                return result
        # Original pair-first replacement: cancel only the old owned orders
        # after both replacement triggers are observed at the venue.
        self.require_position(symbol,quantity,is_buy)
        confirmed=self.info.frontend_open_orders(self.address,dex=self.dex)
        for kind,(size,trigger,raw) in expected.items():
            matches=[order for order in confirmed if order.get('coin')==symbol and order.get('cloid')==raw
                     and self._matches(order,size,trigger,is_buy)]
            if len(matches)!=1:
                return result
            result[kind+'_order_id']=matches[0]['oid']
        for old in confirmed:
            if old.get('coin')!=symbol or not old.get('reduceOnly') or not old.get('isTrigger') or old.get('cloid') in keep:
                continue
            if old.get('cloid') not in owned and str(old.get('oid')) not in owned:
                raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
            if not lease.owned():
                raise ValueError('LIVE_PROTECTION_LEASE_LOST')
            self.guard(closing=True)
            response=self.exchange.cancel(symbol,old['oid'])
            if response.get('status')!='ok':
                return result
        self.require_position(symbol,quantity,is_buy)
        final=[order for order in self.info.frontend_open_orders(self.address,dex=self.dex) if
               order.get('coin')==symbol and order.get('reduceOnly') and order.get('isTrigger')]
        if len(final)!=2:
            return result
        for kind,(size,trigger,raw) in expected.items():
            if not any(order.get('cloid')==raw and self._matches(order,size,trigger,is_buy)
                       for order in final):
                return result
        if not lease.owned():
            raise ValueError('LIVE_PROTECTION_LEASE_LOST')
        for _,_,raw in expected.values():
            redis.delete(f'hyperliquid:protection:submission:{capital}:{raw}')
        result.update(status='protected',stop_loss_trigger=str(expected['sl'][1]),
                      take_profit_trigger=str(expected['tp'][1]))
        return result

    @staticmethod
    def _matches(order,size,trigger,is_buy):
        return (order.get('reduceOnly') is True and order.get('isTrigger') is True
                and order.get('side')==('A' if is_buy else 'B')
                and decimal(order['sz'])==decimal(size)
                and decimal(order['triggerPx'])==decimal(trigger))

    def cancel_owned_protection(self,symbol,order):
        if (order['symbol']!=symbol or not order['reduce_only'] or order['trigger_price'] is None
                or not order['id'].startswith('hyperliquid:'+self.dex+':')
                or str(order['order_id']) not in self.owned_protection_ids):
            raise ValueError('LIVE_PROTECTION_OWNERSHIP_REQUIRED')
        self.guard(closing=True)
        self.exchange.cancel(symbol,int(order['order_id']))

    def submit(self,symbol,side,quantity,reference,intent,client_id,slippage,closing,*,native_request=None):
        if not client_id or side not in ('buy','sell'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        if decimal(reference)<=0 or decimal(quantity)<=0 or not 0<=decimal(slippage)<1:
            raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
        bound=decimal(reference)*(1+decimal(slippage) if side=='buy' else 1-decimal(slippage))
        if self.contract:
            wire=native_request['action']['orders'][0]
            if (symbol!=self.contract['symbol'] or wire['a']!=self.contract['asset']
                    or wire['b']!=(side=='buy') or wire['r']!=closing or wire['c']!=str(self.cloid(client_id))):
                raise ValueError('LIVE_NATIVE_ORDER_MISMATCH')
            size,px=float(wire['s']),float(wire['p'])
        else:
            size,px=self.rounded(symbol,quantity,bound)
        # Original rounding must not exceed the approved slippage budget.
        if decimal(size)>decimal(quantity) or (decimal(px)-bound)*(1 if side=='buy' else -1)>0:
            raise ValueError('LIVE_ROUNDED_PRICE_EXCEEDS_SLIPPAGE')
        self.guard(closing=closing)
        if not closing:
            leverage=self.exchange.update_leverage(int(intent['leverage']),symbol,is_cross=not (self.contract or {}).get('only_isolated',False))
            if leverage.get('status')!='ok':
                raise ValueError('LIVE_LEVERAGE_NOT_CONFIRMED')
        self.guard(closing=closing)
        self.exchange.order(symbol,side=='buy',size,px,{'limit':{'tif':'Ioc'}},
                            reduce_only=closing,cloid=self.cloid(client_id))
        # ACK is not a fill receipt. Observe by the original durable client ID.
        # Missing order/unknown status is preserved as uncertainty for the journal.
        observed=observe_order(self.source,self.wallet,symbol,client_id,native=True) if self.contract else observe_order(self.source,self.wallet,symbol,client_id)
        if observed.get('filled_quantity') is None or observed['status'] not in TERMINAL_HYPERLIQUID:
            raise ValueError('LIVE_ORDER_OUTCOME_UNCONFIRMED')
        result={'order_id':observed['order_id'],'filled_quantity':observed['filled_quantity'],
                'terminal':True}
        return self._protect_after_fill(result,symbol,side,{**intent,'protection_slippage':str(slippage)} if self.contract else intent,client_id,closing)


def exchange_adapter(binding,wallet,guard,*,owned_protection_ids,timeout,contract=None):
    """Internal factory; an authorized executor must provide the live write fence."""
    verify(binding,wallet)
    if binding['exchange']=='binance':
        return BinanceAdaptiveAdapter(binding,wallet,guard,owned_protection_ids=owned_protection_ids,timeout=timeout,contract=contract)
    if binding['exchange']=='hyperliquid':
        return HyperliquidAdaptiveAdapter(binding,wallet,guard,owned_protection_ids=owned_protection_ids,timeout=timeout,contract=contract)
    raise ValueError('ADAPTIVE_EXCHANGE_ADAPTER_NOT_READY')


def load_equity_contract(item):
    from services.canonical_market.equity_market import provider
    public=provider(item)
    if item['venue']=='binance':
        row=next((r for r in public._get('/fapi/v1/exchangeInfo')['symbols']
                  if r['symbol']==item['venue_symbol']),None)
        if row is None:
            raise ValueError('EQUITY_NATIVE_IDENTITY_MISMATCH')
        return equity_native_contract(item,row)
    return equity_native_contract(item,{'dexes':public._info({'type':'perpDexs'}),
        'meta':public._info({'type':'meta','dex':item['dex']})})


def equity_native_contract(item, venue_meta):
    """Freeze a registered perpetual's native identity against fresh venue metadata.

    No wallet, private key, execution permission or exchange write in this path.
    venue_meta is the actual Binance symbol row, or HL perpDexs + DEX meta.
    """
    from services.canonical_market.source import instrument_id
    if (item['market_type']!='US_EQUITY' or item['instrument_type']!='PERPETUAL'
            or not item.get('underlying_id')):
        raise ValueError('EQUITY_NATIVE_PERPETUAL_REQUIRED')
    venue,symbol=item['venue'],item['venue_symbol']
    if item['instrument_id']!=instrument_id('US_EQUITY',venue,'PERPETUAL',symbol):
        raise ValueError('EQUITY_NATIVE_IDENTITY_MISMATCH')
    if venue=='binance':
        row=venue_meta
        if (row['symbol']!=symbol or item['venue_asset_id']!=symbol
                or row['contractType']!='TRADIFI_PERPETUAL' or row.get('underlyingType')!='EQUITY'
                or row['quoteAsset']!=item['quote_currency'] or row['status']!='TRADING'):
            raise ValueError('EQUITY_NATIVE_IDENTITY_MISMATCH')
        return {'venue':venue,'instrument_id':item['instrument_id'],'symbol':symbol,
                'asset':symbol,'precision':BinanceTradingClient.precision_from_symbol(row),
                'filters':{f['filterType']:f for f in row['filters']},
                'contract_multiplier':item.get('contract_multiplier')}
    if venue!='hyperliquid':
        raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
    dex=item.get('dex')
    dexes=venue_meta['dexes']
    matches=[i for i,d in enumerate(dexes) if d and d['name']==dex and i>0]
    if not dex or len(matches)!=1 or not symbol.startswith(dex+':'):
        raise ValueError('EQUITY_NATIVE_DEX_MISMATCH')
    rows=venue_meta['meta']['universe']
    matched=[(i,r) for i,r in enumerate(rows) if r['name']==symbol and not r.get('isDelisted')]
    if len(matched)!=1:
        raise ValueError('EQUITY_NATIVE_IDENTITY_MISMATCH')
    index,row=matched[0]
    asset=100000+matches[0]*10000+index
    if str(asset)!=str(item['venue_asset_id']) or item.get('contract_multiplier')!=1:
        raise ValueError('EQUITY_NATIVE_ASSET_MISMATCH')
    decimals=int(row['szDecimals'])
    if not 0<=decimals<=6:
        raise ValueError('LIVE_EXCHANGE_PRECISION_UNAVAILABLE')
    return {'venue':venue,'instrument_id':item['instrument_id'],'symbol':symbol,'dex':dex,'asset':asset,
            'sz_decimals':decimals,'max_leverage':int(row['maxLeverage']),
            'only_isolated':row.get('onlyIsolated') is True or row.get('marginMode') in ('strictIsolated','noCross'),
            'collateral_token':venue_meta['meta'].get('collateralToken'),'contract_multiplier':1}


def _equity_hl_price(price,decimals,*,up):
    from decimal import Decimal,ROUND_DOWN,ROUND_UP
    px=decimal(price)
    if not px.is_finite() or px<=0:
        raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
    # Integer prices are allowed regardless of significant figures. Otherwise
    # at most five significant figures and 6-szDecimals decimal places.
    exponent=min(0,max(px.adjusted()-4,decimals-6))
    tick=Decimal(10)**exponent
    rounded=(px/tick).to_integral_value(rounding=ROUND_UP if up else ROUND_DOWN)*tick
    if rounded<=0:
        raise ValueError('LIVE_ORDER_BELOW_EXCHANGE_PRECISION')
    return rounded


def prepare_equity_ioc(contract,side,quantity,reference,slippage,client_id,*,closing):
    """Return unsigned request/action only. The existing LIVE gate is not invoked."""
    from decimal import ROUND_DOWN
    import re
    q,ref,slip=map(decimal,(quantity,reference,slippage))
    if (side not in ('buy','sell') or not isinstance(client_id,str)
            or not re.fullmatch(r'[A-Za-z0-9_:-]{1,36}',client_id)
            or not all(v.is_finite() for v in (q,ref,slip)) or min(q,ref)<=0 or not 0<=slip<1):
        raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
    bound=ref*(1+slip if side=='buy' else 1-slip)
    if contract['venue']=='binance':
        params=BinanceTradingClient.ioc_parameters(contract['symbol'],side,q,bound,
                    contract['precision'],closing,client_id)
        validate_equity_binance_bounds(contract,params['quantity'],params['price'])
        return {'market_type':'US_EQUITY','instrument_id':contract['instrument_id'],
                'transport':'BINANCE_PAPI_UM','method':'POST','endpoint':'/papi/v1/um/order',
                'parameters':params,'quantity':params['quantity'],'limit_price':params['price'],
                'client_order_id':client_id,'orders_authorized':False,
                'contract_units_confirmed':contract['contract_multiplier']==1}
    if contract['venue']!='hyperliquid':
        raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
    from hyperliquid.utils.signing import order_request_to_order_wire,order_wires_to_order_action
    decimals=contract['sz_decimals']
    step=decimal(10)**(-decimals)
    size=(q/step).to_integral_value(rounding=ROUND_DOWN)*step
    px=_equity_hl_price(bound,decimals,up=side=='sell')
    if size<=0 or (px-bound)*(1 if side=='buy' else -1)>0:
        raise ValueError('LIVE_ROUNDED_PRICE_EXCEEDS_SLIPPAGE')
    wire=order_request_to_order_wire({'coin':contract['symbol'],'is_buy':side=='buy',
        'sz':float(size),'limit_px':float(px),'order_type':{'limit':{'tif':'Ioc'}},
        'reduce_only':closing,'cloid':HyperliquidAdaptiveAdapter.cloid(client_id)},contract['asset'])
    return {'market_type':'US_EQUITY','instrument_id':contract['instrument_id'],
            'transport':'HYPERLIQUID_HIP3','action':order_wires_to_order_action([wire]),
            'quantity':str(size),'limit_price':str(px),'client_order_id':client_id,
            'orders_authorized':False,'contract_units_confirmed':True}

def validate_equity_binance_bounds(contract,quantity,price):
    q,px=map(decimal,(quantity,price))
    lot=contract['filters']['LOT_SIZE'];limits=contract['filters']['PRICE_FILTER']
    if (not decimal(lot['minQty'])<=q<=decimal(lot['maxQty'])
            or (decimal(limits['minPrice'])>0 and px<decimal(limits['minPrice']))
            or (decimal(limits['maxPrice'])>0 and px>decimal(limits['maxPrice']))):
        raise ValueError('EQUITY_NATIVE_ORDER_FILTER_LIMIT')


def prepare_equity_protection(contract,position_quantity,reference,stop,take,client_id,slippage):
    """Prepare paired reduce-only protection for a confirmed native position size.

    This is not exchange acceptance or proof of protection. The future writer
    must use the original owned-order checks and recovery path.
    """
    from decimal import ROUND_UP,ROUND_DOWN
    q,ref,sl,tp,slip=map(decimal,(position_quantity,reference,stop,take,slippage))
    if not all(v.is_finite() for v in (q,ref,sl,tp,slip)) or not q or min(ref,sl,tp)<=0 or not 0<=slip<1:
        raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
    long=q>0;side='sell' if long else 'buy'
    sign=1 if long else -1
    if (ref-sl)*sign<=0 or (tp-ref)*sign<=0 or not client_id:
        raise ValueError('EQUITY_PROTECTION_DIRECTION')
    size=abs(q)
    result={'market_type':'US_EQUITY','instrument_id':contract['instrument_id'],
            'orders_authorized':False,'protected':False,'status':'PREPARED_ONLY'}
    if contract['venue']=='binance':
        precision=contract['precision']
        tick=precision['tick_size'];step=precision['step_size']
        if size%step:
            raise ValueError('LIVE_PROTECTION_QUANTITY_PRECISION_MISMATCH')
        # Tighten rather than widen stop on tick rounding; preserve target distance.
        triggers=[(v/tick).to_integral_value(rounding=ROUND_UP if long else ROUND_DOWN)*tick for v in (sl,tp)]
        if (ref-triggers[0])*sign<=0 or (triggers[1]-ref)*sign<=0:
            raise ValueError('EQUITY_PROTECTION_DIRECTION')
        parameters=[]
        for trigger,kind,suffix in zip(triggers,('STOP_MARKET','TAKE_PROFIT_MARKET'),('sl','tp')):
            validate_equity_binance_bounds(contract,size,trigger)
            parameters.append({'symbol':contract['symbol'],'side':side.upper(),'type':kind,
                'algoType':'CONDITIONAL','quantity':str(size),'triggerPrice':str(trigger),
                'workingType':'MARK_PRICE','reduceOnly':'true',
                'clientAlgoId':suffix.upper()+'_'+digest(client_id+':'+suffix)[:24]})
        return {**result,'transport':'BINANCE_PAPI_UM','endpoint':'/papi/v1/um/algo/order',
                'parameters':parameters}
    if contract['venue']!='hyperliquid':
        raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
    from hyperliquid.utils.signing import order_request_to_order_wire,order_wires_to_order_action
    decimals=contract['sz_decimals']
    if size%(decimal(10)**(-decimals)):
        raise ValueError('LIVE_PROTECTION_QUANTITY_PRECISION_MISMATCH')
    triggers=[_equity_hl_price(v,decimals,up=long) for v in (sl,tp)]
    if (ref-triggers[0])*sign<=0 or (triggers[1]-ref)*sign<=0:
        raise ValueError('EQUITY_PROTECTION_DIRECTION')
    wires=[]
    for trigger,kind in zip(triggers,('sl','tp')):
        # Separate trigger from its approved adverse execution bound.
        bound=trigger*(1-slip if long else 1+slip)
        px=_equity_hl_price(bound,decimals,up=long)
        wires.append(order_request_to_order_wire({'coin':contract['symbol'],'is_buy':not long,
            'sz':float(size),'limit_px':float(px),'reduce_only':True,
            'order_type':{'trigger':{'triggerPx':float(trigger),'isMarket':True,'tpsl':kind}},
            'cloid':HyperliquidAdaptiveAdapter.cloid(client_id+':'+kind)},contract['asset']))
    return {**result,'transport':'HYPERLIQUID_HIP3','action':order_wires_to_order_action(wires)}

def prepared_equity_transport(row,contract):
    """Use the journal's original unsigned request; do not rebuild the order."""
    p=row['payload'];request=p['native_request']
    if (row['state']!='INTENT_READY' or p.get('market_type')!='US_EQUITY'
            or p.get('instrument_id')!=contract['instrument_id']
            or p.get('venue_asset_id')!=str(contract['asset']) or p.get('exchange')!=contract['venue']
            or contract.get('contract_multiplier')!=1):
        raise ValueError('EQUITY_NATIVE_PREPARED_TRANSPORT_MISMATCH')
    if (decimal(request['quantity'])!=decimal(p['quantity'])
            or request['client_order_id']!=row['client_order_id']):
        raise ValueError('EQUITY_NATIVE_REQUEST_CHANGED')
    return request


def prepare_equity_cancel(contract,order_id):
    """Exact native cancellation wire, used only by owned-protection recovery."""
    oid=int(order_id)
    if oid<=0 or str(oid)!=str(order_id):
        raise ValueError('LIVE_PROTECTION_ORDER_ID_INVALID')
    result={'market_type':'US_EQUITY','instrument_id':contract['instrument_id'],
            'orders_authorized':False,'order_id':str(oid)}
    if contract['venue']=='binance':
        return {**result,'transport':'BINANCE_PAPI_UM','method':'DELETE',
                'endpoint':'/papi/v1/um/algo/order','parameters':{'algoId':oid}}
    if contract['venue']=='hyperliquid':
        return {**result,'transport':'HYPERLIQUID_HIP3',
                'action':{'type':'cancel','cancels':[{'a':contract['asset'],'o':oid}]}}
    raise ValueError('LIVE_EXECUTION_VENUE_UNSUPPORTED')
