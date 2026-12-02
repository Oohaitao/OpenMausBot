"""Alpha-X's two adaptive execution adapters, on the native account contracts.

Source migration only: internal live cycle and recovery may call this factory after handoff.
The caller must supply the original capital/position authorization fence.
"""
import math
import time

from requests.exceptions import RequestException

from services.canonical_market.realtime_cache import market_redis
from services.evidence_hash import digest
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_engines.live_identity_evidence import verify
from services.trading_engines.live_journal import TERMINAL_BINANCE, TERMINAL_HYPERLIQUID
from services.trading_engines.live_receipt_reader import fill_receipts
from services.trading_plans.position_kernel import decimal
from services.trading_venue_positions import existing_cipher, observe_connection, observe_positions, observe_order, _hyperliquid_address


class Adapter:
    def __init__(self, binding, wallet, guard, *, owned_protection_ids):
        if not callable(guard) or not binding['canonical_identity_digest']:
            raise ValueError('LIVE_TRANSPORT_FENCE_REQUIRED')
        self.binding, self.wallet, self.guard = binding, wallet, guard
        self.source = binding['exchange']
        self.owned_protection_ids = {str(value) for value in owned_protection_ids}

    def snapshot(self):
        if self.source=='binance':
            credentials={'api_key':self.wallet['api_key_encrypted'],
                         'secret_key':self.wallet['secret_key_encrypted']}
        else:
            credentials={'private_key':self.wallet['private_key_encrypted'],
                         'master_wallet_address':_hyperliquid_address(self.wallet)}
        balance=observe_connection(self.source,credentials)
        positions=observe_positions(self.source,self.wallet)
        if positions['status']!='available' or not balance['venue_capable']:
            raise ValueError('LIVE_ACCOUNT_STATE_UNAVAILABLE')
        if len({item['symbol'] for item in positions['items']})!=len(positions['items']):
            raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
        # The original SDK execution supports the native perpetual universe.
        # A builder-DEX position must not be treated as the native coin.
        if self.source=='hyperliquid' and any(not item['id'].startswith(':') for item in positions['items']):
            raise ValueError('LIVE_BUILDER_DEX_EXECUTION_NOT_MIGRATED')
        return {'verified':True,'at':int(time.time()),'equity':balance['equity'],
                'cash':balance['available_balance'],'positions':positions['items']}

    def fill_receipts(self,journal,result):
        return fill_receipts(self.source,self.wallet,journal,result)

    def reconcile(self,journal):
        """Observe the original order ID; never send a replacement order."""
        return observe_order(self.source,self.wallet,journal['payload']['intent']['symbol'],
                             journal['client_order_id'])

    def require_position(self,symbol,quantity,is_buy):
        current=next((p for p in self.snapshot()['positions'] if p['symbol']==symbol),None)
        if (not current or abs(decimal(current['quantity']))!=decimal(quantity)
                or (decimal(current['quantity'])>0)!=is_buy):
            raise ValueError('LIVE_PROTECTION_POSITION_CHANGED')

    def _protect_after_fill(self,result,symbol,side,intent,client_id,closing):
        # The known fill receipt must survive a failed protection request.
        result.update(protected=False,protection=None)
        filled=decimal(result['filled_quantity'])
        if filled and not closing:
            quantity=filled+decimal(intent.get('prior_position_quantity',0))
            try:
                protection=self.protect(symbol,quantity,side=='buy',intent,client_id)
                result.update(protection=protection,protected=protection['status']=='protected')
            except (ValueError,RuntimeError,RequestException,KeyError,TypeError) as error:
                result['protection_error']=type(error).__name__
        return result


class BinanceAdaptiveAdapter(Adapter):
    """Original authenticated Portfolio Margin transport and IOC lifecycle."""
    def __init__(self,binding,wallet,guard,*,owned_protection_ids,timeout):
        super().__init__(binding,wallet,guard,owned_protection_ids=owned_protection_ids)
        cipher=existing_cipher()
        self.client=BinanceTradingClient(
            cipher.decrypt(wallet['api_key_encrypted'].encode()).decode(),
            cipher.decrypt(wallet['secret_key_encrypted'].encode()).decode(),
            account_id=binding['account_id'],guard=guard,wallet=wallet,
            capital_identity=binding['canonical_identity_digest'],timeout=timeout)

    def price(self,symbol):
        return self.client.get_mark_price(symbol)

    def protect(self,symbol,quantity,is_buy,intent,client_id):
        self.guard(closing=True)
        self.require_position(symbol,quantity,is_buy)
        return self.client.replace_position_protection(symbol,float(intent['stop_loss']),
            float(intent['take_profit']),position_size=quantity,is_long=is_buy,
            protection_link_id=client_id,allowed_protection_ids=self.owned_protection_ids)

    def cancel_owned_protection(self,symbol,order):
        if (order['symbol']!=symbol or not order['reduce_only'] or order['trigger_price'] is None
                or not order['id'].startswith('binance:algo:')
                or str(order['order_id']) not in self.owned_protection_ids):
            raise ValueError('LIVE_PROTECTION_OWNERSHIP_REQUIRED')
        self.guard(closing=True)
        self.client.cancel_algo_order(symbol,int(order['order_id']))

    def submit(self,symbol,side,quantity,reference,intent,client_id,slippage,closing):
        self.guard(closing=closing)
        if not client_id or side not in ('buy','sell'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        if decimal(reference)<=0 or decimal(quantity)<=0 or not 0<=decimal(slippage)<1:
            raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
        bound=decimal(reference)*(1+decimal(slippage) if side=='buy' else 1-decimal(slippage))
        result=self.client.place_order(symbol,side.upper(),quantity,order_type='LIMIT',
            price=bound,time_in_force='IOC',reduce_only=closing,
            leverage=None if closing else int(intent['leverage']),client_order_id=client_id)
        response={'order_id':result['order_id'],'filled_quantity':result['executed_qty'],
                  'terminal':result['status'] in TERMINAL_BINANCE}
        return self._protect_after_fill(response,symbol,side,intent,client_id,closing)


class HyperliquidAdaptiveAdapter(Adapter):
    """Original official SDK; no Classic client or alternative account identity."""
    def __init__(self,binding,wallet,guard,*,owned_protection_ids,timeout):
        super().__init__(binding,wallet,guard,owned_protection_ids=owned_protection_ids)
        from eth_account import Account as EthAccount
        from hyperliquid.info import Info
        from hyperliquid.exchange import Exchange
        from hyperliquid.utils.constants import MAINNET_API_URL
        self.address=_hyperliquid_address(wallet)
        private_key=existing_cipher().decrypt(wallet['private_key_encrypted'].encode()).decode()
        self.info=Info(MAINNET_API_URL,skip_ws=True,timeout=timeout)
        self.exchange=Exchange(EthAccount.from_key(private_key),MAINNET_API_URL,
                               account_address=self.address,timeout=timeout)
        self.meta={item['name']:item for item in self.info.meta()['universe']}

    def price(self,symbol):
        return float(self.info.all_mids()[symbol])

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
        self.guard(closing=True)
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
        existing=self.info.frontend_open_orders(self.address)
        keep={str(self.cloid(client_id+':'+kind)) for kind in ('sl','tp')}
        owned=self.owned_protection_ids|keep
        candidates=[order for order in existing if order.get('coin')==symbol
                    and order.get('reduceOnly') and order.get('isTrigger')]
        if any(order.get('cloid') not in owned and str(order.get('oid')) not in owned for order in candidates):
            raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
        result={'status':'unconfirmed','sl_order_id':None,'tp_order_id':None,'errors':[]}
        expected={}
        for kind,field in [('sl','stop_loss'),('tp','take_profit')]:
            size,trigger=self.rounded(symbol,quantity,float(intent[field]))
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
            response=self.exchange.order(symbol,not is_buy,size,trigger,
                {'trigger':{'triggerPx':trigger,'isMarket':True,'tpsl':kind}},
                reduce_only=True,cloid=identifier)
            statuses=response.get('response',{}).get('data',{}).get('statuses',[])
            if response.get('status')!='ok' or len(statuses)!=1 or 'resting' not in statuses[0]:
                # A filled trigger is not evidence that the remaining position is protected.
                return result
        # Original pair-first replacement: cancel only the old owned orders
        # after both replacement triggers are observed at the venue.
        self.require_position(symbol,quantity,is_buy)
        confirmed=self.info.frontend_open_orders(self.address)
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
        final=[order for order in self.info.frontend_open_orders(self.address) if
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
                or not order['id'].startswith('hyperliquid::')
                or str(order['order_id']) not in self.owned_protection_ids):
            raise ValueError('LIVE_PROTECTION_OWNERSHIP_REQUIRED')
        self.guard(closing=True)
        self.exchange.cancel(symbol,int(order['order_id']))

    def submit(self,symbol,side,quantity,reference,intent,client_id,slippage,closing):
        if not client_id or side not in ('buy','sell'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        if decimal(reference)<=0 or decimal(quantity)<=0 or not 0<=decimal(slippage)<1:
            raise ValueError('LIVE_NORMALIZED_ORDER_INVALID')
        bound=decimal(reference)*(1+decimal(slippage) if side=='buy' else 1-decimal(slippage))
        size,px=self.rounded(symbol,quantity,bound)
        # Original rounding must not exceed the approved slippage budget.
        if decimal(size)>decimal(quantity) or (decimal(px)-bound)*(1 if side=='buy' else -1)>0:
            raise ValueError('LIVE_ROUNDED_PRICE_EXCEEDS_SLIPPAGE')
        self.guard(closing=closing)
        if not closing:
            leverage=self.exchange.update_leverage(int(intent['leverage']),symbol,is_cross=True)
            if leverage.get('status')!='ok':
                raise ValueError('LIVE_LEVERAGE_NOT_CONFIRMED')
        self.guard(closing=closing)
        self.exchange.order(symbol,side=='buy',size,px,{'limit':{'tif':'Ioc'}},
                            reduce_only=closing,cloid=self.cloid(client_id))
        # ACK is not a fill receipt. Observe by the original durable client ID.
        # Missing order/unknown status is preserved as uncertainty for the journal.
        observed=observe_order(self.source,self.wallet,symbol,client_id)
        if observed.get('filled_quantity') is None or observed['status'] not in TERMINAL_HYPERLIQUID:
            raise ValueError('LIVE_ORDER_OUTCOME_UNCONFIRMED')
        result={'order_id':observed['order_id'],'filled_quantity':observed['filled_quantity'],
                'terminal':True}
        return self._protect_after_fill(result,symbol,side,intent,client_id,closing)


def exchange_adapter(binding,wallet,guard,*,owned_protection_ids,timeout):
    """Internal factory; an authorized executor must provide the live write fence."""
    verify(binding,wallet)
    if binding['exchange']=='binance':
        return BinanceAdaptiveAdapter(binding,wallet,guard,owned_protection_ids=owned_protection_ids,timeout=timeout)
    if binding['exchange']=='hyperliquid':
        return HyperliquidAdaptiveAdapter(binding,wallet,guard,owned_protection_ids=owned_protection_ids,timeout=timeout)
    raise ValueError('ADAPTIVE_EXCHANGE_ADAPTER_NOT_READY')
