"""Aligned market facts for Analysis, separate from the internal execution snapshot."""
from datetime import datetime, timezone
import math
import json
import os
from dataclasses import dataclass
from typing import Literal
from pydantic import BaseModel,ConfigDict,Field

from clickhouse_connect.driver.exceptions import ClickHouseError

from services.canonical_market.book_features import realtime_features
from services.canonical_market.repository import MarketDataRepository, metric_clock_ok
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
        latest=max(rows,key=lambda r:epoch(r['ts']),default=None)
        if latest and (not metric_clock_ok(latest) or epoch(latest['ingested_at']) > end):
            warnings.add('oi_clock_unverified')
            return None
        return latest.get(field) if latest else None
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
    elif not metric_clock_ok(asset) or epoch(asset['ingested_at']) > end:
        asset={}; warnings.add('oi_clock_unverified')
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
    source = getattr(repository, 'source', 'hyperliquid')
    product = {'instrument_type': 'PERPETUAL', 'venue_symbol': symbol + 'USDT', 'quote_currency': 'USDT',
               'units': {'volume': symbol, 'price': 'USDT', 'spread_bps': 'bp', 'sample_age_ms': 'ms',
                         'funding': 'ratio', 'return_pct': 'ratio', 'range_pct': 'ratio'}} if source == 'binance' else {}
    return {'schema_version':'market_context_v1','symbol':symbol,'market_source':source,**product,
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


@dataclass(frozen=True)
class LiquidationSettings:
    enabled: bool = True
    stale_factor: float = 2
    stale_min_seconds: int = 600

    def __post_init__(self):
        import math
        if not math.isfinite(self.stale_factor) or self.stale_factor <= 0 or self.stale_min_seconds < 0:
            raise ValueError('invalid liquidation freshness settings')

    @classmethod
    def from_env(cls):
        return cls(os.getenv('LIQUIDATION_ENABLED', 'true').lower() in {'true','1','yes','on'},
            float(os.getenv('LIQUIDATION_STALE_FACTOR','2')),
            int(os.getenv('LIQUIDATION_STALE_MIN_SECONDS','600')))


class LiquidationSnapshotRepository:
    def __init__(self, client=None): self._client=client

    def find_latest_valid(self, symbol, cutoff):
        from database.clickhouse_connection import get_clickhouse_client
        client=self._client if self._client is not None else get_clickhouse_client()
        # created_at additionally excludes data not yet ingested at a historical cutoff.
        rows=client.query("""SELECT * FROM market_liquidation_snapshot
            WHERE symbol = {symbol:String} AND quality_status = 'VALID'
            AND snapshot_time <= {cutoff:DateTime64(3, 'UTC')}
            AND created_at <= {cutoff:DateTime64(3, 'UTC')}
            ORDER BY snapshot_time DESC, snapshot_key DESC LIMIT 1""",
            parameters={'symbol':symbol,'cutoff':utc(cutoff)}).named_results()
        return next(iter(rows),None)


class LiquidationContext(BaseModel):
    model_config=ConfigDict(extra='ignore',allow_inf_nan=False)
    symbol: str
    snapshot_time: datetime
    created_at: datetime
    snapshot_key: int | str
    capture_interval_seconds: int = Field(gt=0)
    current_price: float = Field(gt=0)
    nearest_below_10: list[tuple[float,float,float]] = Field(max_length=10)
    nearest_above_10: list[tuple[float,float,float]] = Field(max_length=10)
    below_1pct_total: float = Field(ge=0)
    above_1pct_total: float = Field(ge=0)
    below_2pct_total: float = Field(ge=0)
    above_2pct_total: float = Field(ge=0)
    major_below_price: float | None = Field(gt=0)
    major_below_value: float | None = Field(ge=0)
    major_below_distance_pct: float | None = Field(ge=0)
    major_above_price: float | None = Field(gt=0)
    major_above_value: float | None = Field(ge=0)
    major_above_distance_pct: float | None = Field(ge=0)
    long_liquidation_24h: float | None = Field(ge=0)
    short_liquidation_24h: float | None = Field(ge=0)
    total_liquidation_24h: float | None = Field(ge=0)
    imbalance_1pct: float | None = Field(ge=-1,le=1)
    imbalance_2pct: float | None = Field(ge=-1,le=1)
    source: str = Field(max_length=120)
    source_window: str = Field(max_length=120)
    exchange_count: int = Field(ge=0)
    quality_status: Literal['VALID']


def utc(value):
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


class LiquidationContextLoader:
    def __init__(self, repository=None, settings=None):
        self.repository=repository if repository is not None else LiquidationSnapshotRepository()
        self.settings=settings if settings is not None else LiquidationSettings.from_env()

    def load(self, symbol, cutoff):
        if not self.settings.enabled: return {'available':False,'reason':'liquidation_globally_disabled'}
        try: row=self.repository.find_latest_valid(symbol,utc(cutoff))
        except (ClickHouseError,OSError): return {'available':False,'reason':'liquidation_storage_unavailable'}
        if row is None: return {'available':False,'reason':'no_valid_liquidation_snapshot'}
        try:
            row=dict(row)
            for key in ('nearest_below_10','nearest_above_10'):
                if isinstance(row.get(key),str): row[key]=json.loads(row[key])
            parsed=LiquidationContext.model_validate(row)
            age=(utc(cutoff)-utc(parsed.snapshot_time)).total_seconds()
            if parsed.symbol!=symbol or age<0 or utc(parsed.created_at)>utc(cutoff):
                raise ValueError('liquidation_cutoff_or_symbol_mismatch')
            for side in ('below','above'):
                for price,value,distance in getattr(parsed,f'nearest_{side}_10'):
                    if price<=0 or value<0 or distance<0: raise ValueError('invalid liquidation level')
                    if (side=='below' and price>parsed.current_price) or (side=='above' and price<parsed.current_price):
                        raise ValueError('invalid liquidation level side')
            data=parsed.model_dump(mode='json')
            data['snapshot_time']=utc(parsed.snapshot_time).isoformat()
            data['created_at']=utc(parsed.created_at).isoformat()
            for side in ('below','above'):
                data[f'major_{side}']={k:data.pop(f'major_{side}_{k}') for k in ('price','value','distance_pct')}
            threshold=max(self.settings.stale_factor*parsed.capture_interval_seconds,self.settings.stale_min_seconds)
            freshness={'age_seconds':age,'status':'FRESH' if age<=threshold else 'STALE','threshold_seconds':threshold}
            if age>threshold:
                return {key:data[key] for key in ('symbol','source','source_window','snapshot_time','created_at','snapshot_key')} | {
                    'available':False,'reason':'liquidation_stale','freshness':freshness}
            return {**data,'available':True,'freshness':freshness}
        except (ValueError,TypeError,KeyError):
            return {'available':False,'reason':'invalid_liquidation_snapshot'}
