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
DEFAULT_POINTS=set(BAR_FIELDS)|set(MARKET_FIELDS)|{'relationships','orderbook.spread','orderbook.imbalance','events'}
INDICATOR_POINTS={'EMA20':'technical.ema20','EMA50':'technical.ema50','RSI14':'technical.rsi14',
                  'MACD':'technical.macd','BOLL':'technical.boll','ATR14':'technical.atr14'}
FACTOR_DEPENDENCIES={
    'ema20_deviation':{'technical.ema20','kline.close'},'ema50_deviation':{'technical.ema50','kline.close'},
    'rsi14':{'technical.rsi14'},'atr14':{'technical.atr14'},'macd_histogram':{'technical.macd'},
    'price_atr':{'technical.atr14','kline.open','kline.close'},'price_range_atr':{'technical.atr14','kline.high_low'},
    'volume_ratio_20':{'kline.volume'},'return_10':{'kline.close'}}
SUPPORTED=DEFAULT_POINTS|set(INDICATOR_POINTS.values())|{
    'news','news.url','orderbook.depth','structure.regime','factors.top','factors.derived',
    'structure.key_levels','summary.timeframes','summary.volatility','derivatives.liquidation'}


ROLES=('analysis','decision')
RECORD_PRESETS={'indicator_values':(1,3,5,10,20),'flow':(1,3,5,10,20,60),
                'derivatives':(1,3,5,10),'orderbook':(1,3,5,10),'news':(1,3,5,10)}
TOP_PERIODS=('3m','15m','1h','4h')
TOP_FORWARDS=('1h','4h','12h','24h')
TOP_COUNTS=(3,5,10)



def account_profile(connection,account,role=None):
    key=f'market_context.{account}.FACTOR_DRIVEN'
    if role is not None:
        if role not in ROLES:
            raise ValueError('CYCLE_MARKET_PROFILE_ROLE_INVALID')
        key+=f'.role.{role}'
    row=connection.execute(text("""
        SELECT value,extract(epoch FROM coalesce(updated_at,created_at))*1000 AS changed
        FROM system_configs WHERE key=:key AND value IS NOT NULL
    """),{'key':key}).first()
    if not row:
        return None
    return {**decode_profile(row.value),'saved_at':int(row.changed) if row.changed else None}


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
    evidence=profile.get('evidence',{'enabled':False,'max_kline_count':100})
    if type(evidence.get('enabled')) is not bool or type(evidence.get('max_kline_count')) is not int or not 1<=evidence['max_kline_count']<=100:
        raise ValueError('CYCLE_MARKET_PROFILE_EVIDENCE_INVALID')
    profile['evidence']=evidence
    return {'revision':revision,'config':profile,'hash':digest(profile),'source':'saved'}


def effective_profile(saved, common=None):
    if saved:
        return saved
    if common:
        return {**common, 'revision': 0, 'source': 'inherited', 'account_revision': common['revision']}
    config = default_profile()
    return {'config': config, 'hash': digest(config), 'revision': 0, 'source': 'default'}


def cycle_profiles(connection,account):
    common = account_profile(connection, account)
    roles = {role: effective_profile(account_profile(connection, account, role), common) for role in ROLES}
    if roles['analysis']['hash'] == roles['decision']['hash']:
        return roles['analysis'], roles
    merged = deepcopy(roles['analysis']['config'])
    for tf in TIMEFRAMES:
        windows = [p['config']['timeframes'][tf] for p in roles.values()]
        counts = [window['kline_count'] for window in windows if window['enabled']]
        merged['timeframes'][tf] = {'enabled': bool(counts), 'kline_count': max(counts, default=1)}
    merged['data_points'] = sorted({point for p in roles.values() for point in p['config']['data_points']})
    return {'config': merged, 'hash': digest(merged), 'source': 'union', 'revision': 0}, roles


def profile_extras(connection,market,role,symbol,source,cutoff,samples,repository,cache):
    """Original optional projections from the same market observation cutoff."""
    from datetime import datetime,timezone
    from sqlalchemy.exc import SQLAlchemyError
    from clickhouse_connect.driver.exceptions import ClickHouseError
    from services.market_chart import market_news
    from services.market_regime import market_regime
    from services.factor_reads import top_factor_observations
    from services.market_context import LiquidationContextLoader
    from services.canonical_market.timeframe_aggregation_service import interval_minutes
    from services.market_snapshot_factors import snapshot_factors,valid_bar,latest_indicator,finite
    from services.technical_indicators import calculate_indicators

    selection=(market.get('role_profiles') or {}).get(role) or market.get('context_selection')
    if not selection:
        return {}
    config=selection['config']
    points=set(config['data_points'])
    limits=config.get('record_limits') or {}
    result={}
    from services.canonical_market.repository import utc_seconds
    domains={
        'flow':('market_flow_1m',{'flow.taker':('taker_buy_notional','taker_sell_notional','taker_buy_volume','taker_sell_volume','buy_trade_count','sell_trade_count'),
                                 'flow.cvd':('cvd_delta',)}),
        'derivatives':('market_asset_metrics',{'derivatives.oi':('open_interest',),'derivatives.funding':('funding_rate',),
                                             'price.mark':('mark_price',),'price.oracle':('oracle_price',)}),
        'orderbook':('market_orderbook_1m',{'orderbook.depth':('bid_depth_avg','ask_depth_avg'),
                                           'orderbook.spread':('best_bid_avg','best_ask_avg','spread_avg','spread_max'),
                                           'orderbook.imbalance':('imbalance_avg','imbalance_min','imbalance_max')})}
    for domain,(table,mapping) in domains.items():
        fields={key for point,keys in mapping.items() if point in points for key in keys}
        if not fields:
            continue
        count=limits.get(domain,1)
        end=int(cutoff)//60*60 if domain in ('flow','orderbook') else cutoff
        try:
            key=(table,end,count)
            if key not in cache:
                cache[key]=repository.recent_records(table,symbol,end_ts=end,limit=count)
            rows=cache[key][:count]
        except ClickHouseError:
            rows=[]
        result[domain]=[{'ts':utc_seconds(row['ts']),**{key:row.get(key) if row.get(key) is None or finite(row.get(key)) else None for key in sorted(fields)}}
                        for row in reversed(rows) if utc_seconds(row['ts'])<end]

    if 'news' in points:
        try:
            with connection.begin_nested():
                items=market_news(connection,symbol,max(0,int(cutoff)-86400),int(cutoff),limit=limits.get('news',3))
            result['news']=[{k:v for k,v in row.items() if k!='source_url' or 'news.url' in points} for row in items]
            result['news_basis']='PUBLISHED_AND_INGESTED_BY_CUTOFF_CURRENT_SYMBOL_LABELS'
        except SQLAlchemyError:
            result['news']=[]
            result['news_basis']='unavailable'
    if 'structure.regime' in points:
        required={'flow.cvd','flow.taker','derivatives.oi','technical.rsi14','technical.atr14',
                  'kline.high_low','kline.open','kline.close'}
        if not required<=points or not config['timeframes']['15m']['enabled']:
            result['regime']={'status':'unavailable','reason':'source_disabled_by_market_context_config'}
        else:
            if 'regime' not in cache:
                try:
                    cache['regime']=market_regime(symbol,source,int(cutoff),current_config=True)
                except (SQLAlchemyError,ClickHouseError):
                    cache['regime']={'status':'unavailable','reason':'market_storage_unavailable'}
            result['regime']=cache['regime']
    if 'factors.top' in points:
        try:
            with connection.begin_nested():
                result['top_factors']=top_factor_observations(connection,symbol,source,config.get('top_factors') or {},int(cutoff))
        except SQLAlchemyError:
            result['top_factors']={'items':[],'availability':'unavailable','reason':'factor_storage_unavailable'}
    if 'derivatives.liquidation' in points:
        if 'liquidation' not in cache:
            cache['liquidation']=LiquidationContextLoader().load(symbol,datetime.fromtimestamp(cutoff,timezone.utc))
        result['liquidation']=cache['liquidation']
    summaries=points&{'summary.timeframes','summary.volatility','structure.key_levels'}
    technical=points&set(INDICATOR_POINTS.values())
    if technical or summaries or 'factors.derived' in points:
        result.update(technical={},factors={},timeframe_summaries={})
        for tf,period in config['timeframes'].items():
            if not period['enabled']:
                continue
            width=interval_minutes(tf)*60
            end=int(cutoff)//width*width
            if tf not in cache:
                # Original calculation history is 100 closed candles, independent of model-visible count.
                try:
                    bars=repository.aggregate_range(symbol,tf,end-100*width,end)
                except ClickHouseError:
                    bars=[]
                bars=[b for b in bars if valid_bar(b)]
                usable=[]
                for bar in reversed(bars):
                    if (usable and usable[-1]['timestamp']-bar['timestamp']!=width) or (not usable and bar['timestamp']!=end-width):
                        break
                    usable.append(bar)
                usable.reverse()
                calculated=calculate_indicators(usable,list(INDICATOR_POINTS)) if len(usable)>=50 else {}
                cache[tf]=(usable,calculated)
            bars,calculated=cache[tf]
            if not bars:
                continue
            visible=bars[-period['kline_count']:]
            if technical:
                count=limits.get('indicator_values',1)
                def tail(value):
                    if isinstance(value,dict):
                        return {key:tail(series) for key,series in value.items()}
                    if isinstance(value,list):
                        return [v if finite(v) else None for v in value[-count:]]
                    return None
                result['technical'][tf]={key:tail(calculated[key]) for key,point in INDICATOR_POINTS.items()
                                         if point in points and key in calculated}
            if 'factors.derived' in points:
                result['factors'][tf]={key:value for key,value in snapshot_factors(bars,calculated).items()
                                       if FACTOR_DEPENDENCIES[key]<=points and (value is None or finite(value))}
            if summaries:
                last=visible[-1];window=visible[-20:]
                item={'closed_bars_available':len(visible),'last_closed_bar_timestamp':last['timestamp']}
                current={key:latest_indicator(calculated.get(key)) for key in INDICATOR_POINTS}
                if {'structure.key_levels','kline.high_low','kline.close'}<=points:
                    item['levels']={'high_20':max(b['high'] for b in window),'low_20':min(b['low'] for b in window),'window_bars':len(window)}
                if 'summary.timeframes' in points:
                    item['trend']={f'close_vs_{name.lower()}':'above' if last['close']>current[name] else 'below' if last['close']<current[name] else 'equal'
                                   for name in ('EMA20','EMA50') if {'kline.close',INDICATOR_POINTS[name]}<=points and finite(current[name])}
                    rsi=current['RSI14']
                    item['momentum']={'rsi_zone':'overbought' if rsi>=70 else 'oversold' if rsi<=30 else 'neutral'} if 'technical.rsi14' in points and finite(rsi) else {}
                    if 'kline.volume' in points:
                        mean=sum(b['volume'] for b in window)/len(window)
                        item['volume']={'last':last['volume'],'mean_20':mean,'ratio_20':last['volume']/mean if mean else None}
                if 'summary.volatility' in points:
                    atr,boll=current['ATR14'],current['BOLL'];vol={}
                    if {'kline.close','technical.atr14'}<=points and finite(atr):
                        vol['atr_fraction_of_close']=atr/last['close']
                    if 'technical.boll' in points and isinstance(boll,dict) and all(finite(boll.get(key)) for key in ('upper','middle','lower')) and boll['middle']>0:
                        vol['boll_bandwidth']=(boll['upper']-boll['lower'])/boll['middle']
                    item['volatility']=vol
                result['timeframe_summaries'][tf]=item
    return result


def project_market(market,role=None):
    selection=(market.get('role_profiles') or {}).get(role) or market.get('context_selection')
    if not selection:
        selection=effective_profile(None)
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
    data.update((market.get('profile_extras') or {}).get(role,{}))
    unavailable=sorted(points-SUPPORTED)
    if unavailable:
        data['unavailable_configured_points']=unavailable
    return {'snapshot_id':market['snapshot_id'],'symbol':market['symbol'],
            'market_source':market['market_source'],'environment':market['environment'],
            'market_context':data,'data_quality':market['data_quality'],
            'context_selection':{'revision':selection['revision'],'hash':selection['hash'],'source':selection.get('source','saved'),
                'role':role,'data_points':sorted(points),
                'timeframes':{key:window['kline_count'] for key,window in config['timeframes'].items() if window['enabled']},
                **({'account_revision':selection['account_revision']} if 'account_revision' in selection else {})}}

def default_profile():
    counts={'3m':3,'1h':1,'4h':6,'1d':7,'15m':2,'1m':3}
    config={'schema_version':'market_context_config_v2','timeframes':{
        tf:{'enabled':tf in ('3m','1h','4h'),'kline_count':counts[tf]} for tf in TIMEFRAMES},
        'data_points':sorted(DEFAULT_POINTS),'record_limits':{'indicator_values':1,'flow':3,'derivatives':1,'orderbook':1,'news':3},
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
    return {**effective_profile(saved, common),
            'supported_points':sorted(SUPPORTED),'counts':sorted(COUNTS),'record_presets':RECORD_PRESETS,
            'top_periods':TOP_PERIODS,'top_forwards':TOP_FORWARDS,'top_counts':TOP_COUNTS,'legacy_models':[dict(row) for row in legacy]}


def save_profile(owner,account,expected_revision,timeframes,data_points,role=None,record_limits=None,top_factors=None,evidence=None):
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
        limits=record_limits if record_limits is not None else old.get('record_limits',default_profile()['record_limits'])
        top=top_factors if top_factors is not None else old.get('top_factors',default_profile()['top_factors'])
        if set(limits)!=set(RECORD_PRESETS) or any(limits[key] not in values for key,values in RECORD_PRESETS.items()):
            raise HTTPException(422,'CYCLE_MARKET_PROFILE_RECORD_LIMIT_INVALID')
        from services.canonical_market.timeframe_aggregation_service import interval_minutes
        if (top['period'] not in TOP_PERIODS or top['forward_period'] not in TOP_FORWARDS
                or top['top_n'] not in TOP_COUNTS or interval_minutes(top['forward_period'])%interval_minutes(top['period'])):
            raise HTTPException(422,'CYCLE_MARKET_PROFILE_TOP_FACTOR_INVALID')
        points=set(data_points)
        if ('news.url' in points and 'news' not in points) or ('structure.key_levels' in points and not {'kline.high_low','kline.close'}<=points):
            raise HTTPException(422,'CYCLE_MARKET_PROFILE_POINT_DEPENDENCY_REQUIRED')
        config={**old,'timeframes':timeframes,'data_points':sorted(points),'record_limits':limits,
                'top_factors':{**top,'enabled':'factors.top' in points},
                'evidence':evidence if evidence is not None else old.get('evidence',default_profile()['evidence'])}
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
            connection.execute(text("UPDATE system_configs SET value=NULL,updated_at=CURRENT_TIMESTAMP WHERE key=:key"),{'key':key+f'.role.{role}'})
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
