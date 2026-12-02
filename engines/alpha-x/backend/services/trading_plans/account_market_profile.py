"""Saved factual account profile and model-facing projection of the native market facts."""
import json
from copy import deepcopy

from sqlalchemy import text

from services.evidence_hash import digest

TIMEFRAMES=('1d','4h','1h','15m','3m','1m')
COUNTS={1,2,3,5,6,7,10,20,30,50,100,150,200}
BAR_FIELDS={'kline.open':('o',),'kline.close':('c',),'kline.high_low':('h','l'),
    'kline.volume':('volume',),'bar.features':('return_pct','range_pct','close_position'),
    'flow.cvd':('cvd',),'flow.taker':('taker_buy_ratio',),'derivatives.oi':('oi_delta_pct',)}
MARKET_FIELDS={'price.last':('price',),'price.mark':('mark',),'price.oracle':('oracle',),
    'derivatives.oi':('open_interest',),'derivatives.funding':('funding','funding_change_24h')}
SUPPORTED=set(BAR_FIELDS)|set(MARKET_FIELDS)|{'relationships','orderbook.spread','orderbook.imbalance','events'}


def account_profile(connection,account):
    key=f'market_context.{account}.FACTOR_DRIVEN'
    rows=connection.execute(text("""
        SELECT key,value FROM system_configs WHERE key=:key OR key LIKE :prefix ORDER BY key
    """),{'key':key,'prefix':key+'.%'}).all()
    if any(row.key!=key for row in rows):
        # The Bot chooses an actual model instance. Never apply a different
        # legacy model's profile in its place.
        raise ValueError('CYCLE_MODEL_MARKET_PROFILE_MAPPING_REQUIRED')
    if not rows:
        return None
    profile=json.loads(rows[0].value)
    revision=profile.pop('revision',None)
    if type(revision) is not int or revision<1 or profile.get('schema_version')!='market_context_config_v2':
        raise ValueError('CYCLE_MARKET_PROFILE_VERSION_UNSUPPORTED')
    timeframes=profile.get('timeframes',{})
    if (set(timeframes)!=set(TIMEFRAMES) or not any(value.get('enabled') for value in timeframes.values())
            or any(type(value.get('enabled')) is not bool or type(value.get('kline_count')) is not int
                   or value['kline_count'] not in COUNTS for value in timeframes.values())):
        raise ValueError('CYCLE_MARKET_PROFILE_TIMEFRAMES_INVALID')
    points=profile.get('data_points')
    if not isinstance(points,list) or not points or not all(isinstance(point,str) for point in points):
        raise ValueError('CYCLE_MARKET_PROFILE_POINTS_INVALID')
    if profile.get('evidence',{}).get('enabled') is not False:
        raise ValueError('CYCLE_MARKET_PROFILE_EVIDENCE_UNSUPPORTED')
    return {'revision':revision,'config':profile,'hash':digest(profile),'source':'saved'}


def project_market(market):
    selection=market.get('context_selection')
    if not selection:
        return market
    config=selection['config']
    points=set(config['data_points'])
    data=deepcopy(market['market_context'])
    data.pop('_availability',None)
    fields={'ts'}|{field for point,keys in BAR_FIELDS.items() if point in points for field in keys}
    for timeframe,values in list(data['timeframes'].items()):
        tf=config['timeframes'][timeframe]
        if not tf['enabled']:
            del data['timeframes'][timeframe]
            data['relationships'].pop(timeframe,None)
            continue
        bars=values['candles'][-tf['kline_count']:]
        values['gaps']=[{'timestamp':bar['ts'],
            'missing_kline_minutes':bar['coverage']['missing_1m_count'],
            **({'missing_flow_minutes':bar['coverage']['flow_missing_1m_count']} if points&{'flow.cvd','flow.taker'} else {})}
            for bar in bars if bar['coverage']['missing_1m_count'] or (
                points&{'flow.cvd','flow.taker'} and bar['coverage']['flow_missing_1m_count']!=0)]
        values['candles']=[{key:bar.get(key) for key in sorted(fields)} for bar in bars]
    selected={field for point,keys in MARKET_FIELDS.items() if point in points for field in keys}
    if {'price.mark','price.oracle'}<=points:
        selected.add('basis_bps')
    data['market']={key:value for key,value in data['market'].items() if key in selected}
    if 'relationships' not in points:
        data.pop('relationships')
    else:
        for values in data['relationships'].values():
            if not {'kline.open','kline.close'}<=points:
                values['price']=values['price_vs_cvd']=values['price_vs_oi']='unknown'
            if not {'flow.cvd','flow.taker'}<=points:
                values['cvd']=values['price_vs_cvd']='unknown'
            if 'derivatives.oi' not in points:
                values['oi']=values['price_vs_oi']='unknown'
    if not points&{'orderbook.spread','orderbook.imbalance'}:
        data.pop('realtime')
    else:
        if 'orderbook.spread' not in points:
            data['realtime'].pop('spread_bps',None)
        if 'orderbook.imbalance' not in points:
            for key in ('imbalance_l5','imbalance_l10','imbalance_persistence_30s','bid_depth_change_1m','ask_depth_change_1m'):
                data['realtime'].pop(key,None)
    if 'events' not in points:
        data.pop('events')
    unavailable=sorted(points-SUPPORTED)
    if unavailable:
        data['unavailable_configured_points']=unavailable
    return {'snapshot_id':market['snapshot_id'],'symbol':market['symbol'],
            'market_source':market['market_source'],'environment':market['environment'],
            'market_context':data,'data_quality':market['data_quality'],
            'context_selection':{'revision':selection['revision'],'hash':selection['hash'],'source':'saved'}}
