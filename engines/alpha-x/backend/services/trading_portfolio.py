"""Read persisted portfolio and order facts for an owned trader."""
import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager
from psycopg2 import Error as PostgresError
from datetime import datetime, timezone
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, InvalidOperation
from cryptography.fernet import InvalidToken
from requests.exceptions import RequestException
from functools import cache

from sqlalchemy import create_engine, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

from database.connection import read_engine, source_pool_options
from services.account_scope import require_owned_account
from services.trading_venue_positions import observe_open_orders, observe_positions

log = logging.getLogger(__name__)


@cache
def snapshot_engine():
    return create_engine(os.environ['SNAPSHOT_DATABASE_URL'], pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


def _normalize(row):
    return {key: (value.replace(tzinfo=timezone.utc).isoformat() if isinstance(value, datetime) and value.tzinfo is None
                  else str(value) if isinstance(value, Decimal) else value) for key, value in row.items()}


def rows(connection, query, parameters):
    return [_normalize(row) for row in connection.execute(text(query), parameters).mappings()]


def row(connection, query, parameters):
    result = connection.execute(text(query), parameters).mappings().one_or_none()
    return _normalize(result) if result is not None else None


def _hyperliquid_positions(connection, account_id, symbol):
    return rows(connection, '''
        SELECT id, symbol, CASE WHEN position_size > 0 THEN 'long' ELSE 'short' END AS side,
               position_size AS quantity, entry_price, current_price AS mark_price, position_value,
               unrealized_pnl, margin_used, liquidation_price, leverage, snapshot_time AS observed_at
        FROM hyperliquid_positions
        WHERE account_id = :account AND environment = 'mainnet' AND position_size <> 0
          AND snapshot_time = (
              SELECT max(snapshot_time) FROM hyperliquid_positions
              WHERE account_id = :account AND environment = 'mainnet'
          )
          AND (CAST(:symbol AS text) IS NULL OR symbol = :symbol)
        ORDER BY symbol, id
    ''', {'account': account_id, 'symbol': symbol})


def _wallets(connection, account_id, sources):
    results = {}
    parameters = {'account': account_id}
    if 'hyperliquid' in sources:
        results['hyperliquid'] = row(connection, '''
            SELECT wallet_address, master_wallet_address FROM hyperliquid_wallets
            WHERE account_id = :account AND environment = 'mainnet' AND is_active = 'true'
        ''', parameters)
    if 'binance' in sources:
        results['binance'] = row(connection, '''
            SELECT api_key_encrypted, secret_key_encrypted FROM binance_wallets
            WHERE account_id = :account AND environment = 'mainnet' AND is_active = 'true'
        ''', parameters)
    return results


def saved_positions(connection, account_id, source=None, symbol=None):
    items = []
    if source in (None, 'hyperliquid'):
        items.extend({'source': 'hyperliquid', 'basis': 'historical_snapshot', **value}
                     for value in _hyperliquid_positions(connection, account_id, symbol))
    if source is None:
        items.extend({'source': None, 'basis': 'account_ledger', **value} for value in rows(connection, '''
            SELECT id, symbol, CASE WHEN quantity > 0 THEN 'long' ELSE 'short' END AS side,
                quantity, available_quantity, avg_cost AS entry_price, updated_at AS observed_at
            FROM positions WHERE account_id = :account AND quantity <> 0
            AND (CAST(:symbol AS text) IS NULL OR symbol = :symbol) ORDER BY symbol, id
        ''', {'account': account_id, 'symbol': symbol}))
    return items


def _observe_positions(wallets, saved, symbol=None):
    observations = {source: observe_positions(source, wallet) for source, wallet in wallets.items()}
    items = [item for item in saved
             if observations.get(item['source'], {}).get('status') not in ('available', 'partial')]
    for observation in observations.values():
        items.extend(item for item in observation['items'] if symbol is None or item['symbol'] == symbol)
    return items, {source: value['status'] for source, value in observations.items()}


def account_positions(owner, account_id, source=None, symbol=None):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        history = saved_positions(connection, account_id, source, symbol)
        wallets = _wallets(connection, account_id, (source,) if source else ('hyperliquid', 'binance'))
    items, coverage = _observe_positions(wallets, history, symbol)
    return {'items': items, 'source': source, 'coverage': coverage}


def equity_series(connection, account_id):
    parameters = {'account': account_id}
    series = {
        'ledger': rows(connection, '''
            SELECT event_time AS observed_at, total_assets AS equity, cash AS available_balance,
                positions_value AS position_value
            FROM account_asset_snapshots WHERE account_id = :account
            ORDER BY event_time DESC, id DESC LIMIT 240
        ''', parameters),
        'hyperliquid': [],
        'binance': rows(connection, '''
            SELECT snapshot_time AS observed_at, total_margin_balance AS equity, available_balance,
                total_initial_margin AS used_margin, total_maint_margin AS maintenance_margin,
                total_unrealized_profit AS unrealized_pnl
            FROM binance_account_snapshots WHERE account_id = :account AND environment = 'mainnet'
            ORDER BY snapshot_time DESC, id DESC LIMIT 240
        ''', parameters),
    }
    if not os.environ.get('SNAPSHOT_DATABASE_URL'):
        return series, 'not_configured'
    try:
        with snapshot_engine().connect() as snapshots:
            series['hyperliquid'] = rows(snapshots, '''
                SELECT created_at AS observed_at, total_equity AS equity, available_balance,
                    used_margin, maintenance_margin
                FROM hyperliquid_account_snapshots WHERE account_id = :account AND environment = 'mainnet'
                ORDER BY created_at DESC, id DESC LIMIT 240
            ''', parameters)
    except SQLAlchemyError as error:
        log.warning('Hyperliquid equity history is unavailable: %s', type(error).__name__)
        return series, 'unavailable'
    return series, 'available'


def hourly_equity_risk(connection, account_id):
    from services.research_math import portfolio_tails

    parameters = {'account': account_id}
    def hour_marks(database, table, stamp, equity, environment=''):
        return rows(database, f"""
            SELECT DISTINCT ON (date_trunc('hour', {stamp}))
                {stamp} AS observed_at, {equity} AS equity
            FROM {table}
            WHERE account_id=:account {environment}
              AND {stamp} >= (now() AT TIME ZONE 'UTC') - INTERVAL '30 days'
              AND EXTRACT(MINUTE FROM {stamp}) >= 50
            ORDER BY date_trunc('hour', {stamp}) DESC, {stamp} DESC, id DESC
        """, parameters)

    mainnet = "AND environment='mainnet'"
    history = {
        'ledger': hour_marks(connection, 'account_asset_snapshots', 'event_time', 'total_assets'),
        'binance': hour_marks(connection, 'binance_account_snapshots', 'snapshot_time', 'total_margin_balance', mainnet),
        'hyperliquid': [],
    }
    if os.environ.get('SNAPSHOT_DATABASE_URL'):
        try:
            with snapshot_engine().connect() as snapshots:
                history['hyperliquid'] = hour_marks(snapshots, 'hyperliquid_account_snapshots', 'created_at', 'total_equity', mainnet)
        except SQLAlchemyError as error:
            log.warning('Hyperliquid equity history is unavailable: %s', type(error).__name__)
    return portfolio_tails(history)


def exchange_fills(account_id):
    if not os.environ.get('SNAPSHOT_DATABASE_URL'):
        return {'status': 'not_configured', 'items': []}
    try:
        with snapshot_engine().connect() as connection:
            fills = rows(connection, '''
                SELECT id, symbol, side, quantity, price, leverage, order_id, order_status AS state,
                    trade_value, fee, trade_time AS observed_at
                FROM hyperliquid_trades WHERE account_id = :account AND environment = 'mainnet'
                    AND order_status = 'filled'
                ORDER BY trade_time DESC, id DESC LIMIT 100
            ''', {'account': account_id})
    except SQLAlchemyError as error:
        log.warning('Exchange fill history is unavailable: %s', type(error).__name__)
        return {'status': 'unavailable', 'items': []}
    return {'status': 'available', 'items': fills}


def venue_balance(source,wallet):
    from services.trading_engines.live_risk_observation import _balance
    if wallet is None:
        return {'status':'not_configured','observation':None}
    try:
        return {'status':'available','observation':_balance(source,wallet)}
    except (RequestException,InvalidToken,InvalidOperation,KeyError,OSError,TypeError,ValueError):
        return {'status':'unavailable','observation':None}


def portfolio(owner, account_id):
    from services.trading_execution_identity import _wallet
    parameters = {'account': account_id}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        account = row(connection, '''
            SELECT id, name, account_type, engine_type, execution_mode, market_type, is_active = 'true' AS is_active,
                auto_trading_enabled = 'true' AS auto_trading_enabled, currency.initial_capital,
                currency.current_cash, currency.frozen_cash
            FROM accounts AS currency WHERE id = :account
        ''', parameters)
        series, snapshot_status = equity_series(connection, account_id)
        held = saved_positions(connection, account_id)
        wallets = _wallets(connection, account_id, ('hyperliquid', 'binance'))
        balance_wallets={source:_wallet(connection,source,parameters) for source in ('hyperliquid','binance')}
        decisions=rows(connection, '''
            WITH recent AS MATERIALIZED (
                SELECT run_id,agent_key,status,started_at,finished_at,error_code,prompt_metadata
                FROM agent_runs WHERE account_id=:account AND agent_key IN ('analysis','decision')
                ORDER BY started_at DESC NULLS LAST,run_id LIMIT 20
            )
            SELECT run_id,agent_key,status,started_at,finished_at,error_code,
                coalesce(prompt_metadata->'professional_receipt'->>'actual_model',
                         prompt_metadata #>> '{provider_requests,0,receipt,actual_model}') AS actual_model,
                prompt_metadata->'result' AS result
            FROM recent ORDER BY started_at DESC NULLS LAST,run_id
        ''',parameters)
        orders = rows(connection, '''
            SELECT id, order_no, symbol, market, side, order_type, price, quantity, filled_quantity,
                status AS state, leverage, reduce_only = 'true' AS reduce_only,
                hyperliquid_environment AS environment, created_at AS observed_at
            FROM orders WHERE account_id = :account ORDER BY created_at DESC, id DESC LIMIT 100
        ''', parameters)
        fills = rows(connection, '''
            SELECT t.id, t.order_id, t.symbol, t.market, t.side, t.price, t.quantity,
                t.commission AS fee, t.hyperliquid_environment AS environment, t.trade_time AS observed_at
            FROM trades AS t JOIN orders AS o ON o.id = t.order_id AND o.account_id = t.account_id
            WHERE t.account_id = :account ORDER BY t.trade_time DESC, t.id DESC LIMIT 100
        ''', parameters)
    with ThreadPoolExecutor(max_workers=5) as pool:
        position_task = pool.submit(_observe_positions, wallets, held)
        order_tasks = {source: pool.submit(observe_open_orders, source, wallet) for source, wallet in wallets.items()}
        balance_tasks={source:pool.submit(venue_balance,source,wallet) for source,wallet in balance_wallets.items()}
        held, coverage = position_task.result()
        open_orders = {source: task.result() for source, task in order_tasks.items()}
        balances={source:task.result() for source,task in balance_tasks.items()}
        for source in ('hyperliquid','binance'):
            open_orders.setdefault(source,{'status':'not_configured','items':[]})
            coverage.setdefault(source,'not_configured')
    return {'account': account, 'equity_history': series, 'hyperliquid_equity': snapshot_status,
            'positions': held, 'position_coverage': coverage,
            'orders': orders, 'open_orders': open_orders, 'fills': fills, 'exchange_fills': exchange_fills(account_id),
            'venue_balances':balances,'decisions':decisions}


def portfolio_overview(owner):
    """Owned dashboard accounts, with each venue and ledger shown separately."""
    with read_engine().connect() as connection:
        accounts=rows(connection,"""
            SELECT a.id,a.name,a.engine_type,a.execution_mode,a.market_type,a.is_active='true' AS is_active,
                   a.initial_capital,a.show_on_dashboard
            FROM accounts a JOIN users u ON u.id=a.user_id
            WHERE a.user_id=:owner AND NOT a.is_deleted AND u.is_active='true' AND a.market_type='CRYPTO'
            ORDER BY a.id
        """,{'owner':owner})
        ids=[item['id'] for item in accounts]
        if not ids:
            return {'items':[],'hyperliquid_equity':'not_configured'}
        ledgers=rows(connection,"""
            SELECT DISTINCT ON (account_id) account_id,event_time AS observed_at,
                total_assets AS equity,cash AS available_balance
            FROM account_asset_snapshots WHERE account_id=ANY(:ids)
            ORDER BY account_id,event_time DESC,id DESC
        """,{'ids':ids})
        binance=rows(connection,"""
            SELECT DISTINCT ON (account_id) account_id,snapshot_time AS observed_at,
                total_margin_balance AS equity,available_balance,total_initial_margin AS used_margin
            FROM binance_account_snapshots WHERE account_id=ANY(:ids) AND environment='mainnet'
            ORDER BY account_id,snapshot_time DESC,id DESC
        """,{'ids':ids})
    hyperliquid=[]
    status='not_configured'
    if os.environ.get('SNAPSHOT_DATABASE_URL'):
        try:
            with snapshot_engine().connect() as connection:
                hyperliquid=rows(connection,"""
                    SELECT DISTINCT ON (account_id) account_id,created_at AS observed_at,total_equity AS equity,
                        available_balance,used_margin FROM hyperliquid_account_snapshots
                    WHERE account_id=ANY(:ids) AND environment='mainnet'
                    ORDER BY account_id,created_at DESC,id DESC
                """,{'ids':ids})
            status='available'
        except SQLAlchemyError:
            status='unavailable'
    observations={source:{row['account_id']:row for row in data}
                  for source,data in [('ledger',ledgers),('binance',binance),('hyperliquid',hyperliquid)]}
    return {'items':[{**account,'equity':{source:records.get(account['id']) for source,records in observations.items()}}
                     for account in accounts],'hyperliquid_equity':status}

@cache
def notification_engine(key):
    return create_engine(os.environ[key], poolclass=NullPool, connect_args={'connect_timeout': 5})


@asynccontextmanager
async def portfolio_notifications(account_id=None):
    """Optional committed source notifications; snapshots remain the authority."""
    listeners = []
    try:
        if os.getenv('QUANT_PORTFOLIO_NOTIFY_ENABLED') == 'true':
            keys = ['DATABASE_URL']
            if os.getenv('SNAPSHOT_DATABASE_URL'):
                keys.append('SNAPSHOT_DATABASE_URL')
            for key in keys:
                connection = None
                try:
                    connection = await asyncio.to_thread(notification_engine(key).raw_connection)
                    driver = connection.driver_connection
                    driver.autocommit = True
                    with driver.cursor() as cursor:
                        cursor.execute('LISTEN omb_portfolio_changed')
                    listeners.append(connection)
                except (SQLAlchemyError, PostgresError, OSError):
                    if connection is not None:
                        connection.invalidate()
                        connection.close()
                    log.warning('Portfolio notifications unavailable')
        async def wait(account_ids=None):
            deadline = time.monotonic() + 10
            while listeners and time.monotonic() < deadline:
                changed = False
                for connection in list(listeners):
                    try:
                        driver = connection.driver_connection
                        driver.poll()
                        notifications = driver.notifies[:]
                        driver.notifies.clear()
                        changed = changed or any(item.payload == str(account_id) if account_id is not None else
                                                 item.payload in (account_ids or set()) for item in notifications)
                    except (SQLAlchemyError, PostgresError, OSError):
                        listeners.remove(connection)
                        connection.invalidate()
                        connection.close()
                if changed:
                    await asyncio.sleep(.5)
                    return
                await asyncio.sleep(.5)
            remaining = deadline - time.monotonic()
            if remaining > 0:
                await asyncio.sleep(remaining)
        yield wait
    finally:
        for connection in listeners:
            # Discard the dedicated LISTEN session rather than returning its subscription to the pool.
            connection.invalidate()
            connection.close()
