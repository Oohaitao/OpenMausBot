"""Explicitly owned native SHADOW cycles; never an exchange execution worker."""
import logging
import os
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import market_redis, write_cache
from services.strategy_schema import MatchSettings, TIMEFRAMES
from services.trading_plans.shadow_cycle import require_dispatch, run_shadow_cycle

log = logging.getLogger(__name__)
HEARTBEAT = 'quant:worker:shadow-cycle'


def tick(token_budget):
    require_dispatch()
    client = market_redis()
    if client is None:
        raise ValueError('SHADOW_CYCLE_LEASE_UNAVAILABLE')
    with read_engine().connect() as connection:
        accounts = connection.execute(text("""
            SELECT a.id,a.user_id,s.values FROM accounts a
            JOIN adaptive_account_settings s ON s.account_id=a.id
            JOIN users u ON u.id=a.user_id
            WHERE a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='SHADOW'
              AND a.is_active='true' AND a.is_deleted IS FALSE AND u.is_active='true'
              AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m
                              WHERE m.account_id=a.id AND m.enabled IS TRUE)
            ORDER BY a.id
        """)).mappings().all()
    processed = failures = 0
    namespace = os.getenv('ADAPTIVE_NAMESPACE', 'alpha:adaptive')
    for row in accounts:
        try:
            settings = MatchSettings.model_validate(row['values'])
            if not settings.auto_match:
                continue
            account = row['id']
            width = TIMEFRAMES[settings.execution_timeframe]
            for symbol in settings.symbols:
                require_dispatch()
                lease = client.lock(f'{namespace}:cycle:{account}', timeout=width+30, blocking_timeout=0)
                if not lease.acquire(blocking=False):
                    continue
                try:
                    result = run_shadow_cycle(row['user_id'],account,symbol,settings.market_source,
                                              lease=lease,token_budget=token_budget)
                    processed += int(result.get('reason')!='CYCLE_ALREADY_RECORDED')
                    failures += int(result['status'] in ('BLOCKED','ERROR'))
                finally:
                    if lease.owned():
                        lease.release()
        except (ValueError,KeyError,SQLAlchemyError,ClickHouseError,RedisError,OSError) as error:
            failures += 1
            log.warning('Shadow cycle unavailable account %s (%s)',row['id'],type(error).__name__)
    return {'accounts':len(accounts),'processed':processed,'failures':failures}


def main():
    logging.basicConfig(level=logging.INFO)
    require_dispatch()
    if (os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')!='openmausbot'
            or not os.getenv('QUANT_TRADING_WRITE_DATABASE_URL') or market_redis() is None):
        raise SystemExit('Native shadow dispatcher prerequisites are not configured')
    token_budget = int(os.environ['QUANT_SHADOW_CYCLE_TOKEN_BUDGET'])
    if token_budget <= 0:
        raise SystemExit('An explicit positive shadow cycle token budget is required')
    while os.getenv('QUANT_SHADOW_DISPATCH_OWNER')=='openmausbot':
        started=time.monotonic()
        try:
            result=tick(token_budget)
            write_cache(HEARTBEAT,{'observed_at':int(time.time()),**result,
                'error':'SHADOW_CYCLE_PARTIAL_FAILURE' if result['failures'] else None},90)
        except (ValueError,SQLAlchemyError,RedisError,OSError) as error:
            write_cache(HEARTBEAT,{'observed_at':int(time.time()),'error':type(error).__name__},90)
        time.sleep(max(1,15-(time.monotonic()-started)))


if __name__=='__main__':
    main()
