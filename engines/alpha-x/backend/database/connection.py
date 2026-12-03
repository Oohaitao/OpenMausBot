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


# Core source schema required by the existing native readers. No initialization or repair is performed.
CORE_READ_COLUMNS = {
    'users': ('id','is_active'),
    'accounts': ('id','user_id','name','engine_type','execution_mode','is_active','is_deleted','current_cash','frozen_cash'),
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


def inspect_source_contract(engine, required):
    from sqlalchemy import text
    with engine.connect() as connection:
        records = connection.execute(text("""
            SELECT table_name,column_name
            FROM information_schema.columns
            WHERE table_name = ANY(:tables)
              AND to_regclass(format('%I.%I',table_schema,table_name)) = to_regclass(quote_ident(table_name))
        """), {'tables': list(required)}).all()
    observed = {}
    for table, column in records:
        observed.setdefault(table, set()).add(column)
    return [{'table': table, 'missing': sorted(set(columns)-observed.get(table,set()))}
            for table,columns in required.items()]


def source_compatibility():
    from sqlalchemy.exc import SQLAlchemyError
    from services.trading_portfolio import snapshot_engine

    def report(key, engine, required):
        if not os.getenv(key):
            return {'status':'notConfigured','tables':[]}
        try:
            tables = inspect_source_contract(engine(), required)
            return {'status':'incomplete' if any(table['missing'] for table in tables) else 'available',
                    'tables':tables}
        except (SQLAlchemyError, ValueError, OSError):
            return {'status':'unavailable','tables':[]}

    from database.clickhouse_connection import get_clickhouse_client
    from clickhouse_connect.driver.exceptions import ClickHouseError
    market = {name: ('source','symbol','ts','version') for name in
              ('market_klines_1m','market_flow_1m','market_asset_metrics','market_orderbook_1m')}
    market['market_news'] = ('news_id','published_at','url_hash','version')
    for table in ('decision_context_snapshots','market_snapshots'):
        market[table] = ('snapshot_id','account_id','ts','payload')
    for table in ('agent_llm_traces','agent_run_traces','analysis_results','trade_decisions','trade_reflections'):
        market[table] = ('run_id','account_id','ts','payload')
    clickhouse = {'status':'notConfigured','tables':[]}
    if os.getenv('CLICKHOUSE_HOST'):
        try:
            records = get_clickhouse_client().query(
                'SELECT table,name FROM system.columns WHERE database=currentDatabase()').result_rows
            observed = {}
            for table,column in records:
                observed.setdefault(table,set()).add(column)
            tables = [{'table':table,'missing':sorted(set(columns)-observed.get(table,set()))}
                      for table,columns in market.items()]
            clickhouse = {'status':'incomplete' if any(table['missing'] for table in tables) else 'available','tables':tables}
        except (ClickHouseError, OSError, ValueError):
            clickhouse = {'status':'unavailable','tables':[]}
    return {'primary':report('DATABASE_URL',read_engine,CORE_READ_COLUMNS),
            'snapshot':report('SNAPSHOT_DATABASE_URL',snapshot_engine,SNAPSHOT_READ_COLUMNS),
            'clickhouse':clickhouse}
