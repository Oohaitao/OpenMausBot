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


LEGACY_LIMITS={'symbols':[],'max_trade_risk':.004,'max_daily_loss':.015,'max_drawdown':.08,
               'max_slippage':.002,'max_positions':1,'max_orders_per_hour':3,
               'max_consecutive_losses':2,'cooldown_seconds':1800}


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
                 'intent':{'symbol':'NVDAUSDT','operation':'buy'},'native_side':'buy','quantity':'2','submitted_at':1}}
        trades=[{'orderId':11,'symbol':'NVDAUSDT','id':101,'qty':'1','price':'100',
                 'commission':'0.1','commissionAsset':'USDT','side':'BUY','positionSide':'BOTH','time':1000},
                {'orderId':11,'symbol':'NVDAUSDT','id':102,'qty':'1','price':'101',
                 'commission':'0.01','commissionAsset':'BNB','side':'BUY','positionSide':'BOTH','time':1001}]
        with patch('services.trading_engines.live_reconciliation.verify'),patch(
                'services.trading_engines.live_reconciliation.observe_order',
                return_value={'status':'FILLED','order_id':'11','filled_quantity':'2'}),patch(
                'services.trading_engines.live_reconciliation._binance_reader',return_value=Mock(return_value=trades)) as reader,patch(
                'services.trading_engines.live_reconciliation.time.time',return_value=2):
            observed=observe_equity_receipt(binding,{},root,BINANCE)
            self.assertEqual(reader.return_value.call_args.kwargs,
                             {'symbol':'NVDAUSDT','startTime':1000,'endTime':2000,'limit':1000})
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

    def test_equity_mandate_consumes_current_admission(self):
        from services.trading_engines.live_execution_gate import equity_mandate_evidence
        from services.evidence_hash import digest
        item=HL
        baseline={'instrument_id':HL['instrument_id'],'version':1}
        definition={'market_type':'US_EQUITY','account_id':1,'instrument_id':HL['instrument_id']}
        mandate={'execution_mode':'LIVE','is_active':'true','engine_type':'FACTOR_DRIVEN',
                 'ledger_currency':'USD','max_leverage':1,'enabled':True,'revision':1,'exchange':'hyperliquid',
                 'identity_binding_id':'binding','configured_venue':'hyperliquid','policy_hash':'existing-policy',
                 'binding_status':'ACTIVE','write_enabled':True,'verified_at':120,
                 'canonical_identity_digest':'wallet-proof','binding_engine':'FACTOR_DRIVEN'}
        version={'definition':definition,'definition_hash':digest(definition),'state':'APPROVED',
                 'evaluation_id':'eval','report':{'baseline':baseline},
                 'admission_state':'SHADOW_PROBATION','evidence':{'evaluation_id':'eval'}}
        conn=Mock()
        conn.execute.return_value.mappings.return_value.one.return_value=mandate
        conn.execute.return_value.mappings.return_value.one_or_none.return_value=version
        receipt={'baseline':baseline,'instrument_id':HL['instrument_id'],'evaluation_id':'eval'}
        with patch('services.account_scope.require_owned_account'),patch(
                'services.canonical_market.source.require_market_instrument',return_value=item),patch(
                'services.canonical_market.source.equity_baseline',return_value=baseline),patch(
                'services.trading_engines.live_execution_gate.configured_limits') as risk, patch(
                'services.strategy_review.equity_live_review_evidence') as review:
            proof=equity_mandate_evidence(conn,1,1,'v',HL['instrument_id'])
            self.assertIn('EQUITY_LIVE_ADMISSION_REQUIRED',proof['local_blockers'])
            review.assert_not_called()
            version.update(admission_state='LIVE_ELIGIBLE',evidence={'evaluation_id':'eval',
                           'review_id':'review','equity_live_review':receipt})
            receipt['risk_policy_version']=digest({'max_leverage':1})
            risk.return_value.model_dump.return_value={'max_leverage':2}
            proof=equity_mandate_evidence(conn,1,1,'v',HL['instrument_id'])
            self.assertIn('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED',proof['local_blockers'])
            risk.return_value.model_dump.return_value={'max_leverage':1}
            proof=equity_mandate_evidence(conn,1,1,'v',HL['instrument_id'])
            self.assertEqual(proof['local_blockers'],[])
            self.assertFalse(proof['orders_authorized'])
            review.assert_not_called()
            mandate['configured_venue']='binance'
            proof=equity_mandate_evidence(conn,1,1,'v',HL['instrument_id'])
            self.assertIn('EQUITY_LIVE_ACCOUNT_CONFIGURATION_REQUIRED',proof['local_blockers'])
            mandate['configured_venue']='hyperliquid'
            version['evaluation_id']='new-eval'
            proof=equity_mandate_evidence(conn,1,1,'v',HL['instrument_id'])
            self.assertIn('EQUITY_LIVE_ADMISSION_REQUIRED',proof['local_blockers'])


    def test_prepared_journal_never_becomes_submitted_and_conflicts_are_rejected(self):
        from services.trading_engines.live_journal import prepare_equity,persist_equity_prepared
        baseline={'instrument_id':HL['instrument_id'],'version':1}
        contract=equity_native_contract(HL,META)
        binding={'exchange':'hyperliquid','canonical_identity_digest':'wallet-proof',
                 'identity_binding_id':'binding-1','policy_hash':'policy','revision':1}
        intent={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'baseline':baseline,
                'symbol':'xyz:NVDA','position_action':'OPEN','operation':'buy'}
        record=prepare_equity(1,'v','intent-1',intent,binding,contract,quantity=1,
                reference_price=100,slippage=.001,equity=1000,risk_policy_version='risk',
                holding_policy={'max_additions':1},account_risk={'checks_passed':True})
        proof={'local_blockers':[],'mandate_revision':1,'identity_binding_id':'binding-1',
               'policy_hash':'policy','capital_identity_digest':'wallet-proof','baseline':baseline}
        conn=Mock();conn.execute.return_value.rowcount=1
        with patch('services.trading_engines.live_execution_gate.equity_mandate_evidence',return_value=proof),patch(
                'services.trading_engines.live_journal.existing',return_value=None):
            saved=persist_equity_prepared(conn,1,record)
        self.assertEqual(saved['state'],'INTENT_READY')
        self.assertFalse(saved['dispatch_permitted'])
        self.assertEqual(saved['payload']['native_submission_phase'],'PREPARED_NOT_DISPATCHED')
        self.assertNotIn('submitted_at',saved['payload'])
        self.assertIn("'INTENT_READY'",str(conn.execute.call_args.args[0]))
        with patch('services.trading_engines.live_execution_gate.equity_mandate_evidence',return_value=proof),patch(
                'services.trading_engines.live_journal.existing',return_value=saved):
            self.assertFalse(persist_equity_prepared(conn,1,record)['new_record'])
            with self.assertRaises(ValueError):
                persist_equity_prepared(conn,1,{**record,'request_hash':'tampered'})
        with patch('services.trading_engines.live_execution_gate.equity_mandate_evidence',
                   return_value={**proof,'local_blockers':['EQUITY_LIVE_ADMISSION_REQUIRED']}):
            with self.assertRaisesRegex(ValueError,'EQUITY_LIVE_LOCAL_AUTHORIZATION_UNAVAILABLE'):
                persist_equity_prepared(conn,1,record)

    def test_native_cashflows_keep_reported_pnl_and_fee_currency(self):
        from services.trading_engines.live_reconciliation import project_equity_family
        payload={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'exchange':'hyperliquid',
                 'capital_identity_digest':'wallet-proof','position_action':'OPEN','intent':{'operation':'buy'}}
        root={'id':'root','account_id':1,'strategy_version_id':'v','payload':payload}
        child={**root,'id':'child','payload':{**payload,'parent_id':'root','position_action':'REDUCE'}}
        def proof(q,px,at,id):
            return {'instrument_id':HL['instrument_id'],'assessment':{'terminal':True,'blockers':[]},
                    'filled_quantity':str(q),'fill_cost_status':'COMPLETE','fill_receipts':[
                    {'fill_id':id,'quantity':str(q),'price':str(px),'fee':'0.1','fee_currency':'USDC','at':at}]}
        observations={'root':proof(2,100,1,'a'),'child':proof(1,110,2,'b')}
        observations['root']['fill_receipts'][0]['venue_closed_pnl']='0'
        observations['child']['fill_receipts'][0]['venue_closed_pnl']='9.85'
        reported=project_equity_family(root,[root,child],observations)
        self.assertEqual(reported['venue_cashflows']['reported_realized_pnl'],'9.85')
        self.assertEqual(reported['venue_cashflows']['fees_by_currency'],{'USDC':'0.2'})
        self.assertEqual(reported['quantity'],'1')
        self.assertIsNone(reported['net_pnl_usd'])

    def test_equity_reconciliation_persists_only_observed_receipts(self):
        from services.trading_engines import live_reconciliation as lr
        root={'id':'root','account_id':1,'strategy_version_id':'v','client_order_id':'id-1',
              'state':'SUBMITTED','payload':{'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],
                  'exchange':'hyperliquid','identity_binding_id':'binding',
                  'capital_identity_digest':'wallet-proof','position_action':'OPEN','intent':{'operation':'buy'}}}
        binding={'exchange':'hyperliquid','identity_binding_id':'binding','canonical_identity_digest':'wallet-proof'}
        proof={'instrument_id':HL['instrument_id'],'assessment':{'terminal':True,'blockers':[]},
               'filled_quantity':'1','fill_cost_status':'COMPLETE','fill_receipts':[
                   {'fill_id':'fill','quantity':'1','price':'100','fee':'0.1','fee_currency':'USD','at':1}]}
        from unittest.mock import MagicMock
        reader,writer,lease=MagicMock(),MagicMock(),Mock()
        connection=writer.begin.return_value.__enter__.return_value
        connection.execute.return_value.mappings.return_value.one_or_none.return_value=None
        lease.owned.return_value=True
        with patch.object(lr,'owns_dispatch',return_value=True),patch.object(lr,'read_engine',return_value=reader),patch.object(
                lr,'trading_write_engine',return_value=writer),patch.object(lr,'scope',return_value=(binding,{})),patch.object(
                lr,'family',return_value=(root,[root])),patch.object(lr,'verify'),patch.object(
                lr,'observe_equity_receipt',return_value=proof) as observe,patch(
                'services.canonical_market.source.require_market_instrument',return_value=HL),patch.object(
                lr,'_hyperliquid_address',return_value='offline'),patch.object(lr,'read_windows',return_value=[]):
            result=lr.reconcile_equity_family(1,1,'root',lease=lease)
            self.assertEqual(result['orders_submitted'],0)
            self.assertEqual(result['receipt_status'],'NATIVE_RECEIPTS_COMPLETE')
            self.assertEqual(connection.execute.call_count,1)
            sql,params=connection.execute.call_args.args
            self.assertNotIn('SET state',str(sql))
            self.assertIn('native_fill_ledger',params['payload'])
            root['state']='INTENT_READY'
            with self.assertRaisesRegex(ValueError,'EQUITY_LIVE_ORDER_NOT_DISPATCHED'):
                lr.reconcile_equity_family(1,1,'root',lease=lease)
            self.assertEqual(observe.call_count,1)

    def test_fee_conversion_uses_fee_currency_and_receipt_time(self):
        from services.trading_engines.live_reconciliation import equity_fee_valuation
        receipts=[{'fill_id':'a','fee_currency':'USDC','fee':'1','at':120.25},
                  {'fill_id':'b','fee_currency':'BNB','fee':'.01','at':121},
                  {'fill_id':'c','fee_currency':'USD','fee':'-.2','at':121}]
        observations={'root':{'assessment':{'terminal':True,'blockers':[]},'fill_cost_status':'COMPLETE',
                              'fill_receipts':receipts}}
        conn=Mock()
        conn.execute.return_value.mappings.return_value.one_or_none.side_effect=[
            {'quote_to_usd':'0.99','observed_at':119,'received_at':122,'source':'test'},None]
        result=equity_fee_valuation(conn,observations,130)
        self.assertEqual(result['status'],'INCOMPLETE')
        self.assertIsNone(result['fees_usd'])
        self.assertEqual(Decimal(result['observed_fees_usd']),Decimal('.79'))
        self.assertEqual(result['missing_fx_fill_ids'],['b'])
        self.assertEqual(conn.execute.call_args_list[0].args[1],{'currency':'USDC','at':120,'known':130})
        conn.execute.return_value.mappings.return_value.one_or_none.side_effect=[
            {'quote_to_usd':'0.99','observed_at':119,'received_at':122,'source':'test'},
            {'quote_to_usd':'600','observed_at':120,'received_at':121,'source':'test'}]
        result=equity_fee_valuation(conn,observations,130)
        self.assertEqual(Decimal(result['fees_usd']),Decimal('6.79'))
        self.assertEqual(result['status'],'COMPLETE')

    def test_protection_cancel_requests_preserve_native_asset_and_ownership(self):
        from services.trading_engines.live_recovery import equity_protection_recovery
        for contract in (equity_native_contract(BINANCE,BINANCE_ROW),equity_native_contract(HL,META)):
            prepared=prepare_equity_protection(contract,2,100,90,120,'id-1',.001)
            if contract['venue']=='binance':
                orders=[{'symbol':contract['symbol'],'order_id':str(i),'client_order_id':o['clientAlgoId'],
                         'side':o['side'].lower(),'order_type':o['type'],'quantity':o['quantity'],
                         'trigger_price':o['triggerPrice'],'reduce_only':True}
                        for i,o in enumerate(prepared['parameters'],1)]
                request={'method':'DELETE','endpoint':'/papi/v1/um/algo/order','parameters':{'algoId':3}}
            else:
                orders=[{'symbol':contract['symbol'],'order_id':str(i),'client_order_id':o['c'],
                         'side':'buy' if o['b'] else 'sell','order_type':'STOP_MARKET' if o['t']['trigger']['tpsl']=='sl' else 'TAKE_PROFIT_MARKET',
                         'quantity':o['s'],'trigger_price':o['t']['trigger']['triggerPx'],'reduce_only':True}
                        for i,o in enumerate(prepared['action']['orders'],1)]
                request={'action':{'type':'cancel','cancels':[{'a':110002,'o':3}]}}
            old={**orders[0],'order_id':'3','client_order_id':'old'}
            result=equity_protection_recovery(contract,prepared,2,2,orders+[old],{'3'})
            self.assertEqual(len(result['cancel_requests']),1)
            self.assertEqual({k:result['cancel_requests'][0][k] for k in request},request)
            self.assertFalse(result['orders_authorized'])
            self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders[:1]+[old],{'3'})['cancel_requests'],[])
            self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders+[old],[])['cancel_requests'],[])

    def test_frozen_native_transport_revalidation_and_offline_signing(self):
        from services.trading_engines.live_journal import prepare_equity
        from services.trading_engines.live_exchange_adapters import prepared_equity_transport
        from hyperliquid.utils.signing import sign_l1_action
        from eth_account import Account
        import hashlib,hmac
        from urllib.parse import urlencode
        binding={'exchange':'hyperliquid','canonical_identity_digest':'wallet-proof',
                 'identity_binding_id':'binding','policy_hash':'policy','revision':1}
        baseline={'instrument_id':HL['instrument_id'],'version':1}
        def prepared(contract,binding):
            intent={'market_type':'US_EQUITY','instrument_id':contract['instrument_id'],
                    'baseline':baseline,'symbol':contract['symbol'],'position_action':'OPEN','operation':'buy'}
            r=prepare_equity(1,'v','intent',intent,binding,contract,quantity=1,reference_price=100,
                slippage=.001,equity=1000,risk_policy_version='risk',
                holding_policy={'max_additions':1},account_risk={'checks_passed':True})
            return {**r,'state':'INTENT_READY','payload':{**r['payload'],
                'native_submission_request_hash':r['request_hash'],
                'native_submission_phase':'PREPARED_NOT_DISPATCHED',
                'local_authorization':{'local_blockers':[],'baseline':baseline,'policy_hash':'policy',
                    'mandate_revision':1,'identity_binding_id':'binding','capital_identity_digest':'wallet-proof'}}}
        hl=equity_native_contract(HL,META)
        record=prepared(hl,binding)
        wire=prepared_equity_transport(record,hl)
        self.assertFalse(wire['orders_authorized'])
        # Test-only ephemeral signer, never read configured credentials or transmit.
        signer=Account.create()
        signature=sign_l1_action(signer,wire['action'],None,1800000000000,None,False)
        self.assertEqual(set(signature),{'r','s','v'})
        with self.assertRaises(ValueError):
            prepared_equity_transport(record,{**hl,'asset':2})
        with self.assertRaises(ValueError):
            prepared_equity_transport({**record,'state':'SUBMITTED'},hl)
        with self.assertRaises(ValueError):
            prepared_equity_transport({**record,'payload':{**record['payload'],'quantity':'2'}},hl)
        bn=equity_native_contract({**BINANCE,'contract_multiplier':1},BINANCE_ROW)
        wire=prepared_equity_transport(prepared(bn,{**binding,'exchange':'binance'}),bn)
        client=object.__new__(BinanceTradingClient)
        client.secret_key='offline-fixture-not-a-real-key'
        client._get_timestamp=Mock(return_value=1800000000000)
        signed=client._prepare_signed_params(wire['parameters'])
        sig=signed.pop('signature')
        self.assertEqual(sig,hmac.new(client.secret_key.encode(),urlencode(signed).encode(),hashlib.sha256).hexdigest())
        self.assertNotIn('signature',wire['parameters'])

    def test_equity_fee_valuation_requires_actual_per_receipt_fx(self):
        from services.trading_engines.live_reconciliation import equity_fee_valuation
        from unittest.mock import MagicMock
        conn=MagicMock()
        receipts=[{'fill_id':'a','fee_currency':'USDT','fee':'2','at':120},
                  {'fill_id':'b','fee_currency':'BNB','fee':'0.01','at':180},
                  {'fill_id':'c','fee_currency':'USD','fee':'-0.1','at':200}]
        evidence={'root':{'assessment':{'terminal':True,'blockers':[]},'fill_cost_status':'COMPLETE','fill_receipts':receipts}}
        conn.execute.return_value.mappings.return_value.one_or_none.side_effect=[{'quote_to_usd':'0.99','observed_at':119,'received_at':120,'source':'venue-fx'},None]
        r=equity_fee_valuation(conn,evidence,240)
        self.assertEqual(r['status'],'INCOMPLETE')
        self.assertIsNone(r['fees_usd'])
        self.assertEqual(Decimal(r['observed_fees_usd']),Decimal('1.88'))
        self.assertEqual(r['missing_fx_fill_ids'],['b'])
        conn.execute.return_value.mappings.return_value.one_or_none.side_effect=[{'quote_to_usd':'0.99','observed_at':119,'received_at':120,'source':'venue-fx'},{'quote_to_usd':'600','observed_at':179,'received_at':180,'source':'venue-fx'}]
        r=equity_fee_valuation(conn,evidence,240)
        self.assertEqual(r['status'],'COMPLETE')
        self.assertEqual(Decimal(r['fees_usd']),Decimal('7.88'))
        self.assertEqual(r['receipts'][1]['fx_observed_at'],179)
        self.assertEqual(conn.execute.call_args.args[1]['at'],180)

    def test_protection_cancel_wires_are_exact_owned_and_pair_first(self):
        from services.trading_engines.live_recovery import equity_protection_recovery
        contract=equity_native_contract(HL,META)
        prepared=prepare_equity_protection(contract,2,100,90,120,'id-1',.001)
        orders=[]
        for i,w in enumerate(prepared['action']['orders'],1):
            t=w['t']['trigger']
            orders.append({'symbol':contract['symbol'],'order_id':str(i),'client_order_id':w['c'],
                'side':'sell','order_type':'STOP_MARKET' if t['tpsl']=='sl' else 'TAKE_PROFIT_MARKET',
                'quantity':w['s'],'trigger_price':t['triggerPx'],'reduce_only':True})
        old={**orders[0],'order_id':'3','client_order_id':'old'}
        proof=equity_protection_recovery(contract,prepared,2,2,orders+[old],{'3'})
        self.assertEqual(proof['cancel_requests'][0]['action'],{'type':'cancel','cancels':[{'a':110002,'o':3}]})
        self.assertFalse(proof['cancel_requests'][0]['orders_authorized'])
        self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders[:1]+[old],{'3'})['cancel_requests'],[])
        self.assertEqual(equity_protection_recovery(contract,prepared,'2.000001',2,orders+[old],{'3'})['cancel_requests'],[])
        self.assertEqual(equity_protection_recovery(contract,prepared,2,2,orders+[old],set())['cancel_requests'],[])

    def test_binance_closed_settlement_checks_exact_fills_and_actual_assets(self):
        from services.trading_engines.live_reconciliation import binance_equity_settlement
        trade=lambda tid,oid,at,pnl,side: {'id':tid,'orderId':oid,'time':at,'symbol':'NVDAUSDT',
            'positionSide':'BOTH','side':side,'qty':'1','price':'100' if side=='BUY' else '110',
            'commission':'0.1','commissionAsset':'BNB','realizedPnl':pnl}
        trades=[trade(1,11,1000,'0','BUY'),trade(2,12,3000,'10','SELL')]
        receipts=[{'fill_id':f"binance:NVDAUSDT:{r['id']}",'order_id':str(r['orderId']),
            'quantity':r['qty'],'price':r['price'],'fee':r['commission'],
            'fee_currency':r['commissionAsset'],'venue_realized_pnl':r['realizedPnl'],'at':r['time']/1000}
            for r in trades]
        obs={'root':{'fill_receipts':[receipts[0]]},'close':{'fill_receipts':[receipts[1]]}}
        projection={'status':'NATIVE_RECEIPTS_COMPLETE','quantity':'0'}
        pnl={'symbol':'NVDAUSDT','incomeType':'REALIZED_PNL','tranId':'1','tradeId':'2',
             'time':3000,'asset':'USDT','income':'10'}
        funding={'symbol':'NVDAUSDT','incomeType':'FUNDING_FEE','tranId':'1','tradeId':'',
                 'time':2000,'asset':'USDC','income':'-0.2'}
        get=Mock(side_effect=[trades,[pnl],[funding]])
        with patch('services.trading_engines.live_reconciliation._binance_reader',return_value=get):
            result=binance_equity_settlement({},BINANCE,obs,projection,4)
        self.assertEqual(result['status'],'OBSERVED')
        self.assertEqual(result['amounts_by_type_currency'],{'REALIZED_PNL':{'USDT':'10'},'FUNDING_FEE':{'USDC':'-0.2'}})
        self.assertIsNone(result['net_pnl_usd'])
        self.assertTrue(result['evidence_hash'])
        get=Mock(side_effect=[trades+[trade(3,13,2000,'0','BUY')]])
        with patch('services.trading_engines.live_reconciliation._binance_reader',return_value=get):
            self.assertEqual(binance_equity_settlement({},BINANCE,obs,projection,4)['reason'],
                             'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED')
        get=Mock(side_effect=[trades,[],[funding]])
        with patch('services.trading_engines.live_reconciliation._binance_reader',return_value=get):
            self.assertEqual(binance_equity_settlement({},BINANCE,obs,projection,4)['reason'],
                             'NATIVE_REALIZED_PNL_UNCONFIRMED')
        get=Mock(side_effect=[trades,[pnl],[{**funding,'time':1000}]])
        with patch('services.trading_engines.live_reconciliation._binance_reader',return_value=get):
            self.assertEqual(binance_equity_settlement({},BINANCE,obs,projection,4)['reason'],
                             'FUNDING_BOUNDARY_UNCONFIRMED')
        with patch('services.trading_engines.live_reconciliation._binance_reader') as reader:
            self.assertEqual(binance_equity_settlement({},BINANCE,obs,projection,100*86400)['reason'],
                             'NATIVE_SETTLEMENT_WINDOW_UNAVAILABLE')
            reader.assert_not_called()

    def test_xyz_native_cashflows_use_actual_fills_and_funding(self):
        from services.trading_engines.live_reconciliation import hyperliquid_equity_settlement
        item={**HL,'venue_metadata':{'collateral_token_index':0}}
        trades=[{'coin':'xyz:NVDA','tid':1,'oid':11,'time':1000,'sz':'1','px':'100',
                 'feeToken':'USDC','fee':'0.1','closedPnl':'0'},
                {'coin':'xyz:NVDA','tid':2,'oid':12,'time':3000,'sz':'1','px':'110',
                 'feeToken':'USDC','fee':'0.1','closedPnl':'10'}]
        receipts=[{'fill_id':f"hyperliquid:xyz:NVDA:{r['tid']}",'order_id':str(r['oid']),
                   'at':r['time']/1000,'quantity':r['sz'],'price':r['px'],'fee':r['fee'],
                   'fee_currency':r['feeToken'],'venue_closed_pnl':r['closedPnl']} for r in trades]
        funding=[{'time':2000,'hash':'receipt','delta':{'type':'funding','coin':'xyz:NVDA',
                   'usdc':'-0.2','szi':'1','fundingRate':'0.002'}}]
        obs={'root':{'fill_receipts':receipts}}
        projection={'status':'NATIVE_RECEIPTS_COMPLETE','quantity':'0'}
        with patch('services.trading_engines.live_reconciliation._hyperliquid_address',return_value='offline'),patch(
                'services.trading_engines.live_reconciliation.read_windows',side_effect=[trades,funding]):
            result=hyperliquid_equity_settlement({},item,obs,projection,4)
        self.assertEqual(result['status'],'OBSERVED')
        self.assertEqual(result['observed_funding_usdc'],'-0.2')
        self.assertIsNone(result['net_pnl_usd'])
        with patch('services.trading_engines.live_reconciliation._hyperliquid_address',return_value='offline'),patch(
                'services.trading_engines.live_reconciliation.read_windows',side_effect=[trades[:1],funding]):
            self.assertEqual(hyperliquid_equity_settlement({},item,obs,projection,4)['reason'],
                             'NATIVE_SETTLEMENT_LINEAGE_UNCONFIRMED')

    def test_binance_equity_cashflow_completion_requires_funding_and_fx(self):
        from unittest.mock import MagicMock
        from services.trading_engines.live_reconciliation import value_binance_equity_settlement
        item={'venue':'binance','instrument_id':'US_EQUITY/binance/PERPETUAL/NVDAUSDT'}
        outcome={'status':'OBSERVED','begin_ms':1000,'end_ms':3000,'records':[
            {'income_type':'REALIZED_PNL','at_ms':3000,'amount':'10','currency':'USDT'},
            {'income_type':'FUNDING_FEE','at_ms':2000,'amount':'-0.2','currency':'USDC'}]}
        fees={'status':'COMPLETE','fees_usd':'0.1','receipts':[]}
        repo=MagicMock()
        repo.client.query.return_value.named_results.return_value=[
            {'start_ms':0,'end_ms':4000,'event_keys':['2000:Regular'],'response_hash':'official'}]
        conn=MagicMock()
        conn.execute.return_value.mappings.return_value.one_or_none.return_value={'quote_to_usd':'0.99','observed_at':1}
        with patch('services.canonical_market.equity_market.EquityRepository',return_value=repo):
            result=value_binance_equity_settlement(conn,item,outcome,fees,4)
            self.assertEqual(result['status'],'COMPLETE')
            self.assertEqual(result['net_pnl_usd'],'9.602')
            self.assertEqual(value_binance_equity_settlement(conn,item,{**outcome,'records':outcome['records'][:1]},fees,4)['reason'],
                             'NATIVE_FUNDING_COVERAGE_UNCONFIRMED')

    def test_existing_adapters_submit_original_native_request(self):
        from services.trading_engines.live_exchange_adapters import (
            Adapter,BinanceAdaptiveAdapter,HyperliquidAdaptiveAdapter)
        bn=equity_native_contract({**BINANCE,'contract_multiplier':1},BINANCE_ROW)
        hl=equity_native_contract(HL,META)
        for adapter_type,contract in ((BinanceAdaptiveAdapter,bn),(HyperliquidAdaptiveAdapter,hl)):
            adapter=object.__new__(adapter_type)
            Adapter.__init__(adapter,{'exchange':contract['venue'],'canonical_identity_digest':'fixture'},
                             {},Mock(),owned_protection_ids=set(),contract=contract)
            adapter.client=Mock()
            adapter.exchange=Mock()
            adapter.protect=Mock(return_value={'status':'protected'})
            adapter.client.submit_ioc.return_value={'order_id':1,'executed_qty':'1','status':'FILLED'}
            adapter.exchange.update_leverage.return_value={'status':'ok'}
            symbol=contract['symbol']
            request=prepare_equity_ioc(contract,'buy',1,100,.001,'id-1',closing=False)
            intent={'leverage':1,'prior_position_quantity':'0','stop_loss':90,'take_profit':120}
            with patch('services.trading_engines.live_exchange_adapters.observe_order',
                       return_value={'order_id':'1','filled_quantity':'1','status':'filled'}) as observe:
                result=adapter.submit(symbol,'buy',1,100,intent,'id-1',.001,False,native_request=request)
                self.assertTrue(result['protected'])
                if contract['venue']=='binance':
                    adapter.client.submit_ioc.assert_called_once_with(symbol,request['parameters'],leverage=1)
                else:
                    adapter.exchange.order.assert_called_once()
                    self.assertEqual(adapter.exchange.order.call_args.args[:4],(symbol,True,1.,float(request['limit_price'])))
                    observe.assert_called_once_with('hyperliquid',{},symbol,'id-1',native=True)
            adapter.protect.reset_mock()
            adapter.client.submit_ioc.reset_mock()
            adapter.exchange.order.reset_mock()
            reduction=prepare_equity_ioc(contract,'sell',1,100,.001,'id-2',closing=True)
            with patch('services.trading_engines.live_exchange_adapters.observe_order',
                       return_value={'order_id':'2','filled_quantity':'1','status':'filled'}):
                result=adapter.submit(symbol,'sell',1,100,{**intent,'prior_position_quantity':'2'},'id-2',.001,True,native_request=reduction)
            self.assertTrue(result['protected'])
            self.assertEqual(adapter.protect.call_args.args[:3],(symbol,Decimal(1),True))

    def test_binance_replacement_keeps_old_pair_until_new_pair_observed(self):
        client=object.__new__(BinanceTradingClient)
        client.native_symbol='NVDAUSDT'
        client.get_positions=Mock(return_value=[{'symbol':'NVDAUSDT','szi':'2','entry_px':'100'}])
        client._get_precision=Mock(return_value=BinanceTradingClient.precision_from_symbol(BINANCE_ROW))
        old=[{'algoId':1,'clientAlgoId':'old-sl','side':'SELL','reduceOnly':True,'type':'STOP_MARKET','quantity':'1','triggerPrice':'90'},
             {'algoId':2,'clientAlgoId':'old-tp','side':'SELL','reduceOnly':True,'type':'TAKE_PROFIT_MARKET','quantity':'1','triggerPrice':'120'}]
        orders=list(old);events=[]
        client.get_open_algo_orders=Mock(side_effect=lambda **kw:list(orders))
        def place(**kw):
            oid=len(orders)+1
            orders.append({'algoId':oid,'clientAlgoId':kw['client_algo_id'],'side':kw['side'],
                'reduceOnly':True,'type':kw['order_type'],'quantity':str(kw['quantity']),'triggerPrice':str(kw['stop_price'])})
            events.append(('place',oid))
            return {'algo_id':oid,'status':'NEW'}
        def cancel(symbol,oid):
            events.append(('cancel',oid));orders[:]=[o for o in orders if o['algoId']!=oid]
        client.place_stop_order=Mock(side_effect=place)
        client.cancel_algo_order=Mock(side_effect=cancel)
        result=client._replace_position_protection('NVDAUSDT',90,120,position_size=2,is_long=True,
                protection_link_id='id-1',_redis=Mock(),_lease=Mock(),_wallet='fixture',allowed_protection_ids={'1','2'})
        self.assertEqual(result['status'],'protected')
        self.assertEqual(events,[('place',3),('place',4),('cancel',1),('cancel',2)])
        orders[:]=old
        events.clear()
        client.place_stop_order.side_effect=[{'algo_id':3,'status':'NEW'},RuntimeError('test failure')]
        with self.assertRaises(RuntimeError):
            client._replace_position_protection('NVDAUSDT',90,120,position_size=2,is_long=True,
                protection_link_id='id-2',_redis=Mock(),_lease=Mock(),_wallet='fixture',allowed_protection_ids={'1','2'})
        self.assertEqual(events,[])

    def test_legacy_mandate_requires_original_risk_fields_and_has_no_writer(self):
        from services.trading_engines import live_mandate as m
        self.assertFalse(hasattr(m, 'save_mandate'))
        self.assertTrue(callable(m.emergency_stop))
        self.assertEqual(m.LiveLimits.model_validate(LEGACY_LIMITS).model_dump(), LEGACY_LIMITS)
        for field in LEGACY_LIMITS:
            with self.subTest(field=field), self.assertRaises(ValueError):
                m.LiveLimits.model_validate({k:v for k,v in LEGACY_LIMITS.items() if k!=field})
        with self.assertRaises(ValueError):
            m.LiveLimits.model_validate({**LEGACY_LIMITS,'max_slippage':'0.002'})

    def test_legacy_executor_rejects_new_risk_but_preserves_prior_receipts(self):
        from unittest.mock import MagicMock
        from services.trading_engines import live_executor as executor
        engine=MagicMock()
        saved={'state':'UNKNOWN'}
        with patch.object(executor,'trading_write_engine',return_value=engine), patch.object(
                executor,'require_owned_account'), patch.object(executor,'existing',return_value=None) as lookup, patch.object(
                executor,'gate') as gate, patch.object(executor,'exchange_adapter') as adapter:
            for action,operation in [('OPEN','buy'),('ADD','sell'),('OPEN','close'),('CLOSE','sell')]:
                intent={'position_action':action,'operation':operation,'symbol':'BTC'}
                with self.subTest(intent=intent), self.assertRaisesRegex(ValueError,'LEGACY_MANDATE_ENTRY_RETIRED'):
                    executor.execute_intent(1,1,'v','new',intent,lease=Mock(),deadline=100)
            lookup.return_value=saved
            self.assertIs(executor.execute_intent(1,1,'v','old',{'symbol':'BTC','operation':'buy','position_action':'OPEN'},
                lease=Mock(),deadline=100),saved)
            gate.assert_not_called()
            adapter.assert_not_called()

    def test_existing_connection_binding_accepts_owned_equity_account(self):
        from unittest.mock import MagicMock
        from services import trading_connection_settings as settings
        engine=MagicMock()
        connection=engine.begin.return_value.__enter__.return_value
        connection.execute.return_value.scalar_one_or_none.return_value=1
        connection.execute.return_value.scalar_one.side_effect=[False,False,False]
        record={'exchange':'binance','environment':'mainnet'}
        with patch.object(settings,'trading_write_engine',return_value=engine),patch.object(
                settings,'_owned_connection',return_value=record),patch.object(
                settings,'require_owned_account',return_value='US_EQUITY') as own,patch.object(settings,'_sync_wallet') as sync:
            result=settings.link_connection(1,settings.ConnectionLink(id=2,account_id=3,bind=True))
        self.assertTrue(result['bound'])
        own.assert_called_once_with(3,1,connection=connection,market_type=None)
        sync.assert_called_once_with(connection,record,3)
        self.assertTrue(any('INSERT INTO trader_exchange_bindings' in str(call.args[0]) for call in connection.execute.call_args_list))

    def test_actual_binance_balance_preserves_missing_available_funds(self):
        from services import trading_venue_positions as venue
        getter=Mock(side_effect=[
            {'enableReading':True,'enablePortfolioMarginTrading':True},
            {'accountEquity':'1000','accountInitialMargin':'280','totalAvailableBalance':'',
             'accountStatus':'NORMAL'}, {'canTrade':True}])
        with patch.object(venue,'_binance_reader',return_value=getter):
            balance=venue.observe_connection('binance',{'api_key':'fixture','secret_key':'fixture'})
        self.assertEqual(balance['equity'],'1000')
        self.assertEqual(balance['used_margin'],'280')
        self.assertIsNone(balance['available_balance'])
        self.assertFalse(balance['budget_complete'])
        self.assertTrue(balance['venue_capable'])

    def test_shared_executor_native_close_uses_original_durable_order(self):
        from contextlib import ExitStack
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        import time
        from services.trading_engines import live_executor as executor,live_journal as journal
        from services.trading_engines.live_mandate import LiveLimits
        contract=equity_native_contract(HL,META)
        binding={'exchange':'hyperliquid','canonical_identity_digest':'wallet-proof',
                 'identity_binding_id':'binding','policy_hash':'policy','revision':1}
        intent={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'symbol':'xyz:NVDA',
                'operation':'buy','position_action':'OPEN','stop_loss':90,'take_profit':120}
        root={'id':'root','account_id':1,'strategy_version_id':'v','state':'PROTECTED',
              'payload':{'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'intent':intent,
              'identity_binding_id':'binding','capital_identity_digest':'wallet-proof',
              'position_revision':0,'submitted_at':1,'reconciliation':{'filled_quantity':'2'},
              'holding_policy':{'max_holding_seconds':60,'max_additions':0,'min_action_interval_seconds':0,
                  'max_position_portion':.1,'leverage_cap':1,'allow_reduce':True}}}
        close={**intent,'operation':'close','position_action':'REDUCE','portion':.5,'expected_position_revision':0}
        engine=MagicMock();conn=engine.begin.return_value.__enter__.return_value
        conn.execute.return_value.mappings.return_value.one_or_none.return_value=root
        conn.execute.return_value.rowcount=1
        adapter=Mock();adapter.price.return_value=100
        adapter.submit.return_value={'order_id':'exit','terminal':True,'filled_quantity':'1'}
        trader=Mock();trader.model_dump.return_value={'max_leverage':1}
        rules=SimpleNamespace(exchange_request_timeout_seconds=3)
        gate=(binding,{}, {'max_leverage':1,'revision':None},{'id':'v','definition':{}},LiveLimits.model_validate(LEGACY_LIMITS),None)
        stored={}
        def persist(connection,owner,record):
            row=journal.persist_before_dispatch(connection,owner,record)
            stored.update(row)
            return row
        with ExitStack() as stack:
            mocks={name:stack.enter_context(patch.object(executor,name,return_value=value)) for name,value in {
                'trading_write_engine':engine,'require_owned_account':None,'gate':gate,
                'frozen_context':{'journals':[root]},'configured_limits':trader,'runtime_policy':rules,
                'observe_positions':{'status':'available','items':[{'symbol':'xyz:NVDA','id':'xyz:xyz:NVDA','quantity':'2'}]},
                'load_equity_contract':contract,'exchange_adapter':adapter}.items()}
            stack.enter_context(patch('services.canonical_market.source.require_market_instrument',return_value=HL))
            stack.enter_context(patch.object(journal,'existing',return_value=None))
            stack.enter_context(patch.object(executor,'existing',side_effect=lambda *a,**kw:dict(stored) if stored else None))
            stack.enter_context(patch.object(executor,'persist_before_dispatch',side_effect=persist))
            balance=stack.enter_context(patch.object(executor,'_balance'))
            result=executor.execute_intent(1,1,'v','close-1',close,lease=Mock(),deadline=time.time()+60)
            self.assertEqual(result['state'],'RECONCILIATION_REQUIRED')
            self.assertEqual(stored['state'],'SUBMITTED')
            self.assertIsNone(stored['payload']['equity'])
            self.assertTrue(stored['payload']['native_request']['action']['orders'][0]['r'])
            self.assertEqual(adapter.submit.call_args.args[1:3],('sell',Decimal(1)))
            self.assertEqual(adapter.submit.call_args.args[6:8],(LEGACY_LIMITS['max_slippage'],True))
            self.assertEqual(Decimal(stored['payload']['native_request']['limit_price']),Decimal('99.8'))
            self.assertEqual(adapter.submit.call_args.kwargs['native_request'],stored['payload']['native_request'])
            balance.assert_not_called()
            executor.execute_intent(1,1,'v','close-1',close,lease=Mock(),deadline=time.time()+60)
            adapter.submit.assert_called_once()

    def test_recovery_protection_checks_current_account_before_each_write(self):
        from contextlib import ExitStack
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        from services.trading_engines import live_recovery as recovery
        binding={'exchange':'hyperliquid','identity_binding_id':'b','canonical_identity_digest':'wallet-proof'}
        intent={'symbol':'xyz:NVDA','operation':'buy','stop_loss':90,'take_profit':120}
        root={'id':'root','account_id':1,'strategy_version_id':'v','client_order_id':'open','state':'PROTECTED',
              'payload':{'instrument_id':HL['instrument_id'],'intent':intent,'position_action':'OPEN'}}
        receipt={'order_id':'open','assessment':{'terminal':True,'blockers':[]},'filled_quantity':'1'}
        observed={'status':'available','items':[{'symbol':'xyz:NVDA','id':'xyz:xyz:NVDA','quantity':'1'}]}
        gate=(binding,{},None,None,recovery.LiveLimits.model_validate(LEGACY_LIMITS),None)
        def build_adapter(binding,wallet,guard,**_):
            def protect(symbol,quantity,is_buy,protection,client_id):
                self.assertEqual(protection['protection_slippage'],LEGACY_LIMITS['max_slippage'])
                guard(closing=True)
                return {'status':'protected'}
            return SimpleNamespace(protect=protect)
        with ExitStack() as stack:
            for name,value in {'dispatch_enabled':True,'trading_write_engine':MagicMock(),'scope':(binding,{}),
                'family':(root,[root]),'gate':gate,'verify':None,'observe_equity_receipt':receipt,
                'frozen_context':{'rules':SimpleNamespace(exchange_request_timeout_seconds=3),'journals':[root]},
                'project_equity_family':{'status':'COMPLETE','quantity':'1'},'observe_positions':observed,
                'observe_open_orders':{'status':'available','items':[]},'load_equity_contract':equity_native_contract(HL,META),
                'equity_fee_valuation':{'status':'COMPLETE'},'disable_mandate':None,'_write':None}.items():
                stack.enter_context(patch.object(recovery,name,return_value=value))
            stack.enter_context(patch('services.canonical_market.source.require_market_instrument',return_value=HL))
            stack.enter_context(patch.object(recovery,'exchange_adapter',side_effect=build_adapter))
            limits=stack.enter_context(patch.object(recovery,'configured_limits'))
            for latest,expected in [(.002,'PROTECTED'),(.0005,'RECONCILIATION_REQUIRED')]:
                with self.subTest(latest=latest):
                    revised=recovery.LiveLimits.model_validate({**LEGACY_LIMITS,'max_slippage':latest})
                    recovery.gate.side_effect=[gate,gate,(*gate[:4],revised,None)]
                    result=recovery.recover_native_family(1,1,'root',lease=Mock(),market_type='US_EQUITY')
                    self.assertEqual(result['state'],expected)
                    self.assertEqual(limits.call_args.args[1],1)

    def test_shared_recovery_native_flat_cleans_only_owned_protection(self):
        from contextlib import ExitStack
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        from services.trading_engines import live_recovery as recovery
        contract=equity_native_contract(HL,META)
        intent={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'symbol':'xyz:NVDA',
                'operation':'buy','stop_loss':90,'take_profit':120}
        base={'market_type':'US_EQUITY','instrument_id':HL['instrument_id'],'exchange':'hyperliquid',
              'identity_binding_id':'binding','capital_identity_digest':'wallet-proof','intent':intent,
              'position_action':'OPEN','submitted_at':1,'protection_result':{'sl_order_id':'7','tp_order_id':'8'}}
        root={'id':'root','account_id':1,'strategy_version_id':'v','client_order_id':'open','state':'PROTECTED','payload':base}
        child={**root,'id':'close','client_order_id':'close','state':'SUBMITTED',
               'payload':{**base,'parent_id':'root','position_action':'CLOSE','submitted_at':2}}
        binding={'exchange':'hyperliquid','identity_binding_id':'binding','canonical_identity_digest':'wallet-proof'}
        def receipt(row):
            return {'instrument_id':HL['instrument_id'],'assessment':{'terminal':True,'blockers':[]},
                'order_id':row['id'],'filled_quantity':'1','fill_cost_status':'COMPLETE',
                'fill_receipts':[{'fill_id':row['id'],'quantity':'1','price':'100','fee':'0.1','fee_currency':'USD',
                                  'at':row['payload']['submitted_at']}]}
        residual={'symbol':'xyz:NVDA','order_id':'7','reduce_only':True,'trigger_price':90}
        adapter=Mock();engine=MagicMock();lease=Mock();lease.owned.return_value=True
        with ExitStack() as stack:
            for name,value in {'dispatch_enabled':True,'trading_write_engine':engine,'scope':(binding,{}),
                'family':(root,[root,child]),'gate':None,'verify':None,
                'frozen_context':{'rules':SimpleNamespace(exchange_request_timeout_seconds=3),
                                  'settings':{'limits':{'max_slippage':.002}},'journals':[root,child]},
                'observe_positions':{'status':'available','items':[]},'load_equity_contract':contract,
                'exchange_adapter':adapter,'native_equity_settlement':{'status':'UNAVAILABLE'},
                'equity_fee_valuation':{'status':'COMPLETE'},'disable_mandate':None}.items():
                stack.enter_context(patch.object(recovery,name,return_value=value))
            stack.enter_context(patch('services.canonical_market.source.require_market_instrument',return_value=HL))
            stack.enter_context(patch.object(recovery,'observe_equity_receipt',side_effect=lambda b,w,r,i:receipt(r)))
            orders=stack.enter_context(patch.object(recovery,'observe_open_orders',side_effect=[
                {'status':'available','items':[residual]},{'status':'available','items':[]}]))
            writes=stack.enter_context(patch.object(recovery,'_write'))
            result=recovery.recover_native_family(1,1,'root',lease=lease,market_type='US_EQUITY')
            self.assertEqual(result['state'],'RECONCILIATION_REQUIRED') # settlement still incomplete
            adapter.cancel_owned_protection.assert_called_once_with('xyz:NVDA',residual)
            self.assertEqual(orders.call_args.kwargs,{'native':True,'dexes':('xyz',)})
            root_write=next(call for call in writes.call_args_list if call.args[2]['id']=='root')
            self.assertEqual(root_write.args[4]['reconciliation']['filled_quantity'],'0')
            self.assertEqual(root_write.args[4]['native_fill_ledger']['native_settlement']['status'],'UNAVAILABLE')

    def test_native_standard_dex_budget_uses_actual_collateral_fx(self):
        from services import trading_venue_positions as venue
        from services.trading_engines import live_risk_observation as risk
        address='0x'+'1'*40
        credentials={'private_key':'offline-fixture','master_wallet_address':address}
        get=Mock(side_effect=['disabled',{'marginSummary':{'accountValue':'1000','totalMarginUsed':'200'},
                'withdrawable':'800'},{'role':'user'}])
        with patch.object(venue,'existing_cipher'),patch.object(venue.EthereumAccount,'from_key',
                return_value=Mock(address=address)),patch.object(venue,'_hyperliquid_info',get):
            observed=venue.observe_connection('hyperliquid',credentials,dex='xyz')
            self.assertEqual(observed['balance_scope'],'HYPERLIQUID_STANDARD_DEX:xyz')
            self.assertTrue(observed['budget_complete'])
            self.assertEqual(observed['equity'],'1000')
            get.assert_any_call('clearinghouseState',address,'xyz')
            get.side_effect=['unifiedAccount',{'role':'user'}]
            shared=venue.observe_connection('hyperliquid',credentials,dex='xyz')
            self.assertFalse(shared['budget_complete'])
            self.assertIsNone(shared['available_balance'])
        contract={'dex':'xyz','collateral_token':0,'contract_multiplier':1}
        wallet={'private_key_encrypted':'offline-fixture','master_wallet_address':address}
        with patch.object(risk,'observe_connection',return_value=observed),patch(
                'services.canonical_market.equity_market.conversion_at',return_value=(1,None,.98,120)),patch.object(
                risk.time,'time',return_value=120):
            result=risk._balance('hyperliquid',wallet,instrument=HL,contract=contract)
            self.assertEqual(result['equity'],'980.00')
            self.assertEqual(result['used_margin'],'196.00')
            self.assertEqual(result['available_balance'],'784.00')
            self.assertEqual(result['price_to_usd'],'0.98')
