"""Connect lazily to the OpenMausBot Quant PostgreSQL database."""
import os
import json
from pathlib import Path
from functools import cache

from sqlalchemy import create_engine


def source_pool_options():
    names = {"DB_POOL_SIZE":"pool_size","DB_POOL_MAX_OVERFLOW":"max_overflow",
             "DB_POOL_RECYCLE":"pool_recycle","DB_POOL_TIMEOUT":"pool_timeout"}
    return {option:int(os.environ[key]) for key,option in names.items() if os.getenv(key)}


@cache
def read_engine():
    return create_engine(os.environ['DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


@cache
def factor_write_engine():
    return create_engine(os.environ['QUANT_FACTOR_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


@cache
def collection_write_engine():
    return create_engine(os.environ['QUANT_COLLECTION_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


@cache
def strategy_write_engine():
    return create_engine(os.environ['QUANT_STRATEGY_WRITE_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


# Core source schema required by the existing native readers. No initialization or repair is performed.
CORE_READ_COLUMNS = {
    'users': ('id','is_active'),
    'accounts': ('id','user_id','name','market_type','engine_type','execution_mode','is_active','is_deleted','current_cash','frozen_cash'),
    'system_configs': ('key','value'),
    'orders': ('id','account_id','order_no','symbol','status','filled_quantity','created_at'),
    'trades': ('id','account_id','order_id','symbol','quantity','price','commission','trade_time'),
    'positions': ('id','account_id','symbol','quantity','avg_cost','updated_at'),
    'account_asset_snapshots': ('account_id','event_time','total_assets','cash'),
    'binance_account_snapshots': ('account_id','environment','snapshot_time','total_margin_balance'),
    'hyperliquid_positions': ('account_id','environment','snapshot_time','position_size'),
    'agent_runs': ('run_id','account_id','agent_key','status','prompt_metadata'),
    'adaptive_account_settings': ('account_id','revision','values'),
    'adaptive_strategy_versions': ('id','owner_id'),
    'adaptive_strategy_research_jobs': ('id','owner_id','account_id','state','request','result'),
    'adaptive_strategy_validation_runs': ('id','owner_id','strategy_version_id','state'),
    'adaptive_execution_journal': ('id','account_id','state','payload'),
    'adaptive_memory_records': ('id','account_id','payload','revoked_at'),
    'pending_memory_receipts': ('id','account_id','idempotency_key','operation','payload','status'),
    'factor_values': ('id','exchange','symbol','period','factor_name','timestamp'),
}
SNAPSHOT_READ_COLUMNS = {
    'hyperliquid_account_snapshots': ('account_id','environment','created_at','total_equity','available_balance','used_margin'),
    'hyperliquid_trades': ('account_id','environment','trade_time','order_status','fee'),
}


def inspect_source_contract(engine, required, declared_types):
    # Only schema metadata is read; legacy type aliases remain compatible.
    equivalents = [
        {'character varying','text','character'}, {'json','jsonb'},
        {'timestamp without time zone','timestamp with time zone'},
        {'numeric','decimal'}, {'double precision','real'},
    ]
    def compatible(expected, actual):
        return expected == actual or any(expected in group and actual in group for group in equivalents)
    from sqlalchemy import text
    with engine.connect() as connection:
        records = connection.execute(text("""
            SELECT table_name,column_name,data_type
            FROM information_schema.columns
            WHERE table_name = ANY(:tables)
              AND to_regclass(format('%I.%I',table_schema,table_name)) = to_regclass(quote_ident(table_name))
        """), {'tables': list(required)}).all()
    observed = {}
    for table,column,kind in records:
        observed.setdefault(table,{})[column]=kind
    return [{'table':table,'missing':sorted(set(columns)-set(observed.get(table,{}))),
             'type_mismatches':[{'column':column,'expected':expected,'actual':observed[table][column]}
                for column,expected in declared_types.get(table,{}).items()
                if column in observed.get(table,{}) and not compatible(expected,observed[table][column])]}
            for table,columns in required.items()]


def source_compatibility():
    from sqlalchemy.exc import SQLAlchemyError
    from services.trading_portfolio import snapshot_engine

    declared = json.loads(Path(__file__).with_name('source_contract.json').read_text())
    def report(key, engine, required, types):
        required = {**{table:tuple(columns) for table,columns in types.items()},
                    **{table:tuple(set(columns)|set(types.get(table,{}))) for table,columns in required.items()}}
        if not os.getenv(key):
            return {'status':'notConfigured','tables':[]}
        try:
            tables = inspect_source_contract(engine(), required, types)
            return {'status':'incomplete' if any(table['missing'] or table['type_mismatches'] for table in tables) else 'available',
                    'tables':tables}
        except (SQLAlchemyError, ValueError, OSError):
            return {'status':'unavailable','tables':[]}

    from database.clickhouse_connection import get_clickhouse_client
    from clickhouse_connect.driver.exceptions import ClickHouseError
    market = declared['clickhouse']
    clickhouse = {'status':'notConfigured','tables':[]}
    if os.getenv('CLICKHOUSE_HOST'):
        try:
            records = get_clickhouse_client().query(
                'SELECT table,name,type FROM system.columns WHERE database=currentDatabase()').result_rows
            observed = {}
            for table,column,kind in records:
                observed.setdefault(table,{})[column]=kind
            tables = [{'table':table,'missing':sorted(set(columns)-set(observed.get(table,{}))),
                       'type_mismatches':[{'column':column,'expected':kind,'actual':observed[table][column]}
                           for column,kind in columns.items() if column in observed.get(table,{})
                           and kind.replace(' ','') != observed[table][column].replace(' ','')]}
                      for table,columns in market.items()]
            clickhouse = {'status':'incomplete' if any(table['missing'] or table['type_mismatches'] for table in tables) else 'available','tables':tables}
        except (ClickHouseError, OSError, ValueError):
            clickhouse = {'status':'unavailable','tables':[]}
    legacy = report('DATABASE_URL',read_engine,{},declared.get('legacy_optional',{}))
    if legacy['status']=='incomplete' and all(len(table['missing'])==len(declared['legacy_optional'][table['table']])
                                             for table in legacy['tables']):
        legacy['status']='not_present'
    return {'legacy_optional':legacy,
            'primary':report('DATABASE_URL',read_engine,CORE_READ_COLUMNS,declared['primary']),
            'snapshot':report('SNAPSHOT_DATABASE_URL',snapshot_engine,SNAPSHOT_READ_COLUMNS,declared['snapshot']),
            'clickhouse':clickhouse}
