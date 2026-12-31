"""Restricted historical reader. Only a registered development slice or the calibration book is addressable."""
from collections import defaultdict
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import statistics
import sys

from inventory import query, get_clickhouse_client
from services.canonical_market.repository import book_issue, metric_times_match

base = Path(__file__).resolve().parent
sys.path.insert(0, str(base.parent/"p3"))
from market import aggregate, minute_rows

seal = '5f12267b9d54800cea878237d06fc1232b55449699d71eb859603831fc8b5018'
raw = (base/'partition.json').read_bytes()
if hashlib.sha256(raw).hexdigest()!=seal:
    raise ValueError('changed partition')
parts = json.loads(raw)


def stamp(s):
    return int(datetime.fromisoformat(s.replace('Z','+00:00')).timestamp())


def percentile(xs, p):
    return round(sorted(xs)[max(0,math.ceil(p*len(xs))-1)],6) if xs else None


def book(db, start, end, cutoff, archive=False):
    t='market_orderbook_1m'+('_before_30d_20261221' if archive else '')
    rows=query(db, f"""SELECT toUnixTimestamp(ts), toUnixTimestamp64Milli(last_observed_at),
        toUnixTimestamp64Milli(ingested_at),sample_count,best_bid_avg,best_ask_avg,bid_depth_avg,ask_depth_avg,
        version FROM {t} FINAL WHERE symbol='BTC' AND source='binance' AND ts>=fromUnixTimestamp({start})
        AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
    return {s:(bid,ask,bd,ad,(recv-seen),n, max(recv,(ver+999999)//1000000))
            for s,seen,recv,n,bid,ask,bd,ad,ver in rows if not book_issue(s*1000,seen,recv,n)
            and max(seen,recv)<=cutoff*1000 and 0<ver<=cutoff*10**9
            and all(math.isfinite(v) for v in [bid,ask,bd,ad]) and 0<bid<=ask and min(bd,ad)>0}


def calibration(db):
    a,b=map(stamp,parts['friction'])
    ticks=book(db,a,b,b-1,True)
    mids={s:(v[0]+v[1])/2 for s,v in ticks.items()}
    # Only previously visible consecutive snapshots. One-minute mid movement is a delay stress proxy,
    # never a measured execution cost. Relative depth is a liquidity label, not executable size.
    pairs=[]
    for s,(bid,ask,bd,ad,delay,n,seen) in ticks.items():
        if (s+60 not in mids or seen>(s+60)*1000 or ticks[s+60][-1]>(s+120)*1000 or
                not all(j in mids and ticks[j][-1]<=(s+60)*1000 for j in range(s-15*60,s,60))):
            continue
        rv=math.sqrt(sum((mids[j]/mids[j-60]-1)**2 for j in range(s-14*60,s+1,60)))*10000
        depth=min(bd,ad)
        pairs.append((rv,depth,(ask-bid)/mids[s]*10000,abs(mids[s+60]/mids[s]-1)*10000,delay,n))
    if len(pairs)<100:
        raise ValueError('insufficient contiguous book calibration')
    medvol=statistics.median(x[0] for x in pairs)
    meddepth=statistics.median(x[1] for x in pairs)
    groups=defaultdict(list)
    for rv,depth,spread,move,delay,n in pairs:
        name=('volatile' if rv>=medvol else 'quiet')+('_deep' if depth>=meddepth else '_thin')
        for k in [name,'all']:
            groups[k].append((spread,move,delay,n))
    def metrics(group):
        spread,move,delay,n=map(list,zip(*group))
        return dict(samples=len(group),spreadBpsP50=percentile(spread,.5),spreadBpsP95=percentile(spread,.95),
                    midMoveBpsP50=percentile(move,.5),midMoveBpsP90=percentile(move,.90),
                    midMoveBpsP95=percentile(move,.95),receiptDelayMsP50=percentile(delay,.5),
                    receiptDelayMsP95=percentile(delay,.95),singleQuotes=n.count(1))
    return dict(validBookMinutes=len(ticks),past15mRmsBpsMedian=round(medvol,6),
                minDepthMedian=meddepth,groups={k:metrics(v) for k,v in sorted(groups.items())})


def bounds(window, step):
    selected=next((w for w in parts['development'] if w['id']==window),None)
    if selected is None or type(step) is not int or step not in (0,1,2,3):
        raise ValueError('outside development')
    close=stamp(selected['close'])+900*step
    start=close-27000
    cutoff=close+60
    if start<stamp(selected['start']) or cutoff>stamp(selected['end']):
        raise ValueError('invalid cadence')
    return start,close,cutoff


def derivatives(db, start, end, cutoff):
    rows=query(db, f"""SELECT toUnixTimestamp64Milli(ts),toUnixTimestamp64Milli(ingested_at),
        open_interest,funding_rate,mark_price,version FROM market_asset_metrics FINAL
        WHERE symbol='BTC' AND source='binance' AND ts>=fromUnixTimestamp({start})
        AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
    seen={}
    for t,u,oi,rate,mark,ver in rows:
        if not metric_times_match(t,u) or max(t,u)>cutoff*1000 or not 0<ver<=cutoff*10**9:
            continue
        if not all(v is not None and math.isfinite(v) for v in (oi,rate,mark)) or min(oi,mark)<=0:
            continue
        seen[t//60000*60]=dict(t=t//1000,available=(max(t,u,(ver+999999)//1000000)+999)//1000,
                                oi=oi,fundingIndicative=rate,mark=mark)
    # Never substitute a missing close-minute derivative sample.
    return [seen.get(t-60) for t in range(end-5*900,end+1,900)]


def slice_at(db, window, step):
    start,close,cutoff=bounds(window,step)
    result=aggregate(db,start,close,cutoff)
    if any(x['close_at']>close or max(x['available_at'],x['flow_available_at'])>cutoff for x in result['bars']):
        raise ValueError('visibility')
    ticks=book(db,close-900,close,cutoff)
    summary=ticks.get(close-60)
    if summary:
        bid,ask,bd,ad,_,n,u=summary
        summary=dict(minute=close-60,visible=(u+999)//1000,bid=bid,ask=ask,
                     depthImbalance=(bd-ad)/(bd+ad),samples=n)
    candles=minute_rows(db,'klines',close-900,close,cutoff)
    # Used by the evaluator only. No unfinished minute, fill, capital or venue call.
    minute_path=[dict(start=x[0]//1000,high=x[4],low=x[5],close=x[6],
                 visible=max(x[1],(int(x[2])+999999)//1000000),book=ticks.get(x[0]//1000)) for x in candles]
    return dict(**result,cutoff=cutoff,book=summary,metrics=derivatives(db,start,close,cutoff),minutesPath=minute_path)


if __name__=='__main__':
    if sys.argv[1:]==['calibration']:
        data=calibration(get_clickhouse_client())
    else:
        tag,step=sys.argv[1:]
        bounds(tag,int(step))
        data=slice_at(get_clickhouse_client(),tag,int(step))
    print(json.dumps(data,allow_nan=False,separators=(',',':')))
