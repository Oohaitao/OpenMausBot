"""Isolated shadow lifecycle tests: no DB, network, or exchange writer."""
import unittest
from unittest.mock import patch, MagicMock
from decimal import Decimal
from services.trading_plans import equity_shadow as s

ITEM={'market_type':'US_EQUITY','instrument_type':'TOKENIZED_EQUITY','instrument_id':'US_EQUITY/binance/TOKENIZED_EQUITY/TEST',
      'venue':'binance','quote_currency':'USD','venue_metadata':{'filters':[{'filterType':'LOT_SIZE','stepSize':'0.01','minQty':'0.01','maxQty':'100'}]}}
ACCOUNT={'id':1,'initial_capital':1000,'max_leverage':1,'is_active':'true'}
BOOK={'bid_depth_avg':10,'ask_depth_avg':10}
def plan():
    return {'id':'test-plan','account_id':1,'origin_strategy_version_id':'v','execution_mode':'SHADOW','state':'ENTRY_PENDING','revision':3,
            'payload':{'market_type':'US_EQUITY','instrument_id':ITEM['instrument_id'],'instrument_type':'TOKENIZED_EQUITY',
                'underlying_id':'TEST','reserved_quantity':'2','reservation_price_usd':'100.1','margin_budget':'200.2',
                'fee_reserve_usd':'0.2002','next_bar_at':60,'expires_at':600,'review_id':'r','evaluation_id':'e',
                'stop_loss':90,'take_profit':120,'fee_rate':'0.001','slippage':'0','leverage':1,
                'holding_policy':{'max_holding_seconds':600,'max_position_portion':.3}}}
def update(conn,p,changes):
    return {**p,'payload':{**p['payload'],**changes}}
def transition(conn,owner,account,p,state,event,changes,*,expected_revision):
    assert expected_revision==p['revision']
    return {**update(conn,p,changes),'state':state,'revision':expected_revision+1}

class EquityShadowTest(unittest.TestCase):
    def setUp(self):
        self.repo=MagicMock()
        self.repo.latest.return_value={'ts':60,'status':'available','reference_instrument_id':'REF'}
        self.repo.bars.return_value=[{'timestamp':60,'open':100,'high':105,'low':95,'close':102}]
        patches={
            'require_market_instrument':ITEM,'market_session':{'session_status':'REGULAR','ends_at':1000},
            'market_cost':(Decimal(1),Decimal('.1'),BOOK),'plans_for_account':[],
            'equity_marks':{},'configured_limits':MagicMock(take_profit_min=.01),'risk_check':{'checks_passed':True,'budget_equity_usd':'1000'},
            'approved':({'evaluation_id':'e','definition':{'management_rules':{'initial_position_portion':.3}}},'r',{}),
        }
        for name,value in patches.items():
            p=patch.object(s,name,return_value=value);p.start();self.addCleanup(p.stop)
        for name,fn in [('transition',transition),('_update_payload',update)]:
            p=patch.object(s,name,side_effect=fn);p.start();self.addCleanup(p.stop)

    def test_changed_entry_price_uses_the_fill_and_current_risk(self):
        self.repo.bars.return_value=[{'timestamp':60,'open':105,'high':106,'low':104,'close':105}]
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        self.assertEqual(opened['state'],'POSITION_OPEN')
        self.assertEqual(Decimal(opened['payload']['fill_ledger']['avg_cost']),Decimal('105.1'))
        self.assertEqual(s.risk_check.call_args.args[5],Decimal('105.1'))

    def test_entry_and_exit_with_shared_ledger(self):
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        self.assertEqual(opened['state'],'POSITION_OPEN')
        self.assertEqual(opened['payload']['next_bar_at'],120)
        self.assertEqual(Decimal(opened['payload']['fill_ledger']['avg_cost']),Decimal('100.1'))
        self.repo.bars.return_value=[{'timestamp':120,'open':100,'high':125,'low':85,'close':102}]
        closed=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,180)
        self.assertEqual(closed['state'],'CLOSED')
        self.assertEqual(closed['payload']['exit_reason'],'AMBIGUOUS_STOP_FIRST')
        self.assertEqual(closed['payload']['fill_ledger']['quantity'],'0')
        self.assertFalse(closed['payload']['performance_eligible'])
        self.assertEqual(closed['payload']['funding_status'],'NOT_APPLICABLE')

    def test_no_take_profit_keeps_stop_and_ignores_favorable_extremes(self):
        from services.trading_plans.shadow_fills import protection_exit
        for sign in (1,-1):
            stop=100-sign*10
            held={'state':'POSITION_OPEN','payload':{'position':{
                'quantity':sign,'stop_loss':stop,'take_profit':None}}}
            bar=dict(timestamp=60,open=100,low=95 if sign>0 else 10,high=190 if sign>0 else 105)
            self.assertIsNone(protection_exit(held,bar))
            self.assertEqual(protection_exit(held,dict(bar,low=80,high=120)),(stop,60,'STOP'))

    def test_missing_bar_does_not_advance(self):
        self.repo.bars.return_value=[]
        waiting=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        self.assertEqual(waiting['payload']['next_bar_at'],60)
        self.assertEqual(waiting['payload']['reconciliation_blocker'],'EQUITY_CLOSED_BAR_UNAVAILABLE')

    def test_expired_releases_reservation(self):
        cancelled=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,600)
        self.assertEqual(cancelled['state'],'CANCELLED')
        self.assertEqual(cancelled['payload']['margin_budget'],0)
        self.assertEqual(cancelled['payload']['fee_reserve_usd'],0)

    def test_changed_approval_blocks(self):
        s.approved.return_value=({'evaluation_id':'new'},'r',{})
        blocked=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        self.assertEqual(blocked['state'],'BLOCKED')
        self.assertEqual(blocked['payload']['reason'],'EQUITY_APPROVAL_CHANGED')

    def test_precision(self):
        s.quantity_valid(ITEM,Decimal('1.01'))
        with self.assertRaises(ValueError): s.quantity_valid(ITEM,Decimal('1.001'))

    def test_official_funding_receipt_idempotent_but_coverage_unknown(self):
        from services.trading_plans.shadow_fills import equity_accounting_fill
        perp={**ITEM,'instrument_type':'PERPETUAL','contract_multiplier':1}
        ledger=equity_accounting_fill(None,instrument=perp,action='OPEN',quantity=2,reference_price=100,
              half_spread=0,slippage=0,fee_rate=0,quote_to_usd=1,direction=1,leverage=1,at=60,fill_id='open',strategy_version_id='v')
        self.repo.client.query.return_value.named_results.return_value=[
            {'settlement_at':120,'settlement_at_ms':120000,'settlement_mark_price':100,'funding_rate':.001,'rate_type':'Regular'}]
        with patch.object(s,'conversion_at',return_value=(1,None,1,120)):
            funded,status,missing=s.settle_observed_funding(perp,ledger,self.repo,120,180)
            again,_,_=s.settle_observed_funding(perp,funded,self.repo,120,180)
        self.assertEqual(Decimal(funded['funding_paid']),Decimal('.2'))
        self.assertEqual(funded,again)
        self.assertEqual(status,'UNAVAILABLE')
        self.assertEqual(missing,[])


    def test_closed_funding_coverage_requires_exact_receipt_set(self):
        perp={**ITEM,'instrument_type':'PERPETUAL'}
        ledger={'quantity':'0','opened_at':60,'funding_receipts':[
            {'receipt_id':ITEM['instrument_id']+':120:Regular'},
            {'receipt_id':ITEM['instrument_id']+':120:Special'}]}
        self.repo.client.query.return_value.named_results.return_value=[
            {'start_ms':60000,'end_ms':240000,'event_keys':['60000:Regular','120000:Regular','120000:Special','181000:Regular'],
             'response_hash':'observed-response'}]
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,240,[]),'COMPLETE')
        incomplete={**ledger,'funding_receipts':ledger['funding_receipts'][:1]}
        self.assertEqual(s.closed_funding_status(perp,incomplete,self.repo,180,240,[]),'UNAVAILABLE')
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,240,[120]),'UNAVAILABLE')
        self.assertEqual(s.closed_funding_status(perp,{**ledger,'quantity':'2'},self.repo,180,240,[]),'UNAVAILABLE')
        self.assertEqual(s.closed_funding_status({**perp,'venue':'hyperliquid'},ledger,self.repo,180,240,[]),'UNAVAILABLE')

    def test_closed_funding_zero_requires_official_window(self):
        perp={**ITEM,'instrument_type':'PERPETUAL'}
        ledger={'quantity':'0','opened_at':60,'funding_receipts':[]}
        self.repo.client.query.return_value.named_results.return_value=[]
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,240,[]),'UNAVAILABLE')
        self.repo.client.query.return_value.named_results.return_value=[
            {'start_ms':60000,'end_ms':240000,'event_keys':[],'response_hash':'empty-official-response'}]
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,240,[]),'COMPLETE')
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,179,[]),'UNAVAILABLE')

    def test_funding_windows_adjacent_overlap_and_gap(self):
        def window(start,end,events=()):
            return {'start_ms':start*1000,'end_ms':end*1000,'event_keys':list(events),'response_hash':'proof'}
        first=window(60,120,['90000:Regular'])
        second=window(120,181,['120000:Special','180000:Regular'])
        self.assertEqual(s.funding_window_keys([first,second],60,180),
                         {(90000,'Regular'),(120000,'Special'),(180000,'Regular')})
        self.assertIsNone(s.funding_window_keys([first,window(121,181)],60,180))
        self.assertIsNone(s.funding_window_keys([first,window(120,180)],60,180))
        consistent=window(80,181,['90000:Regular','120000:Special'])
        self.assertEqual(s.funding_window_keys([first,consistent],60,180),
                         {(90000,'Regular'),(120000,'Special')})
        self.assertIsNone(s.funding_window_keys([first,window(80,181)],60,180))
        self.assertIsNone(s.funding_window_keys([first,window(120,181,['119000:Regular'])],60,180))

    def test_partial_reduction_then_protection_closes_remaining(self):
        from services.trading_plans.shadow_portfolio import equity_review_evidence
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        opened['payload']['holding_policy'].update(max_additions=0,min_action_interval_seconds=0,
                                                   leverage_cap=1,allow_reduce=True)
        managing=s.queue_reduction(None,1,1,opened,ITEM,.5,120)
        self.assertEqual(managing['state'],'POSITION_MANAGING')
        self.assertEqual(Decimal(managing['payload']['pending_position_action']['quantity']),1)
        self.repo.bars.return_value=[{'timestamp':180,'open':100,'high':105,'low':95,'close':102}]
        managing['payload']['next_bar_at']=180
        reduced=s.reconcile_plan(None,1,ACCOUNT,managing,self.repo,240)
        self.assertEqual(Decimal(reduced['payload']['fill_ledger']['quantity']),1)
        self.assertIsNone(reduced['payload']['pending_position_action'])
        self.repo.bars.return_value=[{'timestamp':240,'open':100,'high':125,'low':85,'close':102}]
        closed=s.reconcile_plan(None,1,ACCOUNT,reduced,self.repo,300)
        self.assertEqual(closed['state'],'CLOSED')
        self.assertEqual(Decimal(closed['payload']['fill_ledger']['quantity']),0)
        report=equity_review_evidence(closed)
        self.assertEqual(report['status'],'available')
        self.assertFalse(report['memory_write_authorized'])
        self.assertEqual(report['net_pnl_usd'],closed['payload']['fill_ledger']['realized_net_pnl'])
        self.assertEqual(report['attribution']['status'],'RECONCILED')
        self.assertEqual([f['action'] for f in report['fills']],['OPEN','REDUCE','CLOSE'])
        closed['payload']['funding_status']='UNAVAILABLE'
        self.assertIsNone(equity_review_evidence(closed)['net_pnl_usd'])

    def test_protection_tightens_and_uses_blended_usd_cost(self):
        pos={'stop_loss':90,'take_profit':120,'leverage':1}
        ledger={'quantity':'2','avg_cost':'100'}
        self.assertEqual(s.protection_values(pos,ledger,'MOVE_STOP',95,100,1),
                         {'stop_loss':95.,'take_profit':120.})
        with self.assertRaisesRegex(ValueError,'STOP_MUST_REDUCE_RISK'):
            s.protection_values(pos,ledger,'MOVE_STOP',85,100,1)
        self.assertEqual(s.protection_values(pos,ledger,'ADJUST_TAKE_PROFIT',110,100,1,.01)['take_profit'],110)
        short={'quantity':'-2','avg_cost':'100'}
        self.assertEqual(s.protection_values({'stop_loss':110,'take_profit':80},short,
                         'MOVE_STOP',105,100,1)['stop_loss'],105)
        with self.assertRaises(ValueError):
            s.protection_values(pos,ledger,'ADJUST_TAKE_PROFIT',100.0001,99,1,.01)
        with self.assertRaises(ValueError):
            s.protection_values(pos,ledger,'ADJUST_TAKE_PROFIT',100,99,1)

    def test_protection_activation_preserves_old_gap_and_new_stop(self):
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        opened['payload']['pending_protection']={'stop_loss':99,'take_profit':120,
            'action':'MOVE_STOP','effective_from':120}
        self.repo.bars.return_value=[{'timestamp':120,'open':85,'high':105,'low':80,'close':100}]
        closed=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,180)
        self.assertEqual(closed['state'],'CLOSED')
        self.assertEqual(closed['payload']['exit_reason'],'STOP')
        self.assertEqual(Decimal(closed['payload']['fill_ledger']['fills'][-1]['reference_price']),85)
        self.repo.bars.return_value=[{'timestamp':120,'open':100,'high':105,'low':98,'close':102}]
        closed=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,180)
        self.assertEqual(closed['state'],'CLOSED')
        self.assertEqual(Decimal(closed['payload']['fill_ledger']['fills'][-1]['reference_price']),99)
        self.assertIsNone(closed['payload']['pending_protection'])

    def test_open_funding_cutoff_is_not_complete_current_equity(self):
        from services.trading_plans.shadow_portfolio import equity_shadow_assets
        perp={**ITEM,'instrument_type':'PERPETUAL','contract_multiplier':1}
        ledger={'quantity':'2','opened_at':60,'funding_receipts':[]}
        self.repo.client.query.return_value.named_results.return_value=[
            {'start_ms':60000,'end_ms':180000,'event_keys':[],'response_hash':'proof'}]
        result=s.open_funding_evidence(perp,ledger,self.repo,180,190,[])
        self.assertEqual(result['funding_status'],'COVERED_THROUGH')
        self.assertEqual(result['funding_verified_through'],179)
        self.assertEqual(s.closed_funding_status(perp,ledger,self.repo,180,190,[]),'UNAVAILABLE')
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        opened['payload'].update(instrument_type='PERPETUAL',**result)
        assets=equity_shadow_assets([opened],1000,{ITEM['instrument_id']:'102'})
        self.assertIsNone(assets['cash'])
        self.assertIsNone(assets['equity'])
        self.assertIsNotNone(assets['observed_ledger_equity_usd'])
        self.assertFalse(assets['observed_ledger_equity_complete'])

    def test_current_shadow_budget_uses_reconciled_minute_and_mark_loss(self):
        from services.trading_plans.shadow_portfolio import equity_shadow_assets
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        opened['payload'].update(instrument_type='PERPETUAL',funding_status='COVERED_THROUGH',
            funding_verified_through=119,funding_evidence_as_of=120)
        marks={ITEM['instrument_id']:'90'}
        assets=equity_shadow_assets([opened],1000,marks,as_of=130)
        self.assertEqual(assets['funding_accounting_as_of'],119)
        self.assertFalse(assets['observed_ledger_equity_complete'])
        self.assertEqual(Decimal(assets['cash']),Decimal(assets['equity'])-Decimal(assets['position_margin_usd']))
        self.assertIsNone(equity_shadow_assets([opened],1000,marks,as_of=180)['cash'])

    def test_addition_reservation_fill_and_expiry(self):
        from services.trading_plans.shadow_portfolio import equity_shadow_assets
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        p=opened['payload']
        p['holding_policy'].update(max_additions=1,min_action_interval_seconds=0,
                                   leverage_cap=1,allow_reduce=True)
        p['pending_position_action']={'action':'ADD','quantity':'0.5','at':120,'expires_at':720,
            'id':'test-add','decision':{'review_id':'r','evaluation_id':'e','definition_hash':'d',
                                         'signal':{'ready':True}},
            'reservation':{'quantity':'0.5','reference_price':'102.1','stop_loss':'90',
                           'margin':'51.05','fee_reserve_usd':'0.05105'},
            'protection':{'stop_loss':94,'take_profit':114}}
        opened['state']='POSITION_MANAGING'
        p['next_bar_at']=180
        marks={ITEM['instrument_id']:'102'}
        s.equity_marks.return_value=marks
        before=equity_shadow_assets([opened],1000,marks)
        self.assertEqual(Decimal(before['pending_reserved_usd']),Decimal('51.10105'))
        self.repo.bars.return_value=[{'timestamp':180,'open':100,'high':105,'low':95,'close':102}]
        self.repo.latest.return_value={'ts':240,'status':'available','reference_instrument_id':'REF'}
        s.approved.return_value=({'evaluation_id':'e','definition_hash':'d','definition':{
            'holding_policy':p['holding_policy'],'management_rules':{
                'add_on_new_signal':True,'addition_portion':.1}}},'r',{})
        with patch.object(s,'auto_enabled',return_value=True):
            added=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,240)
        self.assertEqual(Decimal(added['payload']['fill_ledger']['quantity']),Decimal('2.5'))
        self.assertEqual(added['payload']['fill_ledger']['additions'],1)
        self.assertIsNone(added['payload']['pending_position_action'])
        self.assertEqual(Decimal(equity_shadow_assets([added],1000,marks)['pending_reserved_usd']),0)
        self.assertEqual(added['payload']['position']['stop_loss'],94)
        self.assertEqual(added['payload']['position']['take_profit'],114)
        self.assertEqual(added['payload']['protection_effective_at'],240)
        self.repo.bars.return_value=[{'timestamp':180,'open':85,'high':105,'low':80,'close':102}]
        with patch.object(s,'auto_enabled',return_value=True):
            closed=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,240)
        self.assertEqual(closed['state'],'CLOSED')
        self.assertEqual([f['action'] for f in closed['payload']['fill_ledger']['fills']],['OPEN','CLOSE'])
        with patch.object(s,'auto_enabled',return_value=False):
            cancelled=s.reconcile_plan(None,1,ACCOUNT,opened,self.repo,180)
        self.assertIsNone(cancelled['payload']['pending_position_action'])
        self.assertEqual(Decimal(cancelled['payload']['fill_ledger']['quantity']),2)

    def test_optional_basis_and_native_execution_minute(self):
        baseline={'instrument_id':'US_EQUITY/hyperliquid/PERPETUAL/xyz%3ATEST'}
        required={'factor_requirements':[{'name':'BASIS_PCT','required':True}]}
        self.repo.latest.return_value=None
        self.assertEqual(s.strategy_basis_status({'factor_requirements':[{'name':'BASIS_PCT','required':False}]},baseline,self.repo,120),'not_required')
        with self.assertRaisesRegex(ValueError,'EQUITY_BASIS_UNAVAILABLE'):
            s.strategy_basis_status(required,baseline,self.repo,120)
        native=MagicMock()
        native.equity_candles.return_value=[{'timestamp':60,'open':130,'high':135,'low':125,'close':132}]
        with patch.object(s,'provider',return_value=native):
            bar=s.execution_minute(ITEM,baseline,self.repo,60,120)
        self.assertEqual(bar['open'],130)
        native.equity_candles.assert_called_once_with(ITEM,60,120)
        self.repo.bars.assert_not_called()
        self.repo.records.assert_not_called()

    def test_settled_snapshot_is_aligned_and_not_current_budget(self):
        from services.trading_plans.shadow_portfolio import verified_funding_snapshot,equity_shadow_assets
        opened=s.reconcile_plan(None,1,ACCOUNT,plan(),self.repo,120)
        opened['payload'].update(instrument_type='PERPETUAL',funding_status='COVERED_THROUGH',
                                 funding_verified_through=179,funding_evidence_as_of=190)
        from services.canonical_market import equity_market as market
        from services.canonical_market import source
        repo=MagicMock()
        repo.latest.return_value={'mark_price':102,'observed_at':178,'received_at':179}
        item={**ITEM,'instrument_type':'PERPETUAL'}
        with patch.object(market,'EquityRepository',return_value=repo),patch.object(
                market,'conversion_at',return_value=(1,None,1,178)),patch.object(
                source,'require_market_instrument',return_value=item):
            snapshot=verified_funding_snapshot(None,[opened],1000,190)
            self.assertEqual(snapshot['status'],'available')
            self.assertEqual(snapshot['as_of'],179)
            self.assertFalse(snapshot['orders_authorized'])
            self.assertIsNotNone(snapshot['equity_usd'])
            self.assertIsNone(equity_shadow_assets([opened],1000,{ITEM['instrument_id']:'102'})['cash'])
            opened['payload']['funding_verified_through']=1
            self.assertEqual(verified_funding_snapshot(None,[opened],1000,190)['status'],'unavailable')
            opened['payload']['funding_verified_through']=179
            repo.latest.return_value={'mark_price':102,'observed_at':180}
            self.assertEqual(verified_funding_snapshot(None,[opened],1000,190)['reason'],
                             'NATIVE_MARK_AT_CUTOFF_UNAVAILABLE')

    def test_funding_correction_keeps_original_receipt_and_blocks_complete(self):
        from services.trading_plans.shadow_fills import equity_accounting_fill
        perp={**ITEM,'instrument_type':'PERPETUAL','contract_multiplier':1}
        ledger=equity_accounting_fill(None,instrument=perp,action='OPEN',quantity=2,reference_price=100,
            half_spread=0,slippage=0,fee_rate=0,quote_to_usd=1,direction=1,leverage=1,at=60,
            fill_id='open',strategy_version_id='v')
        row={'settlement_at':120,'settlement_at_ms':120000,'settlement_mark_price':100,
             'funding_rate':.001,'rate_type':'Regular'}
        self.repo.client.query.return_value.named_results.return_value=[row]
        with patch.object(s,'conversion_at',return_value=(1,None,1,120)):
            funded,_,_=s.settle_observed_funding(perp,ledger,self.repo,120,180)
            self.repo.client.query.return_value.named_results.return_value=[{**row,'funding_rate':.002}]
            again,_,missing=s.settle_observed_funding(perp,funded,self.repo,120,240)
        self.assertEqual(again,funded)
        self.assertEqual(missing,[120])
        self.assertEqual(s.funding_coverage_status(perp,again,self.repo,120,240,missing),'UNAVAILABLE')

    def test_marks_reuse_one_native_fx_and_reject_unverified_units(self):
        from services.trading_plans.shadow_portfolio import equity_marks
        from services.canonical_market import equity_market,source,realtime_cache
        opened={'payload':{'position':{'quantity':2},'instrument_id':ITEM['instrument_id']}}
        perp={**ITEM,'instrument_type':'PERPETUAL','contract_multiplier':1}
        quote={'mark_price':100,'price':999,'metrics_observed_at':119,'received_at':120}
        with patch.object(source,'require_market_instrument',return_value=perp) as catalog,patch.object(
                realtime_cache,'read_cache',return_value=quote),patch.object(
                equity_market,'conversion_at',return_value=(1,None,.99,120)) as convert:
            proof={}
            self.assertEqual(equity_marks(None,[opened,opened],120,fx_evidence=proof),
                             {ITEM['instrument_id']:'99.00'})
            convert.assert_called_once()
            self.assertEqual(proof[ITEM['instrument_id']]['quote_to_usd'],'0.99')
            catalog.return_value={**perp,'contract_multiplier':None}
            self.assertEqual(equity_marks(None,[opened],120),{})
            catalog.return_value=perp
            convert.return_value=(1,None,-1,120)
            self.assertEqual(equity_marks(None,[opened],120),{})

if __name__=='__main__':
    unittest.main()
