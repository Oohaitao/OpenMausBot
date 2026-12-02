"""Saved factual account profile and model-facing projection of the native market facts."""
import json
from copy import deepcopy

from sqlalchemy import text

from services.evidence_hash import digest,canonical_json
from services.account_scope import require_owned_account
from database.connection import read_engine
from services.trading_settings import trading_write_engine
from fastapi import HTTPException

TIMEFRAMES=('1d','4h','1h','15m','3m','1m')
COUNTS={1,2,3,5,6,7,10,20,30,50,100,150,200}
BAR_FIELDS={'kline.open':('o',),'kline.close':('c',),'kline.high_low':('h','l'),
    'kline.volume':('volume',),'bar.features':('return_pct','range_pct','close_position'),
    'flow.cvd':('cvd',),'flow.taker':('taker_buy_ratio',),'derivatives.oi':('oi_delta_pct',)}
MARKET_FIELDS={'price.last':('price',),'price.mark':('mark',),'price.oracle':('oracle',),
    'derivatives.oi':('open_interest',),'derivatives.funding':('funding','funding_change_24h')}
SUPPORTED=set(BAR_FIELDS)|set(MARKET_FIELDS)|{'relationships','orderbook.spread','orderbook.imbalance','events'}


ROLES=('analysis','decision')


def account_profile(connection,account,role=None):
    key=f'market_context.{account}.FACTOR_DRIVEN'
    if role is not None:
        if role not in ROLES:
            raise ValueError('CYCLE_MARKET_PROFILE_ROLE_INVALID')
        key+=f'.role.{role}'
    value=connection.execute(text("SELECT value FROM system_configs WHERE key=:key"),{'key':key}).scalar_one_or_none()
    return decode_profile(value) if value is not None else None


def decode_profile(value):
    profile=json.loads(value)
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


def cycle_profiles(connection,account):
    common=account_profile(connection,account)
    roles={role:account_profile(connection,account,role) for role in ROLES}
    if not any(roles.values()):
        return common,roles
    profiles=[(roles[role] or common or {'config':default_profile()})['config'] for role in ROLES]
    merged=deepcopy(common['config'] if common else default_profile())
    merged['timeframes']={tf:{
        'enabled':any(p['timeframes'][tf]['enabled'] for p in profiles),
        'kline_count':max(p['timeframes'][tf]['kline_count'] for p in profiles if p['timeframes'][tf]['enabled'])
            if any(p['timeframes'][tf]['enabled'] for p in profiles) else 1
        } for tf in TIMEFRAMES}
    merged['data_points']=sorted({point for p in profiles for point in p['data_points']})
    return {'config':merged,'hash':digest(merged),'revision':common['revision'] if common else 0},{
        role:roles[role] or common or {'config':default_profile(),'hash':digest(default_profile()),'revision':0}
        for role in ROLES}


def project_market(market,role=None):
    selection=(market.get('role_profiles') or {}).get(role) or market.get('context_selection')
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
        observed_selection=market.get('context_selection')
        if observed_selection and tf['kline_count']!=observed_selection['config']['timeframes'][timeframe]['kline_count']:
            data['relationships'][timeframe]={'price':'unknown','cvd':'unknown','oi':'unknown',
                'price_vs_cvd':'unknown','price_vs_oi':'unknown'}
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
            'context_selection':{'revision':selection['revision'],'hash':selection['hash'],'source':selection.get('source','saved'),'role':role}}

def default_profile():
    counts={'3m':3,'1h':1,'4h':6,'1d':7,'15m':2,'1m':3}
    config={'schema_version':'market_context_config_v2','timeframes':{
        tf:{'enabled':tf in ('3m','1h','4h'),'kline_count':counts[tf]} for tf in TIMEFRAMES},
        'data_points':sorted(SUPPORTED),'record_limits':{'indicator_values':1,'flow':3,'derivatives':1,'orderbook':1,'news':3},
        'top_factors':{'enabled':False,'period':'4h','forward_period':'4h','top_n':5},
        'evidence':{'enabled':False,'max_kline_count':100}}
    return config


def read_profile(owner,account,role=None):
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
        engine=connection.execute(text('SELECT engine_type FROM accounts WHERE id=:account'),{'account':account}).scalar_one()
        if engine!='FACTOR_DRIVEN':
            raise HTTPException(409,'ADAPTIVE_ACCOUNT_REQUIRED')
        saved=account_profile(connection,account,role)
        common=account_profile(connection,account) if role else None
        legacy=connection.execute(text("""
            SELECT c.key,m.id,m.model_key FROM system_configs c
            JOIN llm_models m ON c.key=:prefix || CAST(m.id AS text)
            WHERE c.key LIKE :pattern ORDER BY m.model_key,m.id
        """),{'prefix':f'market_context.{account}.FACTOR_DRIVEN.',
              'pattern':f'market_context.{account}.FACTOR_DRIVEN.%'}).mappings().all() if role else []
    config=common['config'] if common else default_profile()
    return {**(saved or {'revision':0,'config':config,'hash':digest(config),'source':'inherited' if common else 'default'}),
            'supported_points':sorted(SUPPORTED),'counts':sorted(COUNTS),'legacy_models':[dict(row) for row in legacy]}


def save_profile(owner,account,expected_revision,timeframes,data_points,role=None):
    if set(timeframes)!=set(TIMEFRAMES) or not any(tf['enabled'] for tf in timeframes.values()):
        raise HTTPException(422,'CYCLE_MARKET_PROFILE_TIMEFRAMES_INVALID')
    if any(tf['kline_count'] not in COUNTS for tf in timeframes.values()) or not data_points:
        raise HTTPException(422,'CYCLE_MARKET_PROFILE_POINTS_INVALID')
    with trading_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        engine=connection.execute(text('SELECT engine_type FROM accounts WHERE id=:account FOR UPDATE'),{'account':account}).scalar_one()
        if engine!='FACTOR_DRIVEN':
            raise HTTPException(409,'ADAPTIVE_ACCOUNT_REQUIRED')
        saved=account_profile(connection,account,role)
        revision=saved['revision'] if saved else 0
        if revision!=expected_revision:
            raise HTTPException(409,'CYCLE_MARKET_PROFILE_REVISION_CONFLICT')
        common=account_profile(connection,account) if role else None
        old=saved['config'] if saved else common['config'] if common else default_profile()
        if set(data_points)-SUPPORTED-set(old.get('data_points',[])):
            raise HTTPException(422,'CYCLE_MARKET_PROFILE_POINTS_INVALID')
        config={**old,'timeframes':timeframes,'data_points':sorted(set(data_points))}
        connection.execute(text("""
            INSERT INTO system_configs(key,value) VALUES (:key,:value)
            ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP
        """),{'key':f'market_context.{account}.FACTOR_DRIVEN'+(f'.role.{role}' if role else ''),'value':canonical_json({**config,'revision':revision+1})})
    return {'revision':revision+1,'config':config,'hash':digest(config),'source':'saved'}

def import_model_profile(owner,account,role,model_id,expected_revision):
    """Explicitly map one original model profile to a Bot role, not a model override."""
    with trading_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        engine=connection.execute(text("SELECT engine_type FROM accounts WHERE id=:account FOR UPDATE"),{'account':account}).scalar_one()
        if engine!='FACTOR_DRIVEN':
            raise HTTPException(409,'ADAPTIVE_ACCOUNT_REQUIRED')
        current=account_profile(connection,account,role)
        revision=current['revision'] if current else 0
        if revision!=expected_revision:
            raise HTTPException(409,'CYCLE_MARKET_PROFILE_REVISION_CONFLICT')
        key=f'market_context.{account}.FACTOR_DRIVEN'
        if model_id is None:
            connection.execute(text("DELETE FROM system_configs WHERE key=:key"),{'key':key+f'.role.{role}'})
            return {'revision':0,'source':'inherited'}
        original=connection.execute(text("SELECT value FROM system_configs WHERE key=:key"),{'key':key+f'.{model_id}'}).scalar_one_or_none()
        if original is None:
            raise HTTPException(404,'LEGACY_MODEL_PROFILE_NOT_FOUND')
        try:
            profile=decode_profile(original)
        except (TypeError,ValueError,KeyError) as error:
            raise HTTPException(422,str(error)) from None
        connection.execute(text("""
            INSERT INTO system_configs(key,value) VALUES (:key,:value)
            ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP
        """),{'key':key+f'.role.{role}','value':canonical_json({**profile['config'],'revision':revision+1})})
        return {'revision':revision+1,'source':'saved','legacy_model_id':model_id}
