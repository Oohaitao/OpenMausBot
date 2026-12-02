"""Connect lazily to the existing Alpha-X PostgreSQL database."""
import os
from functools import cache

from sqlalchemy import create_engine


@cache
def read_engine():
    return create_engine(os.environ['DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5})


@cache
def factor_write_engine():
    return create_engine(os.environ['QUANT_FACTOR_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5})


@cache
def collection_write_engine():
    return create_engine(os.environ['QUANT_COLLECTION_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5})


@cache
def strategy_write_engine():
    return create_engine(os.environ['QUANT_STRATEGY_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5})
