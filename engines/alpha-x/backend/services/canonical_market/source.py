"""Read the Alpha-X market source from its existing PostgreSQL configuration."""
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
