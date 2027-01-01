"""Deterministic signal, sizing, and native capital evidence, no external I/O."""
from types import SimpleNamespace as NS
from decimal import Decimal
from uuid import uuid4
from unittest import TestCase
from unittest.mock import patch, MagicMock
from services.trading_plans.equity_cycle import signal_facts, entry_intent, observed_signal_loss
from services.trading_market_capital import equity_position_marks, observed_equity_exposure
from services.canonical_market.equity_market import store_binance_funding_window
from services.strategy_schema import FactorRule

def strategy():
    return NS(signal_timeframe='1m',execution_timeframe='1m',direction='long',
        regime_allow=['UNCERTAIN'],factor_requirements=[FactorRule(name='TEST',period='1m',role='direction',op='gt',value=1)],
        holding_policy=NS(leverage_cap=1,max_position_portion=.1),
        management_rules=NS(initial_position_portion=.1),risk=NS(stop_loss_atr=2,take_profit_atr=3))

def bars():
    return [dict(timestamp=t,observed_at=t+60,received_at=t+61,open=100,high=102,low=98,close=100)
            for t in range(60,960,60)]
ITEM={'instrument_id':'US_EQUITY/binance/PERPETUAL/NVDAUSDT','venue':'binance','venue_symbol':'NVDAUSDT',
      'market_type':'US_EQUITY','instrument_type':'PERPETUAL','contract_multiplier':1,
      'venue_metadata':{'filters':[{'filterType':'LOT_SIZE','stepSize':'0.01','minQty':'0.01','maxQty':'100'}]}}

class EquityCycleTest(TestCase):
    def test_signal_requires_known_last_closed_bar(self):
        signal=signal_facts(strategy(),[{'name':'TEST','items':[{'timestamp':900,'available_at':961,'value':2}]}],bars(),1020)
        self.assertTrue(signal['ready'])
        self.assertEqual(signal['atr'],4)
        future=signal_facts(strategy(),[{'name':'TEST','items':[{'timestamp':900,'available_at':1021,'value':2}]}],bars(),1020)
        self.assertFalse(future['ready'])
    def test_no_multiperiod_alias_or_missing_minute(self):
        s=strategy();s.signal_timeframe='5m'
        with self.assertRaisesRegex(ValueError,'TIMEFRAME'): signal_facts(s,[],bars(),1020)
        with self.assertRaisesRegex(ValueError,'ATR_COVERAGE'): signal_facts(strategy(),[],bars()[1:],1020)
    def test_sizing_reserves_fees_and_rounds_down(self):
        result=entry_intent(ITEM,strategy(),{'equity':'1000','cash':'1000','position_margin_usd':'0','reservations':[]},NS(min_leverage=1,max_leverage=1,stop_min=.001,take_profit_min=.005,margin_per_entry=.1,margin_total=.3),
                 {'price':100},Decimal(1),Decimal('.1'),{'fee_rate':.001,'slippage':0},{'atr':4},1,uuid4(),uuid4())
        self.assertEqual(result.quantity,.99)
        self.assertEqual(result.stop_loss,92)
        self.assertEqual(result.take_profit,112)
        capped=entry_intent(ITEM,strategy(),{'equity':'1000','cash':'500','position_margin_usd':'260',
            'reservations':[{'margin':'20'}]},NS(min_leverage=1,max_leverage=1,stop_min=.001,take_profit_min=.005,margin_per_entry=.1,margin_total=.3),
            {'price':100},Decimal(1),Decimal('.1'),{'fee_rate':.001,'slippage':0},{'atr':4},1,uuid4(),uuid4())
        self.assertEqual(capped.quantity,.19)
    def test_same_ticker_does_not_classify_unknown_native(self):
        report={'positions':[{'venue':'binance','venue_symbol':'NVDAUSDT','mark_price':'100','quantity':'2'},
                             {'venue':'hyperliquid','venue_symbol':'other:NVDA','mark_price':'100','quantity':'2'}],
                'orders':[]}
        with patch('services.trading_market_capital.conversion_at',return_value=(1,None,1,120)):
            value=equity_position_marks(report,{('binance','NVDAUSDT'):ITEM},120)
        self.assertEqual(Decimal(value['positions'][0]['gross_notional_usd']),200)
        self.assertIsNone(value['positions'][1]['market_type'])
        crypto={**ITEM,'instrument_id':'CRYPTO/binance/PERPETUAL/BTCUSDT','market_type':'CRYPTO','venue_symbol':'BTCUSDT'}
        report={'positions':[{'venue':'binance','venue_symbol':'BTCUSDT','mark_price':'100','quantity':'2',
                              'venue_reported_notional':'220','observed_at':120}],'orders':[]}
        with patch('services.trading_market_capital.conversion_at',return_value=(1,None,1,120)):
            value=equity_position_marks(report,{('binance','BTCUSDT'):crypto},120)
        self.assertEqual(value['positions'][0]['gross_notional_usd'],'220')
        self.assertEqual(value['positions'][0]['market_type'],'CRYPTO')
        summary=observed_equity_exposure([{'status':'partial',**value}],120)
        self.assertEqual(summary['by_market'][0]['observed_gross_usd'],'220')
        self.assertIsNone(summary['by_market'][1]['observed_gross_usd'])
    def test_funding_window_retains_special_and_regular(self):
        repo=MagicMock()
        rows=[{'symbol':'NVDAUSDT','fundingTime':120000,'rateType':t,'markPrice':'100','fundingRate':'0.001'}
              for t in ('Regular','Special')]
        self.assertEqual(store_binance_funding_window(repo,ITEM,rows,60,180,200),2)
        calls=repo.records.call_args_list
        self.assertEqual(len(calls),2)
        self.assertEqual(calls[1].args[1][0]['event_keys'],['120000:Regular','120000:Special'])
        repo.reset_mock()
        store_binance_funding_window(repo,ITEM,rows,60,180,200,limit=2)
        self.assertEqual(repo.records.call_count,1)

    def test_observed_exposure_preserves_hedge_legs_and_unknown_scopes(self):
        def pos(value,market='US_EQUITY',at=100):
            return {'market_type':market,'gross_notional_usd':value,
                    'observed_at':at,'valuation_at':at,'fx_observed_at':at}
        identities=[{'status':'partial','positions':[pos('100'),pos('80'),pos(None),
                     pos('50',at=1),pos(None,market=None)],
                     'orders':[{'reduce_only':True},{'reduce_only':False}]},
                    {'status':'unavailable'}]
        # The hedge legs are gross, not net. Stale marks, missing valuation,
        # unclassified products and unavailable identities do not become zero.
        summary=observed_equity_exposure(identities,200)
        self.assertEqual(summary['observed_gross_usd'],'180')
        self.assertEqual(summary['valued_equity_positions'],2)
        self.assertEqual(summary['unvalued_equity_positions'],2)
        self.assertEqual(summary['unclassified_positions'],1)
        self.assertEqual(summary['unavailable_identity_scopes'],1)
        self.assertEqual(summary['observed_non_reduce_only_orders'],1)
        self.assertFalse(summary['coverage_complete'])
        self.assertIsNone(observed_equity_exposure(identities,221)['observed_gross_usd'])
        self.assertIsNone(observed_equity_exposure([],200)['observed_gross_usd'])

    def test_missing_factor_is_not_a_reduction_signal(self):
        missing=signal_facts(strategy(),[],bars(),1020)
        self.assertFalse(observed_signal_loss(missing))
        failed=signal_facts(strategy(),[{'name':'TEST','items':[{'timestamp':900,'available_at':961,'value':0}]}],bars(),1020)
        self.assertTrue(observed_signal_loss(failed))

    def test_external_limit_order_notional_is_not_global_exposure(self):
        report={'positions':[],'orders':[
            {'venue':'binance','venue_symbol':'NVDAUSDT','quantity':'2','price':'100',
             'reduce_only':False,'price_kind':'LIMIT','observed_at':120},
            {'venue':'binance','venue_symbol':'NVDAUSDT','quantity':'1','price':'100',
             'reduce_only':False,'price_kind':'CONDITIONAL','observed_at':120},
            {'venue':'binance','venue_symbol':'NVDAUSDT','quantity':'1','price':'100',
             'reduce_only':True,'price_kind':'LIMIT','observed_at':120}]}
        with patch('services.trading_market_capital.conversion_at',return_value=(1,None,1,120)):
            result=equity_position_marks(report,{('binance','NVDAUSDT'):ITEM},120)
        summary=observed_equity_exposure([{'status':'partial',**result}],120)
        self.assertEqual(Decimal(summary['observed_limit_order_notional_usd']),200)
        self.assertEqual(summary['identified_equity_orders'],2)
        self.assertEqual(summary['unvalued_equity_orders'],1)
        self.assertFalse(summary['coverage_complete'])
        self.assertIsNone(observed_equity_exposure([{'status':'partial',**result}],241)['observed_limit_order_notional_usd'])

    def test_baseline_is_shared_and_persisted_source_does_not_switch(self):
        from services.canonical_market.source import equity_baseline_candidates,equity_baseline,initialize_equity_baselines
        native={**ITEM,'underlying_id':'US_EQUITY/US/NVDA','quote_currency':'USDT'}
        hl={**native,'instrument_id':'US_EQUITY/hyperliquid/PERPETUAL/xyz%3ANVDA',
            'venue':'hyperliquid','venue_symbol':'xyz:NVDA','quote_currency':'USD'}
        external={**native,'instrument_id':'external','instrument_type':'EQUITY_REFERENCE','venue':'alpaca-iex'}
        items=[hl,external,native]
        self.assertEqual(equity_baseline_candidates(items),{native['underlying_id']:native})
        conn=MagicMock()
        initialize_equity_baselines(conn,items)
        self.assertEqual(conn.execute.call_count,1)
        self.assertIn('ON CONFLICT (key) DO NOTHING',str(conn.execute.call_args.args[0]))
        bindings={native['underlying_id']:{'instrument_id':native['instrument_id'],'version':1,'selected_at':1}}
        a=equity_baseline(native,bindings=bindings,catalog=items)
        b=equity_baseline(hl,bindings=bindings,catalog=items)
        self.assertEqual(a,b)
        self.assertIsNone(equity_baseline(hl,bindings=bindings,catalog=[hl]))
        self.assertIsNone(equity_baseline(external,bindings=bindings,catalog=items))

    def test_market_read_shares_chart_but_never_borrows_execution_price(self):
        from services.canonical_market import equity_market as market
        item={**ITEM,'underlying_id':'US_EQUITY/US/NVDA','quote_currency':'USDT'}
        hl={**item,'instrument_id':'US_EQUITY/hyperliquid/PERPETUAL/xyz%3ANVDA',
            'venue':'hyperliquid','venue_symbol':'xyz:NVDA','quote_currency':'USD'}
        baseline={'instrument_id':item['instrument_id'],'venue':'binance','version':1}
        repo=MagicMock()
        repo.bars.return_value=[{'close':100,'observed_at':120,'received_at':120}]
        repo.flows.return_value=[{'timestamp':60,'cvd_delta':10}]
        repo.latest.return_value=None
        with patch.object(market.time,'time',return_value=120),patch.object(market,'require_market_instrument',return_value=hl),patch.object(
                market,'equity_baseline',return_value=baseline),patch.object(market,'EquityRepository',return_value=repo),patch.object(
                market,'market_session',return_value={'session_status':'REGULAR'}),patch.object(market,'read_cache',return_value={}):
            result=market.equity_market_read(hl['instrument_id'],minutes=1)
        self.assertEqual(result['baseline_price'],100)
        self.assertEqual(result['klines'],repo.bars.return_value)
        self.assertEqual(result['flows'],repo.flows.return_value)
        self.assertIsNone(result['price'])
        self.assertTrue(result['stale'])
        self.assertFalse(result['baseline_stale'])
        self.assertEqual(repo.bars.call_args.args[0],item['instrument_id'])
        self.assertEqual(repo.flows.call_args.args[0],item['instrument_id'])

    def test_atr_is_relative_to_baseline_not_raw_quote_units(self):
        result=entry_intent(ITEM,strategy(),{'equity':'1000','cash':'1000','position_margin_usd':'0','reservations':[]},NS(min_leverage=1,max_leverage=1,stop_min=.001,take_profit_min=.005,margin_per_entry=.1,margin_total=.3),
                 {'price':100},Decimal(1),Decimal('.1'),{'fee_rate':.001,'slippage':0},{'atr':8,'close':200},1,uuid4(),uuid4())
        self.assertEqual(result.stop_loss,92)
        self.assertEqual(result.take_profit,112)

    def test_native_funding_backfill_reuses_exact_window(self):
        from services.canonical_market.equity_market import collect_equity_funding
        repo,client=MagicMock(),MagicMock()
        client.equity_get.return_value=[{'symbol':'NVDAUSDT','fundingTime':120000,'rateType':'Regular',
                                        'markPrice':'100','fundingRate':'0.001'}]
        self.assertEqual(collect_equity_funding(ITEM,60,180,repo,client),1)
        client.equity_get.assert_called_once_with(ITEM,'fundingRate',{'startTime':60000,'endTime':179999,'limit':100})
        self.assertEqual(repo.records.call_args_list[-1].args[0],'market_funding_windows')

    def test_native_reference_does_not_require_external_stock_or_fx(self):
        from services.canonical_market.equity_market import native_basis_row
        item={**ITEM,'underlying_id':'NVDA','quote_currency':'USDT','contract_multiplier':None}
        sample={'mark_price':102,'oracle_price':100,'observed_at':119,'received_at':120}
        args=dict(at=120,known_at=120,session='REGULAR',reference_session='REGULAR')
        row=native_basis_row(item,item,sample,sample,**args)
        self.assertEqual(row['reference_kind'],'NATIVE_MARK_ORACLE')
        self.assertAlmostEqual(row['basis'],.02)
        self.assertIsNone(row['stock_price_usd'])
        other={**item,'instrument_id':'HL','quote_currency':'USD','contract_multiplier':1}
        ref={**sample,'mark_price':100}
        self.assertEqual(native_basis_row(item,other,sample,ref,**args)['status'],'missing_conversion')
        normalized=native_basis_row({**item,'contract_multiplier':1},other,sample,ref,
                                     **args,fx=(.99,120),reference_fx=(1,120))
        self.assertAlmostEqual(normalized['basis'],.0098)
        self.assertEqual(native_basis_row(item,item,sample,sample,**{**args,'session':None})['status'],'session_unavailable')
        self.assertEqual(native_basis_row(item,item,sample,sample,**{**args,'known_at':119})['status'],'not_known_at_cutoff')

    def test_historical_native_metrics_keep_sparse_oi_and_real_close_time(self):
        from services.canonical_market.public_exchange import BinancePublic
        start=1800000000
        def row(ts,px):
            return [ts*1000,'100','101','99',str(px),'0',ts*1000+59999,'0',60,'0','0','0']
        api=BinancePublic()
        with patch('services.canonical_market.public_exchange.time',return_value=start+600):
            with patch.object(api,'_get',side_effect=[[row(start,101),row(start+60,102)],
                                                     [row(start,100)],
                                                     [{'symbol':'NVDAUSDT','timestamp':start*1000,'sumOpenInterest':'200'}]]) as get:
                result=api.equity_historical_metrics(ITEM,start,start+120)
        self.assertEqual(result,[{'timestamp':start,'observed_at':start+60,'mark_price':101.,'oracle_price':100.,'open_interest':200.},
                                 {'timestamp':start+60,'observed_at':start+120,'mark_price':102.}])
        self.assertEqual(get.call_args_list[1].args[1]['pair'],'NVDAUSDT')
        self.assertEqual(get.call_args_list[2].args[1]['period'],'5m')

    def test_schedule_labels_only_explicit_full_minute_intervals(self):
        from services.canonical_market.equity_market import session_labels
        engine=MagicMock()
        conn=engine.connect.return_value.__enter__.return_value
        conn.execute.return_value.mappings.return_value=[
            {'starts_at':60,'ends_at':180,'session_status':'REGULAR','received_at':1},
            {'starts_at':120,'ends_at':180,'session_status':'HALTED','received_at':100}]
        with patch('services.canonical_market.equity_market.read_engine',return_value=engine):
            self.assertEqual(session_labels(ITEM,0,240,240),{60:'REGULAR',120:'HALTED'})

    def test_physical_capital_and_shared_collateral_not_double_counted(self):
        from services.trading_market_capital import (binance_account_summary,
            observed_physical_capital,hyperliquid_collateral_buckets)
        account=binance_account_summary({'accountEquity':'100','actualEquity':'120',
            'totalAvailableBalance':'','updateTime':120000},120)
        self.assertIsNone(account['venue_reported_available'])
        self.assertEqual(account['venue_reported_actual_equity'],'120')
        b={'status':'partial','venue':'binance','account_ids':[1,2],**account}
        hl={'status':'partial','venue':'hyperliquid'}
        total=observed_physical_capital([b,hl],120)
        self.assertEqual(total['observed_collateral_adjusted_equity_usd'],'100')
        self.assertIsNone(total['observed_available_usd'])
        valid={**b,'account_status':'NORMAL','venue_reported_available':'70','venue_reported_margin':'20'}
        totals=observed_physical_capital([valid,hl],120)
        self.assertEqual(totals['observed_available_usd'],'70')
        self.assertEqual(totals['observed_initial_margin_usd'],'20')
        self.assertIsNone(totals['available_usd'])
        self.assertEqual(total['unvalued_identity_scopes'],1)
        self.assertIsNone(total['available_usd'])
        self.assertIsNone(observed_physical_capital([b],241)['observed_collateral_adjusted_equity_usd'])
        dex=[{'dex':'','account_value':'100','collateral_token':0},
             {'dex':'xyz','account_value':'100','collateral_token':0}]
        spot=[{'token':0,'coin':'USDC','total':'100','hold':'5'}]
        for mode in ('unifiedAccount','portfolioMargin'):
            buckets=hyperliquid_collateral_buckets(mode,dex,spot)
            self.assertEqual(len(buckets['buckets']),1)
            self.assertTrue(buckets['shared'])
            self.assertIsNone(buckets['available_usd'])
            self.assertEqual(buckets['buckets'][0]['available'],'95' if mode=='unifiedAccount' else None)
        self.assertEqual(len(hyperliquid_collateral_buckets('disabled',dex,spot)['buckets']),3)
        self.assertEqual(hyperliquid_collateral_buckets('default',dex,spot)['buckets'],[])
        with self.assertRaises(ValueError):
            hyperliquid_collateral_buckets('unifiedAccount',dex,spot+spot)

    def test_unified_collateral_risk_counts_shared_usdc_once(self):
        from services.trading_market_capital import unified_collateral_risk,observed_physical_capital
        dex=[{'dex':'','collateral_token':0,'cross_maintenance_margin':'20','isolated_margin':'100'},
             {'dex':'xyz','collateral_token':0,'cross_maintenance_margin':'60','isolated_margin':'100'}]
        spot=[{'token':0,'coin':'USDC','total':'1000','hold':'200'}]
        ratio=unified_collateral_risk(dex,spot)
        self.assertEqual(Decimal(ratio['maximum_ratio']),Decimal('0.1'))
        self.assertEqual(len(ratio['by_token']),1)
        self.assertIsNone(unified_collateral_risk(dex,None))
        identity={'status':'partial','venue':'hyperliquid','account_ids':[1,2],'observed_at':120,
                  'collateral':{'mode':'UNIFIED','buckets':spot}}
        with patch('services.trading_market_capital.conversion_at',return_value=(None,None,.99,120)):
            report=observed_physical_capital([identity],120)
            self.assertEqual(len(report['observed_shared_token_balances']),1)
            self.assertEqual(Decimal(report['observed_shared_token_balances'][0]['total_usd']),990)
            self.assertIsNone(report['available_usd'])

    def test_standard_dex_collateral_uses_actual_fx_without_shared_duplication(self):
        from services.trading_market_capital import observed_physical_capital
        identity={'venue':'hyperliquid','status':'partial','account_ids':[1,2],
            'collateral':{'mode':'STANDARD'},'dex_balances':[{'dex':'xyz','collateral_token':0,
                'observed_at':120,'account_value':'1000','used_margin':'100','withdrawable':'900'}]}
        with patch('services.trading_market_capital.conversion_at',return_value=(None,None,.99,120)):
            self.assertEqual(Decimal(observed_physical_capital([identity],120)['observed_standard_dex_equity_usd']),990)
            self.assertIsNone(observed_physical_capital([{**identity,'collateral':{'mode':'UNIFIED'}}],120)['observed_standard_dex_equity_usd'])

    def test_underlying_exposure_across_physical_scopes(self):
        pos={'market_type':'US_EQUITY','underlying_id':'NVDA','gross_notional_usd':'100',
             'observed_at':120,'valuation_at':120,'fx_observed_at':120}
        order={'market_type':'US_EQUITY','underlying_id':'NVDA','indicative_notional_usd':'30',
               'reduce_only':False,'observed_at':120,'valuation_at':120,'fx_observed_at':120}
        groups=[{'status':'partial','positions':[pos],'orders':[order]},
                {'status':'partial','positions':[{**pos,'gross_notional_usd':'80'},
                {**pos,'gross_notional_usd':None}], 'orders':[]}]
        g=observed_equity_exposure(groups,120)['by_underlying'][0]
        self.assertEqual(g['observed_gross_usd'],'180')
        self.assertEqual(g['observed_limit_order_notional_usd'],'30')
        self.assertEqual(g['valued_positions'],2)
        self.assertEqual(g['position_count'],3)
        self.assertFalse(g['coverage_complete'])
