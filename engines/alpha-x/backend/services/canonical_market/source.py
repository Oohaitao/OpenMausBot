"""Read the Alpha-X market source from its existing PostgreSQL configuration."""
from typing import Literal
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
