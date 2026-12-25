"""Read the OpenMausBot Quant market source from its PostgreSQL configuration."""
import json
import os
from datetime import date, datetime
from time import time
from typing import Literal
from zoneinfo import ZoneInfo
from urllib.parse import quote

from sqlalchemy import text

from database.connection import read_engine


SOURCES = ('hyperliquid', 'binance')
SOURCE_KEY = 'primary_market_source'


def validate_source(source):
    if source not in SOURCES:
        raise ValueError('Unsupported mainnet market source')
    return source


def get_primary_source():
    with read_engine().connect() as connection:
        row = connection.execute(
            text('SELECT value FROM system_configs WHERE key = :key'),
            {'key': SOURCE_KEY},
        ).one_or_none()
    return validate_source(row.value) if row is not None else 'hyperliquid'


MarketType = Literal['CRYPTO', 'US_EQUITY']
InstrumentType = Literal['SPOT', 'TOKENIZED_EQUITY', 'PERPETUAL', 'EQUITY_REFERENCE']
MARKET_TYPES = ('CRYPTO', 'US_EQUITY')
INSTRUMENT_TYPES = ('SPOT', 'TOKENIZED_EQUITY', 'PERPETUAL', 'EQUITY_REFERENCE')
US_EQUITY_CANDIDATES = frozenset('QQQ SPY IWM DIA SMH NVDA AAPL MSFT GOOGL AMZN META TSLA AMD MU AVGO TSM ASML INTC ARM PLTR COIN MSTR HOOD MARA'.split())


def instrument_id(market_type, venue, instrument_type, venue_symbol):
    if market_type not in MARKET_TYPES or instrument_type not in INSTRUMENT_TYPES:
        raise ValueError('Unsupported market or instrument type')
    if not venue or not venue_symbol:
        raise ValueError('Missing venue or native symbol')
    return '/'.join(quote(part, safe='') for part in (market_type, venue, instrument_type, venue_symbol))


def instrument_catalog(market_type: MarketType, venue=None, instrument=None, *, connection=None):
    if market_type not in MARKET_TYPES:
        raise ValueError('Unsupported market')
    if connection is None:
        with read_engine().connect() as conn:
            return instrument_catalog(market_type, venue, instrument, connection=conn)
    rows = connection.execute(text("""
        SELECT instrument_id, market_type, venue, instrument_type, venue_symbol,
            venue_asset_id, dex, underlying_id, quote_currency,
            contract_multiplier::double precision, token_ratio::double precision,
            effective_at, observed_at, received_at, data_status, execution_status, venue_metadata
        FROM quant_market_instruments
        WHERE market_type = :market_type
            AND (CAST(:venue AS text) IS NULL OR venue = :venue)
            AND (CAST(:instrument AS text) IS NULL OR instrument_id = :instrument)
        ORDER BY venue, instrument_type, venue_symbol
    """), {'market_type': market_type, 'venue': venue, 'instrument': instrument}).mappings().all()
    items = [dict(row) for row in rows]
    return {'market_type': market_type, 'status': 'available' if items else 'unavailable',
            'instruments': items}


def require_market_instrument(market_type: MarketType, instrument: str, *, connection=None):
    items = instrument_catalog(market_type, instrument=instrument, connection=connection)['instruments']
    if not items:
        raise ValueError('Instrument is not registered in the requested market')
    return items[0]


EQUITY_BASELINE_PREFIX = 'equity.baseline.'


def equity_baseline_candidates(items):
    """Choose initial sources only, never silently replace an existing binding."""
    eligible=[i for i in items if i['market_type']=='US_EQUITY' and i.get('underlying_id')
              and i['venue'] in SOURCES and i['instrument_type'] in ('PERPETUAL','TOKENIZED_EQUITY')
              and i.get('quote_currency')]
    ranked=sorted(eligible,key=lambda i:(i['venue']!='binance',i['instrument_type']!='PERPETUAL',
                                         i['instrument_id']))
    result={}
    for item in ranked:
        result.setdefault(item['underlying_id'],item)
    return result


def equity_baseline_bindings(*,connection=None):
    if connection is None:
        with read_engine().connect() as conn:
            return equity_baseline_bindings(connection=conn)
    rows=connection.execute(text("SELECT key,value FROM system_configs WHERE key LIKE :prefix"),
                            {'prefix':EQUITY_BASELINE_PREFIX+'%'}).all()
    return {r[0][len(EQUITY_BASELINE_PREFIX):]:json.loads(r[1]) for r in rows}


def initialize_equity_baselines(connection,items):
    """Persist an initial source once; do not replace it on subsequent catalog refreshes."""
    for underlying,item in equity_baseline_candidates(items).items():
        value={'instrument_id':item['instrument_id'],'version':1,'selected_at':int(time())}
        connection.execute(text("""
            INSERT INTO system_configs(key,value) VALUES (:key,:value)
            ON CONFLICT (key) DO NOTHING
        """),{'key':EQUITY_BASELINE_PREFIX+underlying,'value':json.dumps(value)})


def equity_baseline(item,*,connection=None,bindings=None,catalog=None):
    """Resolve the same canonical price/flow identity for any execution instrument."""
    underlying=item.get('underlying_id')
    if item['market_type']!='US_EQUITY' or not underlying or item['instrument_type']=='EQUITY_REFERENCE':
        return None
    if bindings is None:
        bindings=equity_baseline_bindings(connection=connection)
    binding=bindings.get(underlying)
    if not binding:
        return None
    if catalog is None:
        catalog=instrument_catalog('US_EQUITY',instrument=binding['instrument_id'],
                                   connection=connection)['instruments']
    baseline=next((i for i in catalog if i['instrument_id']==binding['instrument_id']),None)
    if (not baseline or baseline['underlying_id']!=underlying or baseline['market_type']!='US_EQUITY'
            or baseline['venue'] not in SOURCES or baseline['instrument_type']=='EQUITY_REFERENCE'):
        return None
    return {'instrument_id':baseline['instrument_id'],'underlying_id':underlying,
            'venue':baseline['venue'],'venue_symbol':baseline['venue_symbol'],
            'instrument_type':baseline['instrument_type'],'quote_currency':baseline['quote_currency'],
            'version':binding['version'],'selected_at':binding['selected_at']}



def catalog_with_equity_baselines(market_type,venue=None,instrument=None):
    with read_engine().connect() as connection:
        result=instrument_catalog(market_type,venue,instrument,connection=connection)
        if market_type=='US_EQUITY':
            bindings=equity_baseline_bindings(connection=connection)
            catalog=instrument_catalog(market_type,connection=connection)['instruments']
            from .realtime_cache import instrument_cache_key, read_cache
            limits=dict(min_quote_volume=float(os.getenv('QUANT_EQUITY_MIN_QUOTE_VOLUME','1000000')),
                        max_spread_bps=float(os.getenv('QUANT_EQUITY_MAX_SPREAD_BPS','30')),
                        min_depth=float(os.getenv('QUANT_EQUITY_MIN_DEPTH','5000')))
            observations={i['instrument_id']:read_cache(instrument_cache_key('US_EQUITY',i['instrument_id'],'ticker'))
                          for i in catalog}
            selected=equity_research_pool(catalog,observations,**limits)
            eligible_ids={i['instrument_id'] for i in selected}
            pool={}
            for i in selected:
                baseline=equity_baseline(i,bindings=bindings,catalog=catalog)
                if baseline and baseline['instrument_id'] in eligible_ids:
                    pool[baseline['underlying_id']]=baseline
            result['research_pool']={'thresholds':limits,'notional_unit':'native_quote_currency',
                                     'baselines':list(pool.values())}
            result['instruments']=[{**item,'baseline':equity_baseline(item,bindings=bindings,catalog=catalog),
                                    'research_eligible':item['instrument_id'] in eligible_ids}
                                   for item in result['instruments']]
        return result


def equity_underlying_id(ticker):
    if ticker not in US_EQUITY_CANDIDATES:
        raise ValueError('Not an approved research candidate')
    return 'US_EQUITY/US/' + ticker


def equity_instrument(venue, kind, native_symbol, *, observed_at, **fields):
    return {
        'instrument_id': instrument_id('US_EQUITY', venue, kind, native_symbol),
        'market_type': 'US_EQUITY', 'venue': venue, 'instrument_type': kind,
        'venue_symbol': native_symbol, 'venue_asset_id': None, 'dex': None,
        'underlying_id': None, 'quote_currency': None, 'contract_multiplier': None,
        'token_ratio': None, 'effective_at': None, 'observed_at': observed_at,
        'received_at': int(time()), 'data_status': 'unavailable',
        'execution_status': 'unavailable' if kind == 'EQUITY_REFERENCE' else 'not_configured',
        'venue_metadata': {}, **fields,
    }


def store_equity_instruments(connection, instruments):
    columns = ('instrument_id','market_type','venue','instrument_type','venue_symbol',
               'venue_asset_id','dex','underlying_id','quote_currency','contract_multiplier',
               'token_ratio','effective_at','observed_at','received_at','data_status',
               'execution_status','venue_metadata')
    rows = []
    for item in instruments:
        if item['market_type'] != 'US_EQUITY' or item['instrument_id'] != instrument_id(
                item['market_type'], item['venue'], item['instrument_type'], item['venue_symbol']):
            raise ValueError('Invalid equity instrument identity')
        row = {column: item[column] for column in columns}
        row['venue_metadata'] = json.dumps(row['venue_metadata'], allow_nan=False)
        rows.append(row)
    if rows:
        update = ('venue_asset_id','dex','underlying_id','quote_currency','contract_multiplier',
                  'token_ratio','effective_at','observed_at','received_at','venue_metadata')
        assignments = ','.join(f'{c}=EXCLUDED.{c}' for c in update)
        values = ','.join('CAST(:venue_metadata AS jsonb)' if c == 'venue_metadata' else ':'+c for c in columns)
        connection.execute(text(f"""
            INSERT INTO quant_market_instruments ({','.join(columns)}) VALUES ({values})
            ON CONFLICT (instrument_id) DO UPDATE SET {assignments}
            WHERE EXCLUDED.received_at >= quant_market_instruments.received_at
        """), rows)
    return len(rows)


def equity_research_pool(instruments, observations, *, min_quote_volume, max_spread_bps, min_depth):
    selected = []
    for item in instruments:
        if item['market_type'] != 'US_EQUITY' or item['instrument_type'] == 'EQUITY_REFERENCE':
            continue
        sample = observations.get(item['instrument_id'])
        if not item['underlying_id'] or not sample or sample.get('status') != 'available' or sample.get('stale') is not False or not 0<=time()-sample.get('observed_at',0)<=120:
            continue
        volume, spread, depth = (sample.get(k) for k in ('quote_volume_24h','spread_bps','depth_notional'))
        if volume is None or spread is None or depth is None:
            continue
        if volume >= min_quote_volume and 0 <= spread <= max_spread_bps and depth >= min_depth:
            selected.append(item)
    return selected


SESSION_STATUSES = ('OVERNIGHT', 'PRE_MARKET', 'REGULAR', 'POST_MARKET',
                    'MAINTENANCE', 'WEEKEND', 'HOLIDAY', 'HALTED', 'NO_TRADING', 'CONTINUOUS')
NEW_YORK = ZoneInfo('America/New_York')


def get_market_primary_source(market_type: MarketType):
    if market_type == 'CRYPTO':
        return get_primary_source()
    if market_type not in MARKET_TYPES:
        raise ValueError('Unsupported market')
    with read_engine().connect() as connection:
        return connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                                  {'key': f'{SOURCE_KEY}:{market_type}'}).scalar_one_or_none()


def ny_session_timestamp(local_time: str) -> int:
    """Convert a provider's dated New York session boundary; explicit offsets are also accepted."""
    dt = datetime.fromisoformat(local_time)
    if dt.tzinfo is None:
        earlier, later = dt.replace(tzinfo=NEW_YORK, fold=0), dt.replace(tzinfo=NEW_YORK, fold=1)
        if earlier.utcoffset() != later.utcoffset():
            raise ValueError('Ambiguous or nonexistent New York local time; supply the provider offset')
        dt = earlier
    return int(dt.timestamp())


def store_market_sessions(connection, market_type: MarketType, instrument: str, sessions):
    """Persist explicit venue-supplied intervals, not a synthetic 24h/weekday schedule."""
    require_market_instrument(market_type, instrument, connection=connection)
    rows = []
    for item in sessions:
        state = item['session_status']
        if state not in SESSION_STATUSES:
            raise ValueError('Unknown session state')
        starts = ny_session_timestamp(item['starts_at'])
        ends = ny_session_timestamp(item['ends_at']) if item.get('ends_at') else None
        if (ends is None and state != 'HALTED') or (ends is not None and ends <= starts):
            raise ValueError('Invalid session interval')
        rows.append({'instrument_id': instrument, 'starts_at': starts, 'ends_at': ends,
                     'trade_date': date.fromisoformat(item['trade_date']), 'session_status': state,
                     'source': item['source'], 'observed_at': item['observed_at'], 'received_at': item['received_at']})
    if rows:
        connection.execute(text("""
            INSERT INTO quant_market_sessions
                (instrument_id,starts_at,ends_at,trade_date,session_status,source,observed_at,received_at)
            VALUES (:instrument_id,:starts_at,:ends_at,:trade_date,:session_status,:source,:observed_at,:received_at)
            ON CONFLICT (instrument_id,starts_at,session_status,received_at) DO NOTHING
        """), rows)
    return len(rows)


def market_session(market_type: MarketType, instrument: str, at=None, known_at=None):
    if market_type not in MARKET_TYPES or not instrument.startswith(market_type + '/'):
        raise ValueError('Instrument belongs to a different market')
    now = int(time())
    at = now if at is None else at
    known_at = min(at, now) if known_at is None else min(known_at, now)
    with read_engine().connect() as connection:
        row = connection.execute(text("""
            WITH known_intervals AS (
                SELECT DISTINCT ON (s.starts_at,s.session_status)
                    s.starts_at,s.ends_at,s.trade_date,s.session_status,s.source,s.observed_at,s.received_at
                FROM quant_market_sessions s
                JOIN quant_market_instruments i ON i.instrument_id=s.instrument_id
                WHERE i.market_type=:market AND i.instrument_id=:instrument
                    AND s.starts_at<=:at AND s.received_at<=:known_at AND s.observed_at<=:known_at
                ORDER BY s.starts_at,s.session_status,s.received_at DESC
            )
            SELECT * FROM known_intervals
            WHERE ends_at IS NULL OR ends_at>:at
            ORDER BY (session_status IN ('HALTED','MAINTENANCE')) DESC,received_at DESC,starts_at DESC
            LIMIT 1
        """), {'market': market_type, 'instrument': instrument, 'at': at,
               'known_at': known_at}).mappings().one_or_none()
    result = dict(row) if row is not None else dict.fromkeys(
        ('starts_at','ends_at','trade_date','session_status','source','observed_at','received_at'))
    if result['trade_date'] is not None:
        result['trade_date'] = result['trade_date'].isoformat()
    return {'market_type': market_type, 'instrument_id': instrument,
            'status': 'available' if row is not None else 'unavailable',
            'as_of': at, 'known_at': known_at, **result}
