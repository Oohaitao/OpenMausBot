"""Offline native payloads and original-order observations: no authenticated I/O."""
from decimal import Decimal
from unittest import TestCase
from unittest.mock import Mock, patch
from services.canonical_market.source import equity_instrument
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_engines.live_exchange_adapters import (
    equity_native_contract,prepare_equity_ioc,prepare_equity_protection,
)
from services.trading_engines.live_reconciliation import observe_equity_receipt

BINANCE_ROW={'symbol':'NVDAUSDT','status':'TRADING','contractType':'TRADIFI_PERPETUAL',
             'underlyingType':'EQUITY','quoteAsset':'USDT','filters':[
                 {'filterType':'PRICE_FILTER','tickSize':'0.01','minPrice':'0.01','maxPrice':'100000'},
                 {'filterType':'LOT_SIZE','stepSize':'0.01','minQty':'0.01','maxQty':'100'},
                 {'filterType':'MIN_NOTIONAL','notional':'5'}]}
BINANCE=equity_instrument('binance','PERPETUAL','NVDAUSDT',observed_at=0,
        venue_asset_id='NVDAUSDT',quote_currency='USDT',underlying_id='US_EQUITY/US/NVDA')
HL=equity_instrument('hyperliquid','PERPETUAL','xyz:NVDA',observed_at=0,
        venue_asset_id='110002',dex='xyz',quote_currency='USD',
        underlying_id='US_EQUITY/US/NVDA',contract_multiplier=1)
META={'dexes':[None,{'name':'xyz'}],'meta':{'universe':[
    {'name':'xyz:A'},{'name':'xyz:B'},{'name':'xyz:NVDA','szDecimals':3,'maxLeverage':10}]}}


class NativeExecutionTest(TestCase):
    def test_binance_ioc_and_protection_use_exact_native_symbol(self):
        contract=equity_native_contract(BINANCE,BINANCE_ROW)
        buy=prepare_equity_ioc(contract,'buy','1.029','100.001','.001','id-1',closing=False)
        self.assertEqual(buy['parameters']['symbol'],'NVDAUSDT')
        self.assertEqual(Decimal(buy['quantity']),Decimal('1.02'))
        self.assertEqual(Decimal(buy['limit_price']),Decimal('100.10'))
        self.assertFalse(buy['contract_units_confirmed'])
        self.assertFalse(buy['orders_authorized'])
        close=prepare_equity_ioc(contract,'sell',1,'100.001','.001','id-2',closing=True)
        self.assertEqual(close['parameters']['reduceOnly'],'true')
        self.assertGreaterEqual(Decimal(close['limit_price']),Decimal('100.001')*Decimal('.999'))
        protection=prepare_equity_protection(contract,'1.02',100,'90.001',120,'id-1',.001)
        self.assertEqual(Decimal(protection['parameters'][0]['triggerPrice']),Decimal('90.01'))
        self.assertEqual({o['type'] for o in protection['parameters']},{'STOP_MARKET','TAKE_PROFIT_MARKET'})
        self.assertTrue(all(o['symbol']=='NVDAUSDT' and o['reduceOnly']=='true' for o in protection['parameters']))
        self.assertFalse(protection['protected'])
        with self.assertRaises(ValueError):
            equity_native_contract(BINANCE,{**BINANCE_ROW,'underlyingType':'COIN'})
        with self.assertRaises(ValueError):
            prepare_equity_ioc(contract,'buy',101,100,.001,'id-3',closing=False)

    def test_hip3_wire_asset_and_owned_protection(self):
        contract=equity_native_contract(HL,META)
        sell=prepare_equity_ioc(contract,'sell','1.0029','100.0001','.001','id-1',closing=True)
        wire=sell['action']['orders'][0]
        self.assertEqual(wire['a'],110002)
        self.assertTrue(wire['r'])
        self.assertEqual(Decimal(wire['s']),Decimal('1.002'))
        self.assertGreaterEqual(Decimal(wire['p']),Decimal('100.0001')*Decimal('.999'))
        protection=prepare_equity_protection(contract,-1,100,110,80,'id-2',.001)
        wires=protection['action']['orders']
        self.assertEqual({o['a'] for o in wires},{110002})
        self.assertTrue(all(o['r'] and o['b'] for o in wires))
        self.assertEqual({o['t']['trigger']['tpsl'] for o in wires},{'sl','tp'})
        with self.assertRaises(ValueError):
            equity_native_contract({**HL,'venue_asset_id':'2'},META)

    def test_legacy_binance_transport_uses_same_ioc_parameters(self):
        client=object.__new__(BinanceTradingClient)
        client._get_precision=Mock(return_value=BinanceTradingClient.precision_from_symbol(BINANCE_ROW))
        client._request=Mock(return_value={'orderId':1,'executedQty':'1.02','status':'FILLED'})
        client._confirm_um_order_response=Mock(return_value={'orderId':1,'executedQty':'1.02','status':'FILLED'})
        client.environment='mainnet'
        result=client.place_order('BTC','BUY','1.029','LIMIT','100.109','IOC',
                                  reduce_only=True,client_order_id='old-client')
        args=client._request.call_args
        self.assertEqual(args.args[:2],('POST','/papi/v1/um/order'))
        self.assertEqual(args.args[2]['symbol'],'BTCUSDT')
        self.assertEqual(Decimal(args.args[2]['price']),Decimal('100.10'))
        self.assertEqual(Decimal(str(result['quantity'])),Decimal('1.02'))

    def test_equity_receipt_preserves_native_identity_and_unknown_state(self):
        binding={'exchange':'hyperliquid','canonical_identity_digest':'wallet-proof'}
        journal={'client_order_id':'id-1','payload':{'market_type':'US_EQUITY',
                 'instrument_id':HL['instrument_id'],'exchange':'hyperliquid',
                 'capital_identity_digest':'wallet-proof','intent':{'symbol':'xyz:NVDA'},
                 'quantity':'2'}}
        with patch('services.trading_engines.live_reconciliation.verify'), patch(
                'services.trading_engines.live_reconciliation.observe_order',
                return_value={'status':'unknownOid','order_id':None,'filled_quantity':None}) as observe:
            receipt=observe_equity_receipt(binding,{},journal,HL)
            observe.assert_called_once_with('hyperliquid',{},'xyz:NVDA','id-1',native=True)
        self.assertEqual(receipt['assessment']['suggested_state'],'RECONCILIATION_REQUIRED')
        self.assertFalse(receipt['orders_authorized'])
        with self.assertRaises(ValueError):
            observe_equity_receipt(binding,{},journal,{**HL,'venue_symbol':'NVDA'})
