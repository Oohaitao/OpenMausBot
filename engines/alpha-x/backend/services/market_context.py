"""Aligned market facts for Analysis, separate from the internal execution snapshot."""
from datetime import datetime, timezone
import math

from clickhouse_connect.driver.exceptions import ClickHouseError

from services.canonical_market.book_features import realtime_features
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.live_market import orderbook_samples
from services.market_snapshot_factors import valid_bar

ROLES = {'1d':'weekly_context','4h':'daily_context','1h':'hourly_state',
         '15m':'short_term_structure','1m':'immediate_market_state','3m':'short_term_context'}


def number(value, positive=False):
    return isinstance(value,(int,float)) and not isinstance(value,bool) and math.isfinite(value) and (not positive or value>0)


def epoch(value):
    if isinstance(value,datetime):
        return (value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value).timestamp()
    if isinstance(value,str):
        try: return epoch(datetime.fromisoformat(value.replace('Z','+00:00')))
        except ValueError: return None
    return float(value) if number(value) else None


def direction(value, epsilon):
    return 'unknown' if not number(value) else 'flat' if abs(value)<=epsilon else 'up' if value>0 else 'down'


def relation(left,right):
    if 'unknown' in (left,right): return 'unknown'
    if 'flat' in (left,right): return 'flat' if left==right else 'mixed'
    return 'aligned' if left==right else 'divergent'


def minute_coverage(row, expected):
    """Accept bounded gaps without relabelling an incomplete aggregate as complete."""
    actual = row.get('actual_1m_count', row.get('actual_bar_count', expected if row.get('complete') else None))
    declared = row.get('expected_1m_count', row.get('expected_bar_count', expected))
    if not number(actual) or int(actual) != actual or declared != expected or not 0 < actual <= expected:
        return None
    missing = expected-int(actual)
    return missing if missing <= 5 else None


def build_factual_market(repository, symbol, cutoff, config, asset, available_klines, samples):
    cutoff = cutoff.replace(tzinfo=timezone.utc) if cutoff.tzinfo is None else cutoff
    end=cutoff.timestamp()
    windows, warnings, coverage = {}, set(), {}
    boundaries=set()
    for tf in ROLES:
        selection=config['timeframes'].get(tf, {'enabled':False})
        if not selection['enabled']: continue
        width=interval_minutes(tf)*60
        finish=int(end)//width*width
        start=finish-selection['kline_count']*width
        try:
            # Forming bucket can occupy the final result slot; fetch one extra and filter it out.
            cached = available_klines.get(tf)
            rows = cached if cached is not None else repository.aggregate_range(symbol, tf, start, finish, include_forming=True)
        except ClickHouseError:
            rows=[]; warnings.add('kline_source_unavailable')
        bars={int(r['timestamp']):r for r in rows if number(r.get('timestamp')) and r.get('closed')
              and minute_coverage(r,width//60) is not None and start<=r['timestamp']<finish and int(r['timestamp'])%width==0
              and r['timestamp']+width<=end and valid_bar(r)}
        bars=[bars[t] for t in sorted(bars)]
        windows[tf]=(width,start,finish,bars)
        for row in bars:
            boundaries.update((int(row['timestamp']),int(row['timestamp'])+width))
        coverage[tf]={'requested_count':selection['kline_count'],'actual_count':len(bars),
                      'availability':'available' if len(bars)==selection['kline_count'] else 'insufficient'}
        if len(bars)!=selection['kline_count']: warnings.add(f'{tf}_kline_incomplete')
        if any(minute_coverage(r,width//60) for r in bars): warnings.add(f'{tf}_kline_partial')
    # Use a just-before-end target to enforce half-open intervals, including exact boundary observations.
    # Query integer end boundaries too, then exclude end observations when selecting below.
    try: observations=repository.oi_boundary_records(symbol, sorted(boundaries | {int(end)-86400}),60)
    except ClickHouseError: observations=[]; warnings.add('oi_source_unavailable')
    observations=[r for r in observations if epoch(r.get('ts')) is not None and epoch(r['ts'])<=end]
    def observed(at, field='open_interest', exclusive=False):
        rows=[r for r in observations if number(r.get(field)) and
              at-60<=epoch(r['ts']) and (epoch(r['ts'])<at if exclusive else epoch(r['ts'])<=at)]
        return max(rows,key=lambda r:epoch(r['ts']),default={}).get(field)
    timeframes, relationships = {}, {}
    valid_flow, valid_oi, total=0,0,0
    for tf,(width,start,finish,bars) in windows.items():
        try: flows=repository.aggregate_flow_range(symbol,tf,start,finish)
        except ClickHouseError: flows=[]; warnings.add('flow_source_unavailable')
        flow_by_time={int(r['timestamp']):r for r in flows if number(r.get('timestamp'))}
        projected=[]; total_buy=total_sell=0.; oi_start=oi_finish=None
        for row in bars:
            ts=int(row['timestamp']); total+=1
            flow=flow_by_time.get(ts,{})
            buy,sell=flow.get('buy_volume'),flow.get('sell_volume')
            flow_count=flow.get('actual_count')
            complete_flow=(number(flow_count) and int(flow_count)==flow_count and 0 < flow_count <= width//60
                           and width//60-flow_count<=5 and flow.get('valid_count')==flow_count
                           and number(buy) and number(sell) and buy>=0 and sell>=0)
            if complete_flow:
                valid_flow+=1; total_buy+=buy; total_sell+=sell
                if flow_count < width//60: warnings.add('flow_partial')
            else: warnings.add('flow_incomplete')
            initial,final=observed(ts),observed(ts+width,exclusive=True)
            delta=(final-initial)/initial if number(initial,True) and number(final) and final>=0 else None
            if delta is not None: valid_oi+=1
            else: warnings.add('oi_boundary_missing')
            if ts==start: oi_start=initial
            if ts+width==finish: oi_finish=final
            o,h,l,c=(float(row[k]) for k in ('open','high','low','close'))
            projected.append({'ts':ts,'o':o,'h':h,'l':l,'c':c,
                'return_pct':round((c-o)/o,6),'range_pct':round((h-l)/o,6),
                'close_position':round((c-l)/(h-l),6) if h!=l else .5,
                'volume':round(float(row['volume']),4),
                'cvd':round(buy-sell,4) if complete_flow else None,
                'taker_buy_ratio':round(buy/(buy+sell),6) if complete_flow and buy+sell>0 else None,
                'oi_delta_pct':round(delta,6) if delta is not None else None,
                'coverage':{'expected_1m_count':width//60,'missing_1m_count':minute_coverage(row,width//60),
                    'flow_missing_1m_count':width//60-int(flow_count) if complete_flow else None}})
        timeframes[tf]={'role':ROLES[tf],'candles':projected}
        whole=len(bars)==config['timeframes'][tf]['kline_count']
        p=direction((projected[-1]['c']-projected[0]['o'])/projected[0]['o'],.0005) if projected and whole else 'unknown'
        flow_ok=whole and all(b['cvd'] is not None for b in projected)
        cvd=direction((total_buy-total_sell)/(total_buy+total_sell),.05) if flow_ok and total_buy+total_sell>0 else 'unknown'
        oi=direction((oi_finish-oi_start)/oi_start,.0005) if whole and number(oi_start,True) and number(oi_finish) else 'unknown'
        relationships[tf]={'price':p,'cvd':cvd,'oi':oi,'price_vs_cvd':relation(p,cvd),'price_vs_oi':relation(p,oi)}
    asset_ts=epoch(asset.get('ts'))
    if asset_ts is None:
        asset={}; warnings.add('market_state_timestamp_missing')
    elif asset_ts>end:
        asset={}; warnings.add('future_market_state_rejected')
    elif end-asset_ts>180:
        asset={}; warnings.add('market_state_stale')
    mark,oracle=asset.get('mark_price'),asset.get('oracle_price')
    price=mark if number(mark,True) else None
    if price is None:
        # Price reference is independent of opting into raw 1m model input.
        minute_bars = available_klines.get('1m', [])
        latest=max((r for r in minute_bars if number(r.get('timestamp')) and r.get('closed')
            and r.get('complete') and valid_bar(r) and 0<=end-r['timestamp']-60<=180),
            key=lambda r:r['timestamp'],default=None)
        if latest:
            price=latest['close']; warnings.add('reference_price_closed_1m')
    funding=asset.get('funding_rate') if number(asset.get('funding_rate')) else None
    previous_funding=observed(int(end)-86400,'funding_rate')
    realtime=realtime_features(samples,end)
    if realtime['spread_bps'] is None: warnings.add('orderbook_features_unavailable')
    elif any(v is None for v in realtime.values()): warnings.add('orderbook_history_insufficient')
    warnings.add('normalized_events_unavailable')
    if price is None: warnings.add('reference_price_unavailable')
    requested=sum(s['kline_count'] for s in config['timeframes'].values() if s['enabled'])
    kline_score=total/requested if requested else 0
    components={'kline':round(kline_score,4),'flow':round(valid_flow/total,4) if total else 0,
                'oi':round(valid_oi/total,4) if total else 0,
                'orderbook':round(sum(v is not None for v in realtime.values())/len(realtime),4),'events':0}
    score=round(.55*components['kline']+.25*components['flow']+.1*components['oi'],4)
    # Missing historical context limits confidence, not the ability to analyse
    # available facts. Execution still uses the independent deterministic gate.
    allowed=price is not None
    return {'schema_version':'market_context_v1','symbol':symbol,'market_source':getattr(repository,'source','hyperliquid'),
        'cutoff_timestamp':cutoff.isoformat(),'generated_at':datetime.now(timezone.utc).isoformat(),
        'market':{'price':price,'mark':mark if number(mark,True) else None,
            'oracle':oracle if number(oracle,True) else None,
            'open_interest':asset.get('open_interest') if number(asset.get('open_interest')) else None,
            'funding':funding,'funding_change_24h':round(funding-previous_funding,8) if funding is not None and previous_funding is not None else None,
            'basis_bps':round((mark-oracle)/oracle*10000,4) if number(mark,True) and number(oracle,True) else None},
        'timeframes':timeframes,'relationships':relationships,
        'realtime':realtime,
        'events':[],'data_quality':{'score':score,'analysis_allowed':allowed,'warnings':sorted(warnings),'components':components},
        '_availability':coverage}


PUBLIC_PROFILE = {'1d': 7, '4h': 6, '1h': 1, '15m': 2, '3m': 3}


def market_context(symbol, source, end_time=None):
    now = datetime.now(timezone.utc)
    cutoff = now if end_time is None else datetime.fromtimestamp(min(end_time, now.timestamp()), timezone.utc)
    at = cutoff.timestamp()
    closed_end = int(at) // 60 * 60
    repository = MarketDataRepository(source=source)
    assets = repository.recent_records('market_asset_metrics', symbol, at - 180, at, limit=1)
    minute = repository.aggregate_range(symbol, '1m', closed_end - 180, closed_end)
    config = {'timeframes': {period: {'enabled': True, 'kline_count': count} for period, count in PUBLIC_PROFILE.items()}}
    samples = orderbook_samples(symbol, source) if end_time is None else []
    context = build_factual_market(repository, symbol, cutoff, config, assets[0] if assets else {}, {'1m': minute}, samples)
    return {**context, 'environment': 'mainnet'}
