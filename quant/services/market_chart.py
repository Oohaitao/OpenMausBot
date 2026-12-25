"""Closed candles and aligned indicators from the OpenMausBot Quant canonical market store."""
import math
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from datetime import timezone
from services.canonical_market.repository import MarketDataRepository, utc_seconds
from services.canonical_market.timeframe_aggregation_service import aggregate_minutes, interval_minutes
from services.technical_indicators import calculate_indicators


CHART_PERIODS = ('1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d')


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def recent_large_orders(source, symbol, cutoff):
    end = cutoff * 1000 // 15_000 * 15_000
    start = end - 900_000
    with read_engine().connect() as connection:
        row = connection.execute(text('''
            SELECT COUNT(*) AS observed_buckets, MAX(timestamp) AS latest,
                   SUM(large_buy_notional) AS buy_notional, SUM(large_sell_notional) AS sell_notional,
                   SUM(large_buy_count) AS buy_count, SUM(large_sell_count) AS sell_count
            FROM market_trades_aggregated
            WHERE exchange = :source AND symbol = :symbol AND timestamp > :start AND timestamp <= :end
        '''), {'source': source, 'symbol': symbol, 'start': start, 'end': end}).mappings().one()
    if not row['observed_buckets']:
        return None
    return {'start': start // 1000, 'end': end // 1000, 'latest': row['latest'] // 1000,
            'observed_buckets': row['observed_buckets'], 'buy_notional': float(row['buy_notional']),
            'sell_notional': float(row['sell_notional']), 'buy_count': row['buy_count'], 'sell_count': row['sell_count']}


def market_news(connection,symbol,start,cutoff,limit=100):
    """Publication and ingestion must both precede the chosen cutoff."""
    rows=connection.execute(text("""
        SELECT id,title,source_domain,source_url,published_at,fetched_at
        FROM news_articles WHERE published_at>=to_timestamp(:start) AT TIME ZONE 'UTC'
          AND published_at<=to_timestamp(:cutoff) AT TIME ZONE 'UTC'
          AND fetched_at<=to_timestamp(:cutoff) AT TIME ZONE 'UTC'
          AND (POSITION(:symbol_key IN symbols)>0 OR POSITION('"_MACRO"' IN symbols)>0)
        ORDER BY published_at DESC,id DESC LIMIT :limit
    """),{'symbol_key':f'"{symbol}"','start':start,'cutoff':cutoff,'limit':limit}).mappings()
    return [{**row,'published_at':int(row['published_at'].replace(tzinfo=row['published_at'].tzinfo or timezone.utc).timestamp()),
             'fetched_at':int(row['fetched_at'].replace(tzinfo=row['fetched_at'].tzinfo or timezone.utc).timestamp())}
            for row in rows]


def flow_summaries(connection,repository,symbols,cutoff):
    start=cutoff-14400
    rows=connection.execute(text("""
        SELECT symbol,max(timestamp) AS latest_trade_timestamp,count(*) AS observed_buckets,
          sum(taker_buy_notional) AS total_buy_notional,sum(taker_sell_notional) AS total_sell_notional,
          sum(large_buy_notional) AS total_large_buy_notional,sum(large_sell_notional) AS total_large_sell_notional,
          sum(large_buy_count) AS large_buy_count,sum(large_sell_count) AS large_sell_count
        FROM market_trades_aggregated WHERE exchange=:source AND symbol=ANY(:symbols)
          AND timestamp>:start AND timestamp<=:end GROUP BY symbol
    """),{'source':repository.source,'symbols':symbols,'start':start*1000,'end':cutoff*1000}).mappings().all()
    try:
        assets=repository.client.query("""
            SELECT symbol,count(open_interest) AS oi_count,uniqExact(source) AS source_count,
              argMin(open_interest,ts) AS first_oi,argMax(open_interest,ts) AS last_oi,
              argMax(funding_rate,ts) AS funding_rate
            FROM market_asset_metrics FINAL
            WHERE symbol IN {symbols:Array(String)}
              AND ts>=fromUnixTimestamp({start:Int64}) AND ts<=fromUnixTimestamp({end:Int64})
            GROUP BY symbol
        """,parameters={'symbols':symbols,'start':start,'end':cutoff}).named_results()
        metrics={row['symbol']:row for row in assets}
    except ClickHouseError:
        metrics={}
    indexed={row['symbol']:row for row in rows}
    result=[]
    for symbol in symbols:
        row=indexed.get(symbol)
        item={'symbol':symbol,'observed_buckets':0,'latest_trade_timestamp':None,
              'total_buy_notional':None,'total_sell_notional':None,'net_inflow':None,
              'large_order_net':None,'retail_net':None,'buy_ratio':None,
              'large_buy_count':None,'large_sell_count':None,'open_interest_change_pct':None,'funding_rate_pct':None}
        if row:
            item.update({k:float(v) if k.endswith('notional') and v is not None else v for k,v in row.items()})
            buy,sell=item['total_buy_notional'],item['total_sell_notional']
            large_buy,large_sell=item['total_large_buy_notional'],item['total_large_sell_notional']
            item.update(large_buy_count=int(row['large_buy_count']),large_sell_count=int(row['large_sell_count']),
                        net_inflow=buy-sell,large_order_net=large_buy-large_sell,
                        retail_net=buy-sell-large_buy+large_sell,buy_ratio=buy/(buy+sell) if buy+sell else None,
                        latest_trade_timestamp=row['latest_trade_timestamp']//1000)
        asset=metrics.get(symbol,{})
        first,last=asset.get('first_oi'),asset.get('last_oi')
        if asset.get('source_count',1)==1 and asset.get('oi_count',0)>=2 and finite(first) and first>0 and finite(last):
            item['open_interest_change_pct']=(last/first-1)*100
        if finite(asset.get('funding_rate')):
            item['funding_rate_pct']=asset['funding_rate']*100
        result.append(item)
    return result


def market_intelligence(symbol,period,source,end_time=None,symbols=None):
    now=int(time.time())
    cutoff=min(end_time,now) if end_time is not None else now
    width=interval_minutes(period)*60
    end=cutoff//width*width
    start=max(0,end-min(width*500,30*86400))
    symbols=list(dict.fromkeys([symbol,*(symbols or [])]))
    repository=MarketDataRepository(source=source)
    with read_engine().connect() as connection:
        zones=connection.execute(text("""
            SELECT ((timestamp-1)/:width)*:width AS bucket,
                sum(large_buy_notional) AS buy_notional,sum(large_sell_notional) AS sell_notional,
                sum(large_buy_count) AS buy_count,sum(large_sell_count) AS sell_count,
                count(*) AS observed_buckets
            FROM market_trades_aggregated WHERE exchange=:source AND symbol=:symbol
              AND timestamp>:start AND timestamp<=:end
            GROUP BY 1 ORDER BY 1
        """),{'width':width*1000,'start':start*1000,'end':end*1000,'source':source,'symbol':symbol}).mappings().all()
        news_by_id={}
        for selected in symbols:
            for item in market_news(connection,selected,min(start,cutoff-14400),cutoff):
                news_by_id[item['id']]=item
        news=sorted(news_by_id.values(),key=lambda item:(item['published_at'],item['id']),reverse=True)[:100]
        summaries=flow_summaries(connection,repository,symbols,cutoff)
    return {'symbol':symbol,'source':source,'period':period,'cutoff':cutoff,
        'window_start':start,'window_end':end,'summaries':summaries,'analysis_window':'4h',
        'zones':[{**row,'bucket':int(row['bucket'])//1000,'buy_notional':float(row['buy_notional']),
                   'sell_notional':float(row['sell_notional']),'buy_count':int(row['buy_count']),
                   'sell_count':int(row['sell_count'])} for row in zones],
        'news':news,'news_basis':'PUBLISHED_AND_INGESTED_BY_CUTOFF_CURRENT_SYMBOL_LABELS'}


def chart_workspace(symbol: str, period: str, source: str, end_time: int | None = None):
    """Read the existing mainnet minute store, including its last available history.

    Never backfill or submit orders from a chart request. Historical charts expose
    their actual cutoff so they cannot be mistaken for a live candle stream.
    """
    if period not in CHART_PERIODS:
        raise HTTPException(400, 'Unsupported chart timeframe')
    if end_time is not None and end_time <= 0:
        raise HTTPException(400, 'Invalid chart cutoff')

    repository = MarketDataRepository(source=source)
    now = int(time.time())
    latest_end = repository.latest_closed_end(symbol, now)
    latest = latest_end - 60 if latest_end is not None else None
    observed_cutoff = min(end_time, now) if end_time is not None else now
    cutoff = observed_cutoff
    if end_time is None and latest_end is not None:
        cutoff = min(cutoff, latest_end)
    width = interval_minutes(period) * 60
    window_start = cutoff - min(width * 501, 30 * 86400)
    rows = repository.read_1m(symbol, window_start, cutoff)
    bars = [bar for bar in aggregate_minutes(rows, period, cutoff) if bar['complete'] and bar['closed']][-500:]
    # Indicators are aligned to these exact complete bars, not an independently
    # filtered array. Warmup values are omitted by the chart renderer.
    names = ['EMA7', 'EMA25', 'EMA99', 'BOLL', 'RSI14', 'MACD', 'ATR14']
    technical = {}
    # Reset each indicator at a real gap; missing minutes never become a
    # synthetic contiguous price history or zero-valued warmup samples.
    segments = []
    for bar in bars:
        if not segments or bar['timestamp']-segments[-1][-1]['timestamp'] != width:
            segments.append([])
        segments[-1].append(bar)
    for segment in segments:
        result = calculate_indicators(segment, names)
        for name in names:
            value = result.get(name)
            fields = {'upper', 'middle', 'lower'} if name == 'BOLL' else {'macd', 'signal', 'histogram'} if name == 'MACD' else None
            if fields:
                output = technical.setdefault(name, {field: [] for field in fields})
                for field in fields:
                    values = (value or {}).get(field) or [None]*len(segment)
                    warmup = 19 if name == 'BOLL' else 33
                    output[field].extend([v if idx >= warmup and finite(v) else None for idx, v in enumerate(values)])
            else:
                warmup = int(name[3:])-1 if name.startswith('EMA') else 14
                technical.setdefault(name, []).extend([v if idx >= warmup and finite(v) else None for idx, v in enumerate(value or [None]*len(segment))])
    flow = repository.recent_records('market_flow_1m', symbol, window_start, cutoff, limit=50000)
    buckets = {}
    for row in flow:
        ts = int(utc_seconds(row['ts']))
        buckets.setdefault(ts//width*width, {})[ts//60] = row
    cvd, cumulative = [], 0.
    for ts, minutes in sorted(buckets.items()):
        if ts+width > cutoff or len(minutes) != width//60:
            continue
        pairs=[(r.get('taker_buy_notional'),r.get('taker_sell_notional')) for r in minutes.values()]
        if not all(finite(buy) and finite(sell) and buy>=0 and sell>=0 for buy,sell in pairs):
            continue
        cumulative += sum(buy-sell for buy,sell in pairs)
        cvd.append({'time': ts, 'value': cumulative})
    # Independent database observations for the live dashboard; no model output
    # or frozen decision snapshot is used as a substitute for current metrics.
    metrics = {'source': bars[-1].get('source',repository.source) if bars else None, 'as_of': observed_cutoff, 'cvd': None, 'openInterest': None, 'funding': None,
               'markPrice': None, 'oraclePrice': None,
               'taker_buy_notional': None, 'taker_sell_notional': None, 'orderbook': None, 'large_orders': None,
               'cvd_observed_at': None, 'asset_observed_at': None, 'cvd_history': [], 'oi_history': []}
    for ts, minutes in sorted(buckets.items()):
        if ts+width > cutoff or len(minutes) != width//60:
            continue
        values = [(r.get('taker_buy_notional'), r.get('taker_sell_notional')) for r in minutes.values()]
        if not all(finite(buy) and finite(sell) and buy >= 0 and sell >= 0 for buy, sell in values):
            continue
        metrics['cvd_history'].append({'time':ts,'value':sum(buy-sell for buy,sell in values)})
    metrics['cvd_history'] = metrics['cvd_history'][-16:]
    current_bucket = cutoff//width*width-width
    current_flow = next((r for r in metrics['cvd_history'] if r['time']==current_bucket), None)
    if current_flow:
        scoped = buckets[current_bucket].values()
        metrics.update(cvd_sources=sorted({row['source'] for row in scoped}), cvd=current_flow['value'], cvd_observed_at=current_bucket + width,
                       taker_buy_notional=sum(row['taker_buy_notional'] for row in scoped),
                       taker_sell_notional=sum(row['taker_sell_notional'] for row in scoped))
    try:
        assets = repository.recent_records('market_asset_metrics',symbol,observed_cutoff-900,observed_cutoff,limit=1000)
        assets = [r for r in assets if observed_cutoff-900 <= utc_seconds(r['ts']) < observed_cutoff]
        assets.sort(key=lambda row:utc_seconds(row['ts']))
        metrics['oi_history'] = [{'time':utc_seconds(r['ts']),'value':r['open_interest'],'source':r['source']}
                                 for r in assets if finite(r.get('open_interest'))][-16:]
        asset = assets[-1] if assets else None
        if asset and observed_cutoff-utc_seconds(asset['ts']) <= 300:
            metrics.update(asset_source=asset['source'],asset_observed_at=utc_seconds(asset['ts']),
                openInterest=asset.get('open_interest') if finite(asset.get('open_interest')) else None,
                funding=asset.get('funding_rate') if finite(asset.get('funding_rate')) else None,
                markPrice=asset.get('mark_price') if finite(asset.get('mark_price')) else None,
                oraclePrice=asset.get('oracle_price') if finite(asset.get('oracle_price')) else None)
    except ClickHouseError:
        metrics['asset_status'] = 'unavailable'
    try:
        books = repository.recent_records('market_orderbook_1m', symbol, observed_cutoff - 300, observed_cutoff, limit=6)
        book = next((row for row in books if row['sample_count'] > 0
                     and utc_seconds(row['ts']) + 60 <= observed_cutoff
                     and utc_seconds(row['last_observed_at']) <= observed_cutoff), None)
        if book:
            metrics['orderbook'] = {
                'source':book['source'], 'observed_at': utc_seconds(book['last_observed_at']), 'sample_count': book['sample_count'],
                **{key: book[key] if finite(book[key]) else None for key in
                   ('best_bid_avg', 'best_ask_avg', 'spread_avg', 'bid_depth_avg', 'ask_depth_avg', 'imbalance_avg')},
            }
    except ClickHouseError:
        metrics['orderbook_status'] = 'unavailable'
    try:
        metrics['large_orders'] = recent_large_orders(repository.source, symbol, observed_cutoff)
    except (KeyError, SQLAlchemyError):
        metrics['large_orders_status'] = 'unavailable'
    day_end = observed_cutoff // 60 * 60
    day = repository.read_1m(symbol, day_end - 86400, day_end)
    day_complete = len(day) == 1440
    return {'symbol': symbol, 'market': repository.source, 'environment': 'mainnet',
            'period': period, 'klines': bars, 'indicators': technical, 'cvd': cvd, 'market_metrics': metrics,
            'cutoff': cutoff, 'latest_stored_at': latest or None,
            'stale': latest_end is None or now - latest_end > 120,
            'high24h': max(r['high'] for r in day) if day_complete else None,
            'low24h': min(r['low'] for r in day) if day_complete else None}
