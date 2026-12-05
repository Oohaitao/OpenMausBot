"""Existing native cycle scheduler; LIVE lane is opt-in and shares the original account lease."""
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
from services.trading_engines.live_execution_gate import dispatch_enabled
from services.trading_engines.live_cycle import run_live_cycle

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
            WHERE a.market_type='CRYPTO' AND a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='SHADOW'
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
    equity=None
    if os.getenv('QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED','false').lower()=='true':
        from services.trading_plans.equity_shadow import reconcile
        with read_engine().connect() as connection:
            rows=connection.execute(text("""
                SELECT DISTINCT a.id,a.user_id FROM accounts a
                JOIN users u ON u.id=a.user_id JOIN adaptive_trading_plans p ON p.account_id=a.id
                WHERE a.market_type='US_EQUITY' AND a.execution_mode='SHADOW'
                  AND NOT a.is_deleted AND u.is_active='true' AND p.market_type='US_EQUITY'
                  AND (p.state IN ('ENTRY_PENDING','POSITION_OPEN','EXIT_PENDING')
                    OR (p.state='CLOSED' AND p.payload->>'instrument_type'='PERPETUAL'
                        AND p.payload->>'funding_status' IS DISTINCT FROM 'COMPLETE'))
            """)).mappings().all()
        equity={'accounts':len(rows),'processed':0,'failures':0}
        for row in rows:
            try:
                reconcile(row['user_id'],row['id'])
                equity['processed']+=1
            except (ValueError,KeyError,SQLAlchemyError,ClickHouseError,RedisError,OSError) as error:
                equity['failures']+=1
                log.warning('Equity shadow reconciliation unavailable account %s (%s)',row['id'],type(error).__name__)
        failures+=equity['failures']
    return {'accounts':len(accounts),'processed':processed,'failures':failures,
            **({'equity_reconciliation':equity} if equity is not None else {})}



def tick_live(token_budget):
    if not dispatch_enabled():
        raise ValueError('LIVE_EXECUTION_DISABLED')
    client=market_redis()
    if client is None:
        raise ValueError('LIVE_CYCLE_LEASE_UNAVAILABLE')
    with read_engine().connect() as connection:
        accounts=connection.execute(text("""
            SELECT a.id,a.user_id,s.values FROM accounts a
            JOIN adaptive_account_settings s ON s.account_id=a.id
            JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
            JOIN users u ON u.id=a.user_id
            WHERE a.market_type='CRYPTO' AND a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='LIVE'
              AND a.is_active='true' AND NOT a.is_deleted AND u.is_active='true'
            ORDER BY a.id
        """)).mappings().all()
    processed=failures=0
    namespace=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')
    for row in accounts:
        if not dispatch_enabled():
            break
        try:
            settings=MatchSettings.model_validate(row['values'])
            if not settings.auto_match:
                continue
            account=row['id']
            width=TIMEFRAMES[settings.execution_timeframe]
            for symbol in settings.symbols:
                if not dispatch_enabled():
                    break
                lease=client.lock(f'{namespace}:cycle:{account}',timeout=width+30,blocking_timeout=0)
                if not lease.acquire(blocking=False):
                    continue
                try:
                    result=run_live_cycle(row['user_id'],account,symbol,lease=lease,token_budget=token_budget)
                    processed+=int(result.get('reason')!='CYCLE_ALREADY_RECORDED')
                    failures+=int(result['status'] in ('BLOCKED','ERROR'))
                finally:
                    if lease.owned():
                        lease.release()
        except (ValueError,KeyError,TypeError,RuntimeError,SQLAlchemyError,ClickHouseError,RedisError,OSError) as error:
            failures+=1
            log.warning('Live cycle unavailable account %s (%s)',row['id'],type(error).__name__)
    return {'accounts':len(accounts),'processed':processed,'failures':failures}


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("shadow_cycle_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    shadow=os.getenv('QUANT_SHADOW_DISPATCH_OWNER')=='openmausbot'
    live=dispatch_enabled()
    if not (shadow or live):
        raise SystemExit('Native cycle dispatcher is not configured')
    if not os.getenv('QUANT_TRADING_WRITE_DATABASE_URL') or market_redis() is None:
        raise SystemExit('Native cycle dispatcher prerequisites are not configured')
    if shadow and os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')!='openmausbot':
        raise SystemExit('Native shadow risk dispatcher is not configured')
    if live and any(os.getenv(key)!='openmausbot' for key in (
            'QUANT_LIVE_CAPITAL_OWNER','QUANT_LIVE_RISK_OBSERVATION_OWNER','QUANT_LIVE_RECONCILIATION_OWNER')):
        raise SystemExit('Native LIVE capital, risk and reconciliation owners must be configured')
    shadow_budget=int(os.environ['QUANT_SHADOW_CYCLE_TOKEN_BUDGET']) if shadow else None
    live_budget=int(os.environ['QUANT_LIVE_CYCLE_TOKEN_BUDGET']) if live else None
    if (shadow and shadow_budget<=0) or (live and live_budget<=0):
        raise SystemExit('An explicit positive cycle token budget is required')
    while not stopped.is_set() and ((shadow and os.getenv('QUANT_SHADOW_DISPATCH_OWNER')=='openmausbot') or (live and dispatch_enabled())):
        started=time.monotonic()
        reports={}
        if shadow and os.getenv('QUANT_SHADOW_DISPATCH_OWNER')=='openmausbot':
            try:
                reports['shadow']=tick(shadow_budget)
            except (ValueError,SQLAlchemyError,RedisError,OSError) as error:
                reports['shadow']={'failures':1,'error':type(error).__name__}
        if live and dispatch_enabled():
            try:
                reports['live']=tick_live(live_budget)
            except (ValueError,SQLAlchemyError,RedisError,OSError) as error:
                reports['live']={'failures':1,'error':type(error).__name__}
        # Preserve existing monitoring key; distinguish the two real modes.
        summary=reports.get('shadow') or reports.get('live') or {}
        failures=sum(report.get('failures',0) for report in reports.values())
        write_cache(HEARTBEAT,{'observed_at':int(time.time()),**summary,'modes':reports,
            'error':'CYCLE_PARTIAL_FAILURE' if failures else None},90)
        stopped.wait(max(1,15-(time.monotonic()-started)))


if __name__=='__main__':
    main()
