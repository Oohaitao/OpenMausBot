"""Native equity collection, point-in-time reference prices and market reads."""
import json
import math
import os
import time
from datetime import datetime, timezone
from dataclasses import asdict
from collections import defaultdict
from decimal import Decimal, InvalidOperation

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from requests import get
from requests.exceptions import RequestException
from clickhouse_connect.driver.exceptions import ClickHouseError

from database.connection import read_engine, collection_write_engine
from database.clickhouse_connection import get_clickhouse_client
from .source import (instrument_catalog, require_market_instrument, store_equity_instruments,
                     market_session, store_market_sessions, NEW_YORK, equity_baseline,
                     equity_baseline_bindings, initialize_equity_baselines)
from .public_exchange import BinancePublic, HyperliquidPublic, AlpacaEquityPublic
from .book_features import book_sample
from .realtime_cache import instrument_cache_key, read_cache, write_cache
from .repository import MarketDataRepository

MARKET = 'US_EQUITY'
OPEN_SESSIONS = ('REGULAR','PRE_MARKET','POST_MARKET','OVERNIGHT','CONTINUOUS')
COLLECTION_ERRORS = (RequestException, ClickHouseError, SQLAlchemyError, ValueError, KeyError, StopIteration, TypeError, InvalidOperation)
TABLES = {'market_klines_1m','market_asset_metrics','market_orderbook_1m',
          'market_flow_1m','market_basis_1m','market_funding_history','market_funding_windows'}


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc)


def finite(value):
    return float(value) if value is not None and math.isfinite(float(value)) else None


class EquityRepository(MarketDataRepository):
    def __init__(self):
        self.client = get_clickhouse_client()
        self.batch_size = 1000
        self.write_guard = None  # Equity instruments are independent of the crypto primary source.

    def records(self, table, rows):
        if table not in TABLES:
            raise ValueError('Unknown equity table')
        if rows:
            columns = list(rows[0])
            self._insert('equity_market.'+table, [[r[k] for k in columns] for r in rows], columns)
        return len(rows)

    def bars(self, instrument, start, end, limit=1000, known_at=None):
        return list(self.client.query("""
            SELECT toUnixTimestamp(ts) timestamp, open, high, low, close, volume, quote_volume,
                trade_count, session_status,toUnixTimestamp(observed_at) observed_at,
                toUnixTimestamp(received_at) received_at
            FROM equity_market.market_klines_1m FINAL
            WHERE instrument_id={instrument:String} AND is_closed=1
              AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
              AND toUnixTimestamp(ts)+60<={end:Int64}
              AND received_at<=fromUnixTimestamp({known:Int64})
            ORDER BY ts DESC,received_at DESC LIMIT 1 BY ts
            LIMIT {limit:UInt32}
        """,parameters={'instrument':instrument,'start':int(start),'end':int(end),'known':int(time.time()) if known_at is None else int(known_at),'limit':limit}).named_results())[::-1]

    def flows(self,instrument,start,end,limit=1000,known_at=None):
        return list(self.client.query("""
            SELECT toUnixTimestamp(ts) timestamp,taker_buy_volume,taker_sell_volume,
                taker_buy_notional,taker_sell_notional,cvd_delta,
                toUnixTimestamp(observed_at) observed_at,toUnixTimestamp(received_at) received_at
            FROM equity_market.market_flow_1m FINAL
            WHERE instrument_id={instrument:String} AND ts>=fromUnixTimestamp({start:Int64})
              AND toUnixTimestamp(ts)+60<={end:Int64} AND received_at<=fromUnixTimestamp({known:Int64})
            ORDER BY ts DESC LIMIT 1 BY ts LIMIT {limit:UInt32}
        """,parameters={'instrument':instrument,'start':int(start),'end':int(end),
                         'known':int(time.time()) if known_at is None else int(known_at),'limit':limit}).named_results())[::-1]

    def latest(self, table, instrument, end, *, reference=None):
        if table not in ('market_asset_metrics','market_orderbook_1m','market_basis_1m'):
            raise ValueError('Unknown market projection')
        if table=='market_basis_1m':
            reference=reference or instrument
        condition='AND reference_instrument_id={reference:String}' if reference is not None else ''
        rows=list(self.client.query(f"""
            SELECT * EXCEPT(version) FROM equity_market.{table} FINAL
            WHERE instrument_id={{instrument:String}} AND ts<=fromUnixTimestamp({{end:Int64}})
              AND received_at<=fromUnixTimestamp({{end:Int64}}) {condition}
            ORDER BY ts DESC,received_at DESC LIMIT 1
        """,parameters={'instrument':instrument,'end':int(end),**({'reference':reference} if reference is not None else {})}).named_results())
        return {k:int(v.timestamp()) if isinstance(v,datetime) else v for k,v in rows[0].items()} if rows else None


def provider(item):
    venue=item['venue']
    if venue=='binance':
        return BinancePublic()
    if venue=='hyperliquid':
        return HyperliquidPublic()
    if venue.startswith('alpaca-'):
        return AlpacaEquityPublic(venue.removeprefix('alpaca-'))
    raise ValueError('Unsupported equity data venue')


def session_labels(item,start,end,known_at):
    """Load explicit venue intervals once per window, never invent past sessions."""
    with read_engine().connect() as conn:
        intervals=list(conn.execute(text("""
            SELECT DISTINCT ON (starts_at,session_status)
                starts_at,ends_at,session_status,received_at
            FROM quant_market_sessions
            WHERE instrument_id=:id AND starts_at<:end
                AND observed_at<=:known AND received_at<=:known
            ORDER BY starts_at,session_status,received_at DESC
        """),{'id':item['instrument_id'],'end':end,'known':known_at}).mappings())
    intervals=[r for r in intervals if r['ends_at'] is None or r['ends_at']>start]
    result={}
    for ts in range(start,end,60):
        matched=[r for r in intervals if (
            r['starts_at']<=ts and (r['ends_at'] is None or r['ends_at']>=ts+60))
            or (r['session_status']=='HALTED' and r['starts_at']<ts+60
                and (r['ends_at'] is None or r['ends_at']>ts))]
        if matched:
            winner=max(matched,key=lambda r:(r['session_status'] in ('HALTED','MAINTENANCE'),r['received_at'],r['starts_at']))
            result[ts]=winner['session_status']
    return result


def complete_hyperliquid_flows(native, candles, trades):
    # Recent trades may be truncated. Only publish a minute if the unique
    # native fills reproduce the closed candle count and volume.
    grouped=defaultdict(dict)
    for trade in trades:
        if trade['coin']==native and trade['side'] in ('B','A'):
            grouped[int(trade['time'])//60000*60][(trade['time'],trade['tid'])]=trade
    result={}
    for candle in candles:
        ts=candle['timestamp']
        rows=list(grouped[ts].values())
        if not rows or len(rows)!=candle['trade_count']:
            continue
        volume=sum(Decimal(r['sz']) for r in rows)
        if volume!=Decimal(str(candle['volume'])):
            continue
        buy=[r for r in rows if r['side']=='B']
        sell=[r for r in rows if r['side']=='A']
        result[ts]=dict(
            taker_buy_volume=float(sum(Decimal(r['sz']) for r in buy)),
            taker_sell_volume=float(sum(Decimal(r['sz']) for r in sell)),
            taker_buy_notional=float(sum(Decimal(r['sz'])*Decimal(r['px']) for r in buy)),
            taker_sell_notional=float(sum(Decimal(r['sz'])*Decimal(r['px']) for r in sell)),
            buy_trade_count=len(buy),sell_trade_count=len(sell))
    return result


def collect_bars(item, start, end, repo, client):
    native=item['instrument_id']
    end=min(int(end),int(time.time())//60*60)
    start=(int(start)+59)//60*60
    count=0
    # Each provider retains its own real history; no fill-forward or empty minute fabrication.
    window=1000 if item['venue']=='binance' else 4000
    while start<end:
        until=min(end,start+window*60)
        bars,flows=[],[]
        raw_rows=client.equity_candles(item,start,until)
        native_flows={}
        if item['venue']=='hyperliquid' and until>=int(time.time())//60*60-300:
            trades=[]
            for candle in raw_rows:
                minute=candle['timestamp']
                if minute>=int(time.time())//60*60-300:
                    trades.extend(read_cache(instrument_cache_key(MARKET,native,'trades:'+str(minute))).get('trades',[]))
            try:
                trades.extend(client.equity_recent_trades(item))
            except COLLECTION_ERRORS:
                pass
            try:
                native_flows=complete_hyperliquid_flows(item['venue_symbol'],raw_rows,trades)
            except COLLECTION_ERRORS:
                native_flows={}
        received=int(time.time())
        labels=session_labels(item,start,until,received)
        existing={r['timestamp']:r for r in repo.bars(native,start,until,limit=window,known_at=received)}
        existing_flows={r['timestamp']:r for r in repo.flows(native,start,until,limit=window,known_at=received)} if item['venue']=='binance' or native_flows else {}
        for raw in raw_rows:
            r=asdict(raw) if not isinstance(raw,dict) else raw
            ts=int(r['timestamp'])
            if ts%60 or ts<start or ts+60>until:
                continue
            o,h,l,c=(finite(r.get(k,r.get(k+'_price'))) for k in ('open','high','low','close'))
            if None in (o,h,l,c) or min(o,h,l,c)<=0 or h<max(o,c) or l>min(o,c):
                raise ValueError('Invalid equity candle')
            common=dict(instrument_id=native,ts=utc(ts),observed_at=utc(ts+60),
                        received_at=utc(received),version=time.time_ns())
            candle=dict(**common,open=o,high=h,low=l,close=c,
                volume=finite(r.get('volume')),quote_volume=finite(r.get('quote_volume')),
                trade_count=r.get('trade_count'),is_closed=1,session_status=labels.get(ts))
            previous=existing.get(ts)
            if previous and candle['session_status'] is None:
                candle['session_status']=previous.get('session_status')
            if not previous or any(previous.get(k)!=candle[k] for k in ('open','high','low','close','volume','quote_volume','trade_count','session_status')):
                bars.append(candle)
            r={**r,**native_flows.get(ts,{})}
            if 'taker_buy_volume' in r:
                buy,sell,bq,sq=(finite(r[k]) for k in ('taker_buy_volume','taker_sell_volume',
                                                    'taker_buy_notional','taker_sell_notional'))
                if None not in (buy,sell,bq,sq) and min(buy,sell,bq,sq)>=0:
                    flow=dict(**common,taker_buy_volume=buy,taker_sell_volume=sell,
                        taker_buy_notional=bq,taker_sell_notional=sq,cvd_delta=buy-sell,
                        buy_trade_count=r.get('buy_trade_count'),sell_trade_count=r.get('sell_trade_count'))
                    prior=existing_flows.get(ts)
                    if not prior or any(prior[k]!=flow[k] for k in ('taker_buy_volume','taker_sell_volume',
                            'taker_buy_notional','taker_sell_notional','cvd_delta')):
                        flows.append(flow)
        count+=repo.records('market_klines_1m',bars)
        repo.records('market_flow_1m',flows)
        start=until
    return count


def collect_historical_metrics(item,start,end,repo,client):
    """Keep actual close/OI values and receipt time in the existing metrics table."""
    if item['venue']!='binance' or item['instrument_type']!='PERPETUAL':
        return 0
    rows=client.equity_historical_metrics(item,start,end)
    received=int(time.time())
    # Do not replace a previously captured live observation, or identical
    # historical data, at the same key. Existing native evidence has priority.
    existing={r['timestamp'] for r in repo.client.query("""
        SELECT toUnixTimestamp(ts) timestamp FROM equity_market.market_asset_metrics
        WHERE instrument_id={instrument:String} AND ts>=fromUnixTimestamp({start:Int64})
          AND ts<fromUnixTimestamp({end:Int64}) AND ts=toStartOfMinute(ts)
    """,parameters={'instrument':item['instrument_id'],'start':start,'end':end}).named_results()}
    fields=('open_interest','funding_rate','mark_price','oracle_price')
    rows=[r for r in rows if start<=r['timestamp']<end and r['observed_at']<=received]
    count=repo.records('market_asset_metrics',[
        dict(instrument_id=item['instrument_id'],ts=utc(r['timestamp']),observed_at=utc(r['observed_at']),
             received_at=utc(received),version=time.time_ns(),**{k:r.get(k) for k in fields})
        for r in rows if r['timestamp'] not in existing])
    labels=session_labels(item,start,end,received)
    bases=[]
    for r in rows:
        ts=r['timestamp']
        if r.get('mark_price') is None or r.get('oracle_price') is None or labels.get(ts) not in OPEN_SESSIONS:
            continue
        sample={**r,'received_at':received}
        row=native_basis_row(item,item,sample,sample,at=r['observed_at'],known_at=received,
                            session=labels[ts],reference_session=labels[ts])
        row['ts']=utc(ts)
        bases.append(row)
    if bases:
        known={r['timestamp'] for r in repo.client.query("""
            SELECT toUnixTimestamp(ts) timestamp FROM equity_market.market_basis_1m
            WHERE instrument_id={instrument:String} AND reference_instrument_id={instrument:String}
              AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
        """,parameters={'instrument':item['instrument_id'],'start':start,'end':end}).named_results()}
        repo.records('market_basis_1m',[r for r in bases if int(r['ts'].timestamp()) not in known])
    return count


def native_basis_row(item,reference,sample,ref_sample,*,at,known_at,session,reference_session,fx=None,reference_fx=None):
    """Same-native mark/oracle or verified cross-perpetual mark spread.

    An oracle is identified by its product id, never by a real-stock id.
    FX is unnecessary for same-quote mark/oracle division; cross-venue
    comparisons require confirmed unit sizes and real quote conversion.
    """
    same=item['instrument_id']==reference['instrument_id']
    if item['market_type']!=MARKET or reference['market_type']!=MARKET or item['instrument_type']!='PERPETUAL' or reference['instrument_type']!='PERPETUAL' or not item.get('underlying_id') or item['underlying_id']!=reference['underlying_id']:
        raise ValueError('EQUITY_REFERENCE_SCOPE_MISMATCH')
    p=finite(sample.get('mark_price'))
    r=finite(ref_sample.get('oracle_price' if same else 'mark_price'))
    pt=sample.get('oracle_observed_at',sample.get('metrics_observed_at',sample.get('observed_at')))
    rt=ref_sample.get('oracle_observed_at',ref_sample.get('metrics_observed_at',ref_sample.get('observed_at')))
    status='available';basis=None;rate=None;ref_rate=None;fx_at=None
    if p is None or r is None or min(p,r)<=0 or pt is None or rt is None:
        status='missing_price'
    elif sample['received_at']>known_at or ref_sample['received_at']>known_at:
        status='not_known_at_cutoff'
    elif not (0<=at-pt<=120 and 0<=at-rt<=120 and abs(pt-rt)<=60):
        status='stale'
    elif session not in OPEN_SESSIONS or reference_session not in OPEN_SESSIONS:
        status='session_unavailable'
    elif same:
        basis=p/r-1
        if fx and fx[0] is not None and fx[1] is not None and finite(fx[0]) is not None and fx[0]>0 and 0<=at-fx[1]<=120:
            rate,fx_at=fx
            ref_rate=rate
    elif item.get('contract_multiplier')!=1 or reference.get('contract_multiplier')!=1:
        status='missing_conversion'
    elif not fx or not reference_fx or any(v is None for v in (*fx,*reference_fx)) or any(finite(v) is None for v in (fx[0],reference_fx[0])) or min(fx[0],reference_fx[0])<=0 or not (0<=at-fx[1]<=120 and 0<=at-reference_fx[1]<=120):
        status='missing_conversion'
    else:
        rate,ref_rate,fx_at=fx[0],reference_fx[0],max(fx[1],reference_fx[1])
        basis=p*rate/(r*ref_rate)-1
    return dict(instrument_id=item['instrument_id'],reference_instrument_id=reference['instrument_id'],
        reference_kind='NATIVE_MARK_ORACLE' if same else 'CROSS_VENUE_MARK',
        reference_price=r,reference_quote_currency=reference['quote_currency'],reference_quote_to_usd=ref_rate,
        ts=utc(at//60*60),product_price=p,stock_price_usd=None,quote_to_usd=rate,
        token_ratio=None,contract_multiplier=item.get('contract_multiplier'),basis=basis,
        product_observed_at=utc(pt) if pt is not None else None,
        reference_observed_at=utc(rt) if rt is not None else None,ratio_effective_at=None,
        fx_observed_at=utc(fx_at) if fx_at is not None else None,reference_session=reference_session,
        status=status,received_at=utc(known_at),version=time.time_ns())


def collect_native_basis(items,observations,repo):
    """Only compare synchronized observed marks; never fetch another candle series."""
    groups={}
    for item in items:
        if item['instrument_type']=='PERPETUAL' and item.get('underlying_id') and item['instrument_id'] in observations:
            groups.setdefault(item['underlying_id'],[]).append(item)
    for members in groups.values():
        rows=[]
        for item in members:
            native=item['instrument_id'];sample=observations[native]
            for ref in members:
                rid=ref['instrument_id'];ref_sample=observations[rid]
                known=int(time.time())
                at=min(known,math.ceil(max(sample['received_at'],ref_sample['received_at'],
                    sample.get('oracle_observed_at') or sample['observed_at'],
                    ref_sample.get('oracle_observed_at') or ref_sample['observed_at'])))
                _,_,fx,fx_at=conversion_at(item,at,known)
                _,_,rfx,rfx_at=conversion_at(ref,at,known)
                session=market_session(MARKET,native,at,known)['session_status']
                ref_session=session if rid==native else market_session(MARKET,rid,at,known)['session_status']
                rows.append(native_basis_row(item,ref,sample,ref_sample,at=at,known_at=known,
                    session=session,reference_session=ref_session,fx=(fx,fx_at),reference_fx=(rfx,rfx_at)))
        repo.records('market_basis_1m',rows)


def collect_observation(item, repo, client):
    sample=client.equity_observations(item)
    if sample is None:
        return None
    native=item['instrument_id']
    at=sample['observed_at'];received=sample['received_at']
    if not finite(sample['price']) or sample['price']<=0:
        raise ValueError('Invalid observed price')
    metrics=sample.pop('metrics')
    book=sample.pop('book',None)
    book_at=sample.pop('book_observed_at',None)
    if metrics:
        metric_at=sample.get('metrics_observed_at') or at
        repo.records('market_asset_metrics',[dict(instrument_id=native,ts=utc(metric_at),
            observed_at=utc(metric_at),received_at=utc(received),version=time.time_ns(),
            **{k:finite(metrics.get(k)) for k in ('open_interest','funding_rate','mark_price','oracle_price')})])
    sample.update(metrics)
    sample.update(spread_bps=None,depth_notional=None)
    if book is not None:
        b=book_sample(book,book_at)
        if b is not None:
            bids,asks=book['levels']
            bid,ask=float(bids[0]['px']),float(asks[0]['px'])
            depth=min(sum(float(r['px'])*float(r['sz']) for r in side[:5]) for side in (bids,asks))
            sample.update(spread_bps=b['spread_bps'],depth_notional=depth,book_observed_at=book_at)
            repo.records('market_orderbook_1m',[dict(instrument_id=native,ts=utc(int(book_at)//60*60),
                observed_at=utc(book_at),received_at=utc(received),version=time.time_ns(),
                best_bid_avg=bid,best_ask_avg=ask,spread_avg=ask-bid,spread_max=ask-bid,
                bid_depth_avg=b['bid_depth'],ask_depth_avg=b['ask_depth'],imbalance_avg=b['imbalance_l5'],
                imbalance_max=b['imbalance_l5'],imbalance_min=b['imbalance_l5'],sample_count=1)])
    sample.update(status='available',market_type=MARKET,instrument_id=native,
                  stale=not (0<=received-int(at)<=120) or book_at is None or not (0<=received-int(book_at)<=120))
    write_cache(instrument_cache_key(MARKET,native,'ticker'),sample,180)
    return sample


def import_xyz_schedule(items):
    import re
    specs_url='https://docs.trade.xyz/perpetuals/specifications-and-schedules/specification-index.md'
    faq_url='https://docs.trade.xyz/support-and-faqs/faqs/trade-xyz-and-equities-xyz-markets.md'
    specs=get(specs_url,timeout=10)
    specs.raise_for_status()
    faq=get(faq_url,timeout=10)
    faq.raise_for_status()
    if 'You will still be able to trade' not in faq.text:
        raise ValueError('XYZ_CONTINUOUS_SCHEDULE_UNCONFIRMED')
    observed=int(time.time())
    start=(observed+59)//60*60
    end=start+3*3600
    # This is the published default trading schedule, not live halt evidence.
    with collection_write_engine().begin() as conn:
        for item in items:
            if item['dex']!='xyz' or item['instrument_type']!='PERPETUAL':
                continue
            row=re.search(r'<tr[^>]*data-market-coin="'+re.escape(item['venue_symbol'])+r'"[^>]*>(.*?)</tr>',specs.text,re.S)
            if not row or 'maintenance' in row[1].lower():
                continue
            if '24/5' not in row[1] or 'Friday 8:00 PM to Sunday 8:05 PM ET' not in row[1]:
                continue
            store_market_sessions(conn,MARKET,item['instrument_id'],[dict(
                starts_at=utc(start).isoformat(),ends_at=utc(end).isoformat(),
                trade_date=utc(start).astimezone(NEW_YORK).date().isoformat(),
                session_status='CONTINUOUS',source='trade.xyz:published-continuous-schedule',
                observed_at=observed,received_at=observed)])


def refresh_catalog():
    """Only opt-in, official read-only sources. No account or order permissions."""
    sources=[('binance',lambda:BinancePublic().equity_perpetual_catalog()),
             ('hyperliquid',lambda:HyperliquidPublic().equity_perpetual_catalog())]
    if os.getenv('BINANCE_EQUITY_MARKET_DATA_KEY'):
        sources.append(('binance-spot',lambda:BinancePublic().equity_token_catalog(
            os.environ['BINANCE_EQUITY_MARKET_DATA_KEY'])['instruments']))
    outcomes={}; discovered=[]
    for name,fetch in sources:
        try:
            items=fetch()
            with collection_write_engine().begin() as conn:
                store_equity_instruments(conn,items)
            discovered.extend(items)
            outcomes[name]={'count':len(items),'status':'available'}
            if name=='hyperliquid':
                try:
                    import_xyz_schedule(items)
                except COLLECTION_ERRORS as error:
                    outcomes[name]['schedule_error']=type(error).__name__
        except COLLECTION_ERRORS as e:
            outcomes[name]={'status':'unavailable','error':type(e).__name__}
    # Only select new bindings after Binance discovery succeeded. A Hyperliquid
    # failure does not prevent known Binance products from being initialized.
    if outcomes.get('binance',{}).get('status')=='available':
        with collection_write_engine().begin() as conn:
            initialize_equity_baselines(conn,discovered)
    write_cache('market:collector:US_EQUITY:catalog',outcomes,7200)
    return outcomes


def import_calendar(item,client):
    # Official calendar only confirms regular intervals, including early closes.
    # Do not infer overnight or live halt status from the regular calendar.
    if client.feed in ('boats','overnight'):
        return 0
    today=datetime.now(NEW_YORK).date()
    from datetime import timedelta
    days=client.regular_calendar(str(today-timedelta(days=1)),str(today+timedelta(days=7)))
    observed=int(time.time())
    rows=[dict(starts_at=d['date']+'T'+d['open'],ends_at=d['date']+'T'+d['close'],
               trade_date=d['date'],session_status='REGULAR',source='alpaca-calendar',
               observed_at=observed,received_at=observed) for d in days]
    with collection_write_engine().begin() as conn:
        return store_market_sessions(conn,MARKET,item['instrument_id'],rows)


def import_binance_schedule(item,client,raw=None):
    raw=client._get('/fapi/v1/tradingSchedule') if raw is None else raw
    observed=raw['updateTime']//1000
    received=int(time.time())
    if observed>received:
        raise ValueError('BINANCE_SCHEDULE_NOT_KNOWN')
    mapping={'OVERNIGHT':'OVERNIGHT','PRE_MARKET':'PRE_MARKET','REGULAR':'REGULAR',
             'AFTER_MARKET':'POST_MARKET','NO_TRADING':'CONTINUOUS'}
    rows=[]
    for r in raw['marketSchedules']['EQUITY']['sessions']:
        if r['type'] not in mapping:
            continue
        start=utc(r['startTime']/1000)
        end=utc(r['endTime']/1000)
        # The overnight interval belongs to the following trading date.
        day=(end if r['type']=='OVERNIGHT' else start).astimezone(NEW_YORK).date()
        rows.append(dict(starts_at=start.isoformat(),ends_at=end.isoformat(),
            trade_date=day.isoformat(),session_status=mapping[r['type']],
            source='binance-futures-underlying-pricing-schedule',observed_at=observed,received_at=received))
    with collection_write_engine().begin() as conn:
        return store_market_sessions(conn,MARKET,item['instrument_id'],rows)


def collect_quote_fx():
    # Actual USD spot trades for the two commonly used settlement assets.
    # Failure of one currency does not suppress the other currency's observation.
    outcomes={}
    for currency in ('USDT','USDC'):
        try:
            response=get('https://api.kraken.com/0/public/Trades',params={'pair':currency+'USD','count':1},
                         timeout=8,allow_redirects=False)
            response.raise_for_status()
            data=response.json()
            if data['error']:
                raise ValueError('Kraken USD quote unavailable')
            trades=[r for k,v in data['result'].items() if k!='last' for r in v]
            if not trades:
                raise ValueError('Kraken USD quote empty')
            row=max(trades,key=lambda r:float(r[2]))
            with collection_write_engine().begin() as conn:
                record_quote_fx(conn,currency,float(row[0]),int(row[2]),int(time.time()),'kraken:'+currency+'/USD')
            outcomes[currency]='available'
        except COLLECTION_ERRORS:
            outcomes[currency]='unavailable'
    return outcomes


def store_binance_funding_window(repo,item,rows,start,end,received,limit=100):
    from services.evidence_hash import digest
    if not isinstance(rows,list) or len(rows)>limit:
        raise ValueError('EQUITY_FUNDING_RESPONSE_INVALID')
    observations=[];keys=set()
    for row in rows:
        at=int(row['fundingTime'])
        kind=row.get('rateType') or 'UNKNOWN'
        mark=finite(row.get('markPrice'));rate=finite(row.get('fundingRate'))
        key=f'{at}:{kind}'
        if (row['symbol']!=item['venue_symbol'] or not start*1000<=at<end*1000
                or key in keys or rate is None):
            raise ValueError('EQUITY_FUNDING_RESPONSE_INVALID')
        keys.add(key)
        observations.append(dict(instrument_id=item['instrument_id'],ts=utc(at/1000),
            rate_type=kind,funding_rate=rate,premium=None,settlement_mark_price=mark,
            received_at=utc(received),version=time.time_ns()))
    repo.records('market_funding_history',observations)
    if len(rows)<limit and all(r['rate_type'] in ('Regular','Special') and
                               r['settlement_mark_price'] is not None and r['settlement_mark_price']>0
                               for r in observations):
        repo.records('market_funding_windows',[dict(instrument_id=item['instrument_id'],
            starts_at=utc(start),ends_at=utc(end),received_at=utc(received),
            event_keys=sorted(keys),response_hash=digest(rows))])
    return len(observations)


def collect_equity_funding(item,start,end,repo,client):
    """Collect native settlements, independent of signal candles."""
    if item['instrument_type']!='PERPETUAL':
        return 0
    if item['venue']=='binance':
        rows=client.equity_get(item,'fundingRate',{'startTime':start*1000,'endTime':end*1000-1,'limit':100})
        return store_binance_funding_window(repo,item,rows,start,end,int(time.time()))
    if item['venue']=='hyperliquid':
        rows=client.equity_funding_history(item,start,end)
        return repo.records('market_funding_history',[dict(instrument_id=item['instrument_id'],ts=utc(r['time']/1000),
            funding_rate=float(r['fundingRate']),rate_type='UNKNOWN',premium=finite(r.get('premium')),
            settlement_mark_price=None,received_at=utc(time.time()),version=time.time_ns()) for r in rows
            if r.get('coin')==item['venue_symbol'] and start*1000<=r['time']<end*1000])
    return 0


EQUITY_SELECTED_CONFIG_KEY='us_equity_selected_instruments'
EQUITY_RETENTION_CONFIG_KEY='us_equity_retention_days'
MAX_EQUITY_SELECTED=25


def _equity_config_value(connection, key):
    return connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),{'key':key}).scalar_one_or_none()


def _set_equity_config(connection, key, value):
    connection.execute(text("""
        INSERT INTO system_configs (key, value) VALUES (:key, :value)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    """),{'key':key,'value':value})


def configured_equity_instruments(connection=None):
    """Return user-selected US_EQUITY canonical baseline instrument_ids (selected-only collection)."""
    def _read(conn):
        raw=_equity_config_value(conn,EQUITY_SELECTED_CONFIG_KEY)
        retention_raw=_equity_config_value(conn,EQUITY_RETENTION_CONFIG_KEY)
        retention=int(retention_raw) if retention_raw and retention_raw.isdecimal() else 30
        if raw is None:
            return [],retention
        parsed=json.loads(raw)
        if not isinstance(parsed,list):
            return [],retention
        return list(dict.fromkeys(str(item) for item in parsed if isinstance(item,str) and item.strip())),retention
    if connection is not None:
        return _read(connection)
    with read_engine().connect() as conn:
        return _read(conn)


def save_equity_collection_config(instrument_ids, retention_days=30):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL','').strip():
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WRITER_NOT_CONFIGURED'}
    if retention_days not in (7,30,90,180,365,730):
        raise ValueError('INVALID_RETENTION_DAYS')
    requested=list(dict.fromkeys(str(x).strip() for x in instrument_ids if str(x).strip()))
    if len(requested)>MAX_EQUITY_SELECTED:
        return {'state':'UNAVAILABLE','reason':'TOO_MANY_SELECTED_INSTRUMENTS'}
    with collection_write_engine().begin() as conn:
        catalog=instrument_catalog(MARKET,connection=conn)['instruments']
        by_id={item['instrument_id']:item for item in catalog}
        bindings=equity_baseline_bindings(connection=conn)
        normalized=[]
        for raw_id in requested:
            item=by_id.get(raw_id)
            if item is None:
                return {'state':'UNAVAILABLE','reason':'COLLECTION_SYMBOLS_UNKNOWN','detail':raw_id}
            baseline=equity_baseline(item,bindings=bindings,catalog=catalog)
            canonical_id=(baseline or {}).get('instrument_id') or item['instrument_id']
            if canonical_id not in normalized:
                normalized.append(canonical_id)
        _set_equity_config(conn,EQUITY_SELECTED_CONFIG_KEY,json.dumps(normalized,ensure_ascii=False))
        _set_equity_config(conn,EQUITY_RETENTION_CONFIG_KEY,str(retention_days))
    return {'state':'SAVED','selected_instruments':normalized,'retention_days':retention_days}


def collect_recent_equities():
    repo=EquityRepository()
    selected_ids,_=configured_equity_instruments()
    selected_set=set(selected_ids)
    all_items=[i for i in instrument_catalog(MARKET)['instruments'] if i['venue'] in ('binance','hyperliquid')
               and i['instrument_type']!='EQUITY_REFERENCE']
    bindings=equity_baseline_bindings()
    # Selected-only collection: mirror Crypto watchlist behavior.
    if not selected_set:
        write_cache('market:collector:US_EQUITY:worker',
                    {'observed_at':int(time.time()),'instrument_count':0,'selected_count':0},180)
        return
    items=[]
    for item in all_items:
        baseline=equity_baseline(item,bindings=bindings,catalog=all_items)
        canonical_id=(baseline or {}).get('instrument_id') or item['instrument_id']
        if item['instrument_id'] in selected_set or canonical_id in selected_set:
            items.append(item)
    end=int(time.time())//60*60
    if items:
        try:
            fx_outcomes=collect_quote_fx()
            write_cache('market:collector:US_EQUITY:fx',{'currencies':fx_outcomes,'observed_at':int(time.time())},180)
        except COLLECTION_ERRORS as error:
            write_cache('market:collector:US_EQUITY:fx',{'status':'unavailable','error':type(error).__name__},180)
    observations={};schedule=None
    items.sort(key=lambda i:(i['underlying_id'] or i['instrument_id'],i['venue']))
    group=None
    members=[]
    for item in items:
        underlying=item['underlying_id'] or item['instrument_id']
        if group is not None and underlying!=group:
            try:
                collect_native_basis(members,observations,repo)
            except COLLECTION_ERRORS as error:
                write_cache('market:collector:US_EQUITY:basis',{'status':'unavailable','error':type(error).__name__},180)
            members=[]
        group=underlying
        members.append(item)
        native=item['instrument_id']
        key=instrument_cache_key(MARKET,native,'collection')
        try:
            client=provider(item)
            baseline=equity_baseline(item,bindings=bindings,catalog=items)
            is_baseline=bool(baseline and baseline['instrument_id']==native)
            if isinstance(client,BinancePublic) and item['instrument_type']=='PERPETUAL' and not read_cache(instrument_cache_key(MARKET,native,'calendar')):
                try:
                    if schedule is None:
                        schedule=client._get('/fapi/v1/tradingSchedule')
                    import_binance_schedule(item,client,schedule)
                    write_cache(instrument_cache_key(MARKET,native,'calendar'),{'observed_at':end},3600)
                except COLLECTION_ERRORS as error:
                    write_cache(instrument_cache_key(MARKET,native,'calendar_error'),{'error':type(error).__name__},180)
            if is_baseline:
                collect_bars(item,end-300,end,repo,client)
            count=len(repo.bars(native,end-300,end,limit=5)) if is_baseline else 0
            sample=collect_observation(item,repo,client)
            if sample is not None:
                observations[native]=sample
            if isinstance(client,AlpacaEquityPublic) and not read_cache(instrument_cache_key(MARKET,native,'calendar')):
                import_calendar(item,client)
                write_cache(instrument_cache_key(MARKET,native,'calendar'),{'observed_at':end},3600)
            if isinstance(client,BinancePublic) and item['instrument_type']=='PERPETUAL':
                funding_end=int(time.time())
                collect_equity_funding(item,funding_end-86400,funding_end,repo,client)
            if isinstance(client,HyperliquidPublic) and item['instrument_type']=='PERPETUAL':
                collect_equity_funding(item,end-7200,end,repo,client)
            with collection_write_engine().begin() as conn:
                conn.execute(text('UPDATE quant_market_instruments SET data_status=:status WHERE instrument_id=:id'),
                             {'status':'available' if count or sample else 'unavailable','id':native})
            write_cache(key,{'status':'available' if count or sample else 'unavailable',
                            'bars_observed':count,'received_at':int(time.time())},180)
        except COLLECTION_ERRORS as e:
            write_cache(key,{'status':'unavailable','error':type(e).__name__,'received_at':int(time.time())},180)
    try:
        collect_native_basis(members,observations,repo)
    except COLLECTION_ERRORS as error:
        write_cache('market:collector:US_EQUITY:basis',{'status':'unavailable','error':type(error).__name__},180)
    write_cache('market:collector:US_EQUITY:worker',{'observed_at':int(time.time()),'instrument_count':len(items)},180)


def equity_market_read(instrument, *, end=None, minutes=240):
    item=require_market_instrument(MARKET,instrument)
    now=int(time.time());end=min(end or now,now)
    repo=EquityRepository()
    baseline=equity_baseline(item)
    canonical=baseline['instrument_id'] if baseline else None
    bars=repo.bars(canonical,end-minutes*60,end,limit=minutes,known_at=end) if canonical else []
    flows=repo.flows(canonical,end-minutes*60,end,limit=minutes,known_at=end) if canonical else []
    # Native execution price is never borrowed from another venue's candle.
    native_bar=bars[-1] if bars and canonical==instrument else None
    session=market_session(MARKET,instrument,end)
    ticker=read_cache(instrument_cache_key(MARKET,instrument,'ticker')) if end==now else {}
    if ticker and (ticker.get('observed_at',now)>end or ticker.get('received_at',now)>end):
        ticker={}
    latest=native_bar
    observed=ticker.get('observed_at') if ticker else latest['observed_at'] if latest else None
    stale=observed is None or end-observed>120
    basis=repo.latest('market_basis_1m',instrument,end)
    if basis and (basis.get('reference_kind') not in ('NATIVE_MARK_ORACLE','CROSS_VENUE_MARK') or end-basis['ts']>120 or session['session_status'] not in OPEN_SESSIONS or
                  market_session(MARKET,basis['reference_instrument_id'],end)['session_status'] not in OPEN_SESSIONS):
        basis={**basis,'basis':None,'status':'stale'}

    return {'market_type':MARKET,'instrument':item,'status':'available' if observed is not None else 'unavailable',
        'as_of':end,'observed_at':observed,'received_at':ticker.get('received_at') if ticker else latest['received_at'] if latest else None,
        'stale':stale,'price':ticker.get('price') if ticker else latest['close'] if latest else None,
        'price_kind':ticker.get('price_kind') if ticker else 'CLOSED_BAR' if latest else None,
        'session':session,'ticker':ticker or None,'klines':bars,'flows':flows,
        'baseline':baseline,'baseline_price':bars[-1]['close'] if bars else None,
        'baseline_stale':not bars or end-bars[-1]['observed_at']>120,
        'baseline_session':market_session(MARKET,canonical,end) if canonical else None,
        'metrics':repo.latest('market_asset_metrics',instrument,end),
        'orderbook':repo.latest('market_orderbook_1m',instrument,end),
        'basis':basis,
        'collection':read_cache(instrument_cache_key(MARKET,instrument,'collection')) if end==now else None}

def record_quote_fx(connection, currency, rate, observed_at, received_at, source):
    """USD conversion from actual observed FX prices; no implicit stablecoin peg."""
    if currency=='USD' or not finite(rate) or rate<=0 or received_at<observed_at or not source:
        raise ValueError('Invalid quote currency observation')
    connection.execute(text("""
        INSERT INTO quant_equity_quote_fx(currency,observed_at,received_at,quote_to_usd,source)
        VALUES (:currency,:observed_at,:received_at,:rate,:source)
        ON CONFLICT (currency,observed_at,received_at,source) DO NOTHING
    """),dict(currency=currency,observed_at=observed_at,received_at=received_at,rate=rate,source=source))


def record_token_ratio(connection,instrument,ratio,effective_at,observed_at,received_at,source):
    item=require_market_instrument(MARKET,instrument,connection=connection)
    if item['instrument_type']!='TOKENIZED_EQUITY' or not finite(ratio) or ratio<=0 or received_at<observed_at:
        raise ValueError('Invalid token conversion observation')
    connection.execute(text("""
        INSERT INTO quant_equity_token_ratios(instrument_id,effective_at,token_ratio,observed_at,received_at,source)
        VALUES (:instrument,:effective_at,:ratio,:observed_at,:received_at,:source)
        ON CONFLICT (instrument_id,effective_at,received_at) DO NOTHING
    """),dict(instrument=instrument,ratio=ratio,effective_at=effective_at,
              observed_at=observed_at,received_at=received_at,source=source))


def conversion_at(item,at,known_at):
    currency=item['quote_currency']
    ratio=None;effective=None;fx=None;fx_at=None
    with read_engine().connect() as conn:
        if item['instrument_type']=='TOKENIZED_EQUITY':
            row=conn.execute(text("""
                SELECT token_ratio,effective_at FROM quant_equity_token_ratios
                WHERE instrument_id=:id AND effective_at<=:at AND observed_at<=:known AND received_at<=:known
                ORDER BY effective_at DESC,received_at DESC LIMIT 1
            """),dict(id=item['instrument_id'],at=at,known=known_at)).first()
            if row:
                ratio,effective=float(row[0]),row[1]
        elif item['instrument_type']=='PERPETUAL':
            # Price per underlying unit, not order size or token redemption.
            if item.get('contract_multiplier') is not None and item['received_at']<=known_at and (item.get('effective_at') is None or item['effective_at']<=at):
                ratio=float(item['contract_multiplier'])
                effective=item.get('effective_at')
        if currency=='USD':
            fx,fx_at=1.0,at
        elif currency:
            row=conn.execute(text("""
                SELECT quote_to_usd,observed_at FROM quant_equity_quote_fx
                WHERE currency=:currency AND observed_at<=:at AND received_at<=:known
                ORDER BY observed_at DESC,received_at DESC LIMIT 1
            """),dict(currency=currency,at=at,known=known_at)).first()
            if row:
                fx,fx_at=float(row[0]),row[1]
    return ratio,effective,fx,fx_at


def calculate_basis(item,ref,product,stock,*,at,known_at,product_session,reference_session,
                    ratio,ratio_effective_at,fx,fx_at,max_age=120):
    if item['market_type']!=MARKET or ref['market_type']!=MARKET or ref['instrument_type']!='EQUITY_REFERENCE' or not item['underlying_id'] or item['underlying_id']!=ref['underlying_id']:
        raise ValueError('Reference instrument is not the verified underlying')
    p=product.get('close') if product else None
    r=stock.get('close') if stock else None
    pt=product.get('observed_at') if product else None
    rt=stock.get('observed_at') if stock else None
    status='available';basis=None
    if None in (p,r,pt,rt):
        status='missing_price'
    elif product['received_at']>known_at or stock['received_at']>known_at:
        status='not_known_at_cutoff'
    elif not (0<=at-pt<=max_age and 0<=at-rt<=max_age and abs(pt-rt)<=60):
        status='stale'
    elif product_session not in OPEN_SESSIONS or reference_session not in OPEN_SESSIONS:
        status='session_unavailable'
    elif ratio is None or fx is None or fx_at is None:
        status='missing_conversion'
    elif not 0<=at-fx_at<=max_age:
        status='stale_conversion'
    elif any(not finite(x) or x<=0 for x in (p,r,ratio,fx)):
        status='invalid_price'
    else:
        basis=p*fx/(r*ratio)-1
    return dict(instrument_id=item['instrument_id'],reference_instrument_id=ref['instrument_id'],
        ts=utc(at//60*60),product_price=p,stock_price_usd=r,quote_to_usd=fx,
        token_ratio=ratio if item['instrument_type']=='TOKENIZED_EQUITY' else None,
        contract_multiplier=ratio if item['instrument_type']=='PERPETUAL' else None,basis=basis,
        product_observed_at=utc(pt) if pt is not None else None,
        reference_observed_at=utc(rt) if rt is not None else None,
        ratio_effective_at=utc(ratio_effective_at) if ratio_effective_at is not None else None,
        fx_observed_at=utc(fx_at) if fx_at is not None else None,reference_session=reference_session,
        status=status,received_at=utc(known_at),version=time.time_ns())


def store_latest_basis(item,ref,repo,end):
    known=int(time.time())
    p=repo.bars(item['instrument_id'],end-180,end,limit=1,known_at=known)
    r=repo.bars(ref['instrument_id'],end-180,end,limit=1,known_at=known)
    # Evaluate session at the bar's open, not at the next session boundary.
    ps=market_session(MARKET,item['instrument_id'],end-1,known)['session_status']
    rs=market_session(MARKET,ref['instrument_id'],end-1,known)['session_status']
    ratio,effective,fx,fx_at=conversion_at(item,end,known)
    result=calculate_basis(item,ref,p[-1] if p else None,r[-1] if r else None,at=end,
        known_at=known,product_session=ps,reference_session=rs,
        ratio=ratio,ratio_effective_at=effective,fx=fx,fx_at=fx_at)
    repo.records('market_basis_1m',[result])
    return result


def collect_equity_cycle(automatic=True):
    if automatic:
        if not read_cache('market:collector:US_EQUITY:catalog'):
            refresh_catalog()
        collect_recent_equities()
    process_equity_backfill()

def enqueue_equity_backfill(instrument, days):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL','').strip():
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WRITER_NOT_CONFIGURED'}
    if not instrument:
        selected_ids,_=configured_equity_instruments()
        if not selected_ids:
            return {'state':'UNAVAILABLE','reason':'COLLECTION_WATCHLIST_EMPTY'}
        tasks=[enqueue_equity_backfill(inst_id,days) for inst_id in selected_ids]
        queued=[item for item in tasks if item.get('state') in ('QUEUED','EXISTING')]
        if not queued:
            return tasks[0]
        return {**queued[0],'count':len(queued),'tasks':tasks}
    end=int(time.time())//60*60
    start=end-days*86400 if days else None
    with collection_write_engine().begin() as conn:
        requested=instrument
        item=require_market_instrument(MARKET,instrument,connection=conn)
        baseline=equity_baseline(item,connection=conn)
        if not baseline:
            return {'state':'UNAVAILABLE','reason':'EQUITY_BASELINE_NOT_CONFIGURED'}
        instrument=baseline['instrument_id']
        item=require_market_instrument(MARKET,instrument,connection=conn)
        if item['venue']=='binance' and item['venue_metadata'].get('onboardDate'):
            listing=int(item['venue_metadata']['onboardDate'])//60000*60
            start=listing if start is None else max(start,listing)
        elif start is None and item['venue']=='binance':
            return {'state':'UNAVAILABLE','reason':'EQUITY_LISTING_START_UNCONFIRMED'}
        if item['venue']=='hyperliquid':
            # Venue retains at most 5000 recent candles. Do not promise unavailable history.
            start=end-5000*60 if start is None else max(start,end-5000*60)
        if start>=end:
            return {'state':'UNAVAILABLE','reason':'EQUITY_HISTORY_WINDOW_EMPTY'}
        row=conn.execute(text("""
            INSERT INTO quant_equity_backfill_tasks(instrument_id,start_at,end_at,next_at)
            VALUES (:id,:start,:end,:start)
            ON CONFLICT (instrument_id) WHERE status IN ('pending','running') DO NOTHING
            RETURNING id,status,start_at,end_at
        """),dict(id=instrument,start=start,end=end)).mappings().one_or_none()
        state='QUEUED'
        if row is None:
            row=conn.execute(text("""
                SELECT id,status,start_at,end_at FROM quant_equity_backfill_tasks
                WHERE instrument_id=:id AND status IN ('pending','running')
            """),{'id':instrument}).mappings().one()
            state='EXISTING'
    return {'state':state,'market_type':MARKET,'requested_instrument_id':requested,'instrument_id':instrument,'baseline':baseline,**dict(row)}


def enqueue_equity_recent_collection():
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL','').strip():
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WRITER_NOT_CONFIGURED'}
    selected_ids,_=configured_equity_instruments()
    if not selected_ids:
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WATCHLIST_EMPTY'}
    end=int(time.time())//60*60
    start=end-3600
    tasks=[]
    with collection_write_engine().begin() as conn:
        for raw_id in selected_ids:
            item=require_market_instrument(MARKET,raw_id,connection=conn)
            baseline=equity_baseline(item,connection=conn)
            canonical_id=(baseline or {}).get('instrument_id') or item['instrument_id']
            row=conn.execute(text("""
                INSERT INTO quant_equity_backfill_tasks(instrument_id,start_at,end_at,next_at)
                VALUES (:id,:start,:end,:start)
                ON CONFLICT (instrument_id) WHERE status IN ('pending','running') DO NOTHING
                RETURNING id,status,start_at,end_at
            """),dict(id=canonical_id,start=start,end=end)).mappings().one_or_none()
            state='QUEUED'
            if row is None:
                row=conn.execute(text("""
                    SELECT id,status,start_at,end_at FROM quant_equity_backfill_tasks
                    WHERE instrument_id=:id AND status IN ('pending','running')
                """),{'id':canonical_id}).mappings().one()
                state='EXISTING'
            tasks.append({'state':state,'instrument_id':canonical_id,**dict(row)})
    return {'state':tasks[0]['state'],'id':tasks[0]['id'],'status':tasks[0]['status'],'count':len(tasks),'tasks':tasks}


def cleanup_equity_retained_history(retention_days):
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL','').strip():
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WRITER_NOT_CONFIGURED'}
    _,saved_retention=configured_equity_instruments()
    if retention_days!=saved_retention:
        return {'state':'UNAVAILABLE','reason':'RETENTION_SETTINGS_CHANGED'}
    cutoff=int(time.time())-retention_days*86400
    repo=EquityRepository()
    cleaned=[]
    for table in ('equity_market.market_klines_1m','equity_market.market_flow_1m'):
        try:
            repo.client.command(
                f'ALTER TABLE {table} DELETE WHERE ts < fromUnixTimestamp(%(cutoff)s)',
                parameters={'cutoff':cutoff},
                settings={'mutations_sync':1},
            )
        except ClickHouseError:
            return {'state':'FAILED','reason':'RETENTION_CLEANUP_FAILED',
                    'cleaned_tables':cleaned,'cutoff':cutoff}
        cleaned.append(table)
    return {'state':'COMPLETED','status':'completed','cleaned_tables':cleaned,'cutoff':cutoff}


def refresh_equity_symbols():
    if not os.getenv('QUANT_COLLECTION_WRITE_DATABASE_URL','').strip():
        return {'state':'UNAVAILABLE','reason':'COLLECTION_WRITER_NOT_CONFIGURED'}
    refresh_catalog()
    items=instrument_catalog(MARKET)['instruments']
    return {'state':'SAVED','count':len(items)}


def process_equity_backfill():
    # Run one bounded window per existing equity worker cycle. A single
    # transaction owns the cursor; a failed fetch does not advance it.
    with collection_write_engine().begin() as conn:
        job=conn.execute(text("""
            SELECT * FROM quant_equity_backfill_tasks
            WHERE status IN ('pending','running')
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
        """)).mappings().one_or_none()
        if job is None:
            return
        start=job['next_at'];end=min(start+1000*60,job['end_at'])
        try:
            item=require_market_instrument(MARKET,job['instrument_id'],connection=conn)
            baseline=equity_baseline(item,connection=conn)
            if not baseline or baseline['instrument_id']!=item['instrument_id']:
                raise ValueError('EQUITY_BACKFILL_NOT_BASELINE')
            repo=EquityRepository()
            client=provider(item)
            collect_bars(item,start,end,repo,client)
            # Funding windows are native to each perpetual, not shared across
            # execution venues. Fetch settlement evidence without extra candles.
            products=instrument_catalog(MARKET,connection=conn)['instruments']
            funding_error=job.get('error_message')
            if item['venue']=='binance' and item['instrument_type']=='PERPETUAL':
                try:
                    collect_historical_metrics(item,start,end,repo,client)
                except COLLECTION_ERRORS as error:
                    funding_error='HISTORICAL_METRICS_INCOMPLETE:'+type(error).__name__
            for product in products:
                if (product['underlying_id']==item['underlying_id'] and product['instrument_type']=='PERPETUAL'
                        and product['venue'] in ('binance','hyperliquid')):
                    try:
                        collect_equity_funding(product,start,end,repo,client if product['venue']==item['venue'] else provider(product))
                    except COLLECTION_ERRORS as error:
                        # The candle cursor can advance; incomplete settlements
                        # remain separately visible and must not pass coverage.
                        funding_error='FUNDING_BACKFILL_INCOMPLETE:'+type(error).__name__
                        write_cache(instrument_cache_key(MARKET,product['instrument_id'],'funding_backfill'),
                                    {'status':'unavailable','start_at':start,'end_at':end,'error':type(error).__name__},7200)
            count=len(repo.bars(item['instrument_id'],start,end,limit=1000))
        except COLLECTION_ERRORS as error:
            conn.execute(text("""
                UPDATE quant_equity_backfill_tasks SET status=CASE WHEN bars_observed>0 THEN 'partial' ELSE 'failed' END,
                    error_message=:error,updated_at=CURRENT_TIMESTAMP WHERE id=:id
            """),dict(id=job['id'],error=type(error).__name__))
            return
        # The number of returned bars is evidence, not an expected 24h schedule.
        # The provider may omit inactive minutes; report partial when no bars at all.
        total=job['bars_observed']+count
        status='running' if end<job['end_at'] else 'completed' if total and not funding_error else 'partial'
        conn.execute(text("""
            UPDATE quant_equity_backfill_tasks SET next_at=:next,bars_observed=:total,
                status=:status,error_message=:error,updated_at=CURRENT_TIMESTAMP WHERE id=:id
        """),dict(id=job['id'],next=end,total=total,status=status,error=funding_error))


def _equity_ticker(item):
    underlying=item.get('underlying_id') or ''
    if underlying:
        parts=underlying.split('/')
        if parts[-1]:
            return parts[-1]
    return item.get('venue_symbol') or item.get('instrument_id') or ''


def equity_collection_status(instrument=None,days=7):
    items=instrument_catalog(MARKET,instrument=instrument)['instruments']
    bindings=equity_baseline_bindings()
    catalog=instrument_catalog(MARKET)['instruments'] if instrument else items
    baselines={i['instrument_id']:equity_baseline(i,bindings=bindings,catalog=catalog) for i in items}
    selected_instruments,retention_days=configured_equity_instruments()
    job_instrument=(baselines.get(instrument) or {}).get('instrument_id') if instrument else None
    now=int(time.time())
    cutoff=now//60*60
    start=(cutoff-1)//86400*86400-(days-1)*86400
    repo=EquityRepository()
    kline_daily=list(repo.client.query("""
        SELECT instrument_id,intDiv(toUnixTimestamp(ts),86400)*86400 AS day,
            uniqExact(ts) AS records,max(toUnixTimestamp(ts)) AS latest
        FROM equity_market.market_klines_1m
        WHERE is_closed=1 AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
        GROUP BY instrument_id,day ORDER BY instrument_id,day
    """,parameters={'start':start,'end':cutoff}).named_results())
    flow_daily=list(repo.client.query("""
        SELECT instrument_id,intDiv(toUnixTimestamp(ts),86400)*86400 AS day,
            uniqExact(ts) AS records,max(toUnixTimestamp(ts)) AS latest
        FROM equity_market.market_flow_1m
        WHERE ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
        GROUP BY instrument_id,day ORDER BY instrument_id,day
    """,parameters={'start':start,'end':cutoff}).named_results())

    by_id={}
    for row in kline_daily:
        entry=by_id.setdefault(row['instrument_id'],{'instrument_id':row['instrument_id'],'records':0,'latest':None,'flow_records':0})
        entry['records']+=int(row['records'])
        latest=int(row['latest']) if row['latest'] is not None else None
        if latest is not None and (entry['latest'] is None or latest>entry['latest']):
            entry['latest']=latest
    for row in flow_daily:
        entry=by_id.setdefault(row['instrument_id'],{'instrument_id':row['instrument_id'],'records':0,'latest':None,'flow_records':0})
        entry['flow_records']+=int(row['records'])

    # Build Crypto-identical daily stream coverage summaries for selected US Equity baselines
    item_by_id={i['instrument_id']:i for i in catalog}
    def _build_stream(stream_id, daily_rows):
        per_inst={}
        for inst_id in selected_instruments:
            meta=item_by_id.get(inst_id)
            per_inst[inst_id]={'symbol':_equity_ticker(meta) if meta else inst_id,'instrument_id':inst_id,'latest':None,'records':0,'days':[]}
        for row in daily_rows:
            inst_id=row['instrument_id']
            if selected_instruments and inst_id not in per_inst:
                continue
            meta=item_by_id.get(inst_id)
            item=per_inst.setdefault(inst_id,{'symbol':_equity_ticker(meta) if meta else inst_id,'instrument_id':inst_id,'latest':None,'records':0,'days':[]})
            cnt=int(row['records'])
            lat=int(row['latest']) if row['latest'] is not None else None
            item['records']+=cnt
            if lat is not None and (item['latest'] is None or lat>item['latest']):
                item['latest']=lat
            item['days'].append({'day':int(row['day']),'records':cnt})
        latest_all=max((v['latest'] for v in per_inst.values() if v['latest'] is not None),default=None)
        return {
            'id':stream_id,
            'latest':latest_all,
            'age_seconds':now-latest_all if latest_all is not None else None,
            'records':sum(v['records'] for v in per_inst.values()),
            'symbols':sorted(per_inst.values(),key=lambda x:x['symbol']),
        }

    streams=[_build_stream('klines',kline_daily),_build_stream('flow',flow_daily)]

    with read_engine().connect() as conn:
        jobs=[dict(r) for r in conn.execute(text("""
            SELECT id,instrument_id,start_at,end_at,next_at,status,bars_observed,error_message,
                extract(epoch FROM updated_at)::bigint updated_at
            FROM quant_equity_backfill_tasks
            WHERE (CAST(:id AS text) IS NULL OR instrument_id=:id)
            ORDER BY id DESC LIMIT 30
        """),{'id':job_instrument or instrument}).mappings()]
    from services.collection_jobs import collection_runtime
    from services.canonical_market.realtime_cache import COLLECTION_WORKER_KEY
    return {'market_type':MARKET,'as_of':now,'start':start,'cutoff':cutoff,'days':days,
            'collection_runtime':collection_runtime(MARKET,read_cache(COLLECTION_WORKER_KEY),now),
            'retention_days':retention_days,'selected_instruments':selected_instruments,'streams':streams,
            'worker':read_cache('market:collector:US_EQUITY:worker') or None,
            'catalog':read_cache('market:collector:US_EQUITY:catalog') or None,
            'instruments':[{'instrument':i,'baseline':baselines[i['instrument_id']],
                'coverage':by_id.get((baselines[i['instrument_id']] or {}).get('instrument_id')),
                'collection':read_cache(instrument_cache_key(MARKET,i['instrument_id'],'collection')) or None}
                for i in items],'backfill_tasks':[{**j,'progress':round(100*(j['next_at']-j['start_at'])/(j['end_at']-j['start_at']),2),
                'coverage_confirmed':False} for j in jobs]}
