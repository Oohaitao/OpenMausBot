"""Read the Alpha-X market source from its existing PostgreSQL configuration."""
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
            effective_at, observed_at, received_at, data_status, execution_status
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

SESSION_STATUSES = ('OVERNIGHT', 'PRE_MARKET', 'REGULAR', 'POST_MARKET',
                    'MAINTENANCE', 'WEEKEND', 'HOLIDAY', 'HALTED')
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
            ORDER BY (session_status='HALTED') DESC,received_at DESC,starts_at DESC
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
