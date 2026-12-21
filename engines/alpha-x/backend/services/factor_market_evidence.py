"""Historical projections of existing ClickHouse tables. No new minute collector."""
from services.canonical_market.timeframe_aggregation_service import interval_minutes

class HistoricalMarketEvidenceService:
    def __init__(self,repository):self.repository=repository

    def series(self,name,symbol,period,bars):
        if not bars:return [],{'status':'NO_BARS'}
        width=interval_minutes(period) * 60; start=int(bars[0]['timestamp']);end=int(bars[-1]['timestamp'])+width
        if name in {'OI_CHANGE_PCT','FUNDING_RATE'}:
            return self.asset_series(name,symbol,period,bars)
        if name=='DEPTH_RATIO':
            return self.depth_series(symbol,period,bars)
        if name not in {'CVD_RATIO','TAKER_BUY_RATIO'}:
            raise ValueError('HISTORICAL_AVAILABILITY_NOT_PROVEN:'+name)
        groups={int(r['timestamp']):r for r in self.repository.aggregate_flow_range(symbol,period,start,end)}
        points=[];missing=0
        for bar in bars:
            at=int(bar['timestamp']);row=groups.get(at)
            if not row or row['actual_count']!=width//60 or row['valid_count']!=width//60:
                missing+=1;continue
            buy,sell=float(row['buy_volume']),float(row['sell_volume']);total=buy+sell
            if total<=0:missing+=1;continue
            value=(buy-sell)/total if name=='CVD_RATIO' else buy/total
            points.append((at+width,value))
        return points,{'status':'AVAILABLE' if points else 'MISSING_FLOW_HISTORY','expected_buckets':len(bars),'missing_buckets':missing,
            'coverage':(len(bars)-missing)/len(bars),'sources':sorted({src for row in groups.values() for src in row.get('sources', [])}),'aggregation':'SUM_BASE_QUANTITIES',
            'cvd_origin':start,'cvd_definition':'BUCKET_DELTA_OVER_BUCKET_TOTAL_VOLUME' if name=='CVD_RATIO' else None}


    def asset_series(self,name,symbol,period,bars):
        from services.canonical_market.repository import utc_seconds
        width=interval_minutes(period) * 60
        boundaries=sorted({int(b['timestamp']) for b in bars}|{int(b['timestamp'])+width for b in bars})
        from bisect import bisect_right
        records=self.repository.oi_boundary_records(symbol,boundaries)
        indexed={}
        for key in ('open_interest','funding_rate'):
            points=sorted((utc_seconds(r['ts']),float(r[key]),r.get("source")) for r in records if r.get(key) is not None)
            indexed[key]=([p[0] for p in points],points)
        def at(boundary,key):
            times,points=indexed[key];i=bisect_right(times,boundary)-1
            return points[i][1:] if i>=0 and times[i]>=boundary-60 else None
        points=[]
        for bar in bars:
            start=int(bar['timestamp']);end=start+width
            if name=='FUNDING_RATE':
                value=at(end,'funding_rate')
                if value is not None:points.append((end,value[0]*100))
            else:
                begin,finish=at(start,'open_interest'),at(end,'open_interest')
                if begin and finish and begin[1] == finish[1] and begin[0] > 0:
                    points.append((end, (finish[0] / begin[0] - 1) * 100))
        return points,{'status':'COMPLETE' if len(points)==len(bars) else 'OI_HISTORY_GAP','expected_buckets':len(bars),'actual_buckets':len(points),'snapshot_only':True}

    def depth_series(self,symbol,period,bars):
        from services.canonical_market.repository import utc_seconds
        width=interval_minutes(period) * 60;points=[]
        rows=self.repository.recent_records('market_orderbook_1m',symbol,int(bars[0]['timestamp']),int(bars[-1]['timestamp'])+width,limit=1000000)
        by_time={int(utc_seconds(r['ts'])):r for r in rows}
        for bar in bars:
            end=int(bar['timestamp'])+width
            row=by_time.get(end-60)
            if row and utc_seconds(row['last_observed_at'])<end and row.get('sample_count',0)>0 and row.get('ask_depth_avg',0)>0:
                points.append((end,float(row['bid_depth_avg'])/float(row['ask_depth_avg'])))
        return points,{'status':'COMPLETE' if len(points)==len(bars) else 'ORDERBOOK_HISTORY_GAP','expected_buckets':len(bars),'actual_buckets':len(points),'source':'EXISTING_MINUTE_ORDERBOOK'}
