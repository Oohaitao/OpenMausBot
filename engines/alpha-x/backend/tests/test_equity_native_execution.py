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

    def test_journal_freezes_rounded_native_request_and_rejects_dispatch(self):
        from services.trading_engines.live_journal import prepare_equity,persist_before_dispatch
        contract=equity_native_contract(HL,META)
        binding={'exchange':'hyperliquid','canonical_identity_digest':'wallet-proof',
                 'identity_binding_id':'binding-1','policy_hash':'policy','revision':1}
        intent={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],
                'symbol':'xyz:NVDA','position_action':'OPEN','operation':'buy'}
        args=dict(quantity='1.0029',reference_price=100,slippage=.001,equity=1000,
                  risk_policy_version='risk',holding_policy={'max_additions':1},account_risk={'checks_passed':True})
        first=prepare_equity(1,'version','intent-1',intent,binding,contract,**args)
        again=prepare_equity(1,'version','intent-1',intent,binding,contract,**args)
        self.assertEqual(first,again)
        self.assertEqual(Decimal(first['payload']['quantity']),Decimal('1.002'))
        self.assertEqual(first['payload']['native_request']['client_order_id'],first['client_order_id'])
        self.assertFalse(first['dispatch_permitted'])
        changed=prepare_equity(1,'version','intent-1',intent,binding,contract,**{**args,'quantity':2})
        self.assertEqual(first['client_order_id'],changed['client_order_id'])
        self.assertNotEqual(first['request_hash'],changed['request_hash'])
        conn=Mock()
        with self.assertRaisesRegex(ValueError,'EQUITY_LIVE_DISPATCH_NOT_ENABLED'):
            persist_before_dispatch(conn,1,first)
        conn.execute.assert_not_called()

    def test_native_receipts_keep_fee_currencies_and_project_owned_size(self):
        from services.trading_engines.live_reconciliation import fill_receipts,project_equity_family
        binding={'exchange':'binance','canonical_identity_digest':'wallet-proof'}
        root={'id':'root','account_id':1,'strategy_version_id':'v','client_order_id':'id-1',
              'payload':{'market_type':'US_EQUITY','instrument_id':BINANCE['instrument_id'],
                 'exchange':'binance','capital_identity_digest':'wallet-proof','position_action':'OPEN',
                 'intent':{'symbol':'NVDAUSDT','operation':'buy'},'native_side':'buy','quantity':'2'}}
        trades=[{'orderId':11,'symbol':'NVDAUSDT','id':101,'qty':'1','price':'100',
                 'commission':'0.1','commissionAsset':'USDT','side':'BUY','positionSide':'BOTH','time':1000},
                {'orderId':11,'symbol':'NVDAUSDT','id':102,'qty':'1','price':'101',
                 'commission':'0.01','commissionAsset':'BNB','side':'BUY','positionSide':'BOTH','time':1001}]
        with patch('services.trading_engines.live_reconciliation.verify'),patch(
                'services.trading_engines.live_reconciliation.observe_order',
                return_value={'status':'FILLED','order_id':'11','filled_quantity':'2'}),patch(
                'services.trading_engines.live_reconciliation._binance_reader',return_value=Mock(return_value=trades)):
            observed=observe_equity_receipt(binding,{},root,BINANCE)
        self.assertEqual(observed['fill_cost_status'],'COMPLETE')
        self.assertEqual(observed['fees_by_currency'],{'USDT':'0.1','BNB':'0.01'})
        child={**root,'id':'child','payload':{**root['payload'],'parent_id':'root',
                 'position_action':'REDUCE','native_side':'sell'}}
        receipt={'fill_id':'binance:NVDAUSDT:103','quantity':'1','price':'102',
                 'fee':'0.1','fee_currency':'USDT','at':2}
        proof={**observed,'filled_quantity':'1','fill_receipts':[receipt]}
        projection=project_equity_family(root,[root,child],{'root':observed,'child':proof})
        self.assertEqual(projection['quantity'],'1')
        self.assertEqual(projection['fees_by_currency'],{'USDT':'0.2','BNB':'0.01'})
        self.assertIsNone(projection['net_pnl_usd'])
        with self.assertRaises(ValueError):
            project_equity_family(root,[root,child],{'root':observed,'child':{**proof,'fill_receipts':observed['fill_receipts']}})

    def test_protection_recovery_requires_pair_and_never_cancels_external(self):
        from services.trading_engines.live_recovery import equity_protection_recovery
        contract=equity_native_contract(BINANCE,BINANCE_ROW)
        prepared=prepare_equity_protection(contract,2,100,90,120,'id-1',.001)
        orders=[{'symbol':'NVDAUSDT','order_id':str(i),'client_order_id':o['clientAlgoId'],
                 'side':o['side'].lower(),'order_type':o['type'],'quantity':o['quantity'],
                 'trigger_price':o['triggerPrice'],'reduce_only':True}
                for i,o in enumerate(prepared['parameters'],1)]
        old={**orders[0],'order_id':'3','client_order_id':'old'}
        result=equity_protection_recovery(contract,prepared,2,2,orders+[old],{'3'})
        self.assertEqual(result['status'],'REPLACEMENT_PAIR_OBSERVED')
        self.assertEqual(result['cancel_candidates'],['3'])
        self.assertFalse(result['orders_authorized'])
        self.assertFalse(result['protected'])
        self.assertTrue(equity_protection_recovery(contract,prepared,2,2,orders,[])['protected'])
        self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders+[old],[])['status'],
                         'EXTERNAL_PROTECTION_CONFLICT')
        self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders[:1]+[old],{'3'})['cancel_candidates'],[])
        self.assertEqual(equity_protection_recovery(contract,prepared,1,2,orders,[])['status'],
                         'POSITION_OR_SCOPE_MISMATCH')
