"""Independent account risk lanes for the extracted simulation engine."""
import logging
import os
import threading
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import market_redis, write_cache
from services.evidence_hash import digest
from services.shadow_admission import record_observation
from services.strategy_schema import MatchSettings
from services.trading_plans.shadow_reconciliation import reconcile_account
from services.trading_plans.shadow_risk_evidence import assess, heartbeat_key
from services.trading_plans.shadow_portfolio import plans_for_account
from services.trading_risk_policy import configured_limits, runtime_policy
from services.trading_settings import trading_write_engine

log=logging.getLogger(__name__)
HEARTBEAT='quant:worker:shadow-risk'
SCOPE_SQL="""
    FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
    JOIN users u ON u.id=a.user_id
    WHERE a.market_type='CRYPTO' AND a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='SHADOW'
      AND a.is_deleted IS FALSE AND u.is_active='true'
      AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=a.id AND m.enabled IS TRUE)
"""
FAILURES=(ValueError,KeyError,SQLAlchemyError,ClickHouseError,RedisError,OSError)


def owns_dispatch():
    return os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')=='openmausbot'


def tick_account(owner,account,previous_completed,previous_observation):
    client=market_redis()
    if client is None:
        raise ValueError('SHADOW_RISK_LEASE_UNAVAILABLE')
    started=time.monotonic()
    namespace=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')
    with client.lock(f'{namespace}:cycle:risk:{account}',timeout=60,blocking_timeout=0) as lease:
        with trading_write_engine().begin() as connection:
            row=connection.execute(text("""
                SELECT a.initial_capital,a.max_leverage,a.is_active,s.values,s.revision
            """+SCOPE_SQL+" AND a.id=:account AND a.user_id=:owner FOR UPDATE OF a,s"),
                {'owner':owner,'account':account}).mappings().one_or_none()
            if row is None or not owns_dispatch():
                raise ValueError('SHADOW_RISK_SCOPE_CHANGED')
            settings=MatchSettings.model_validate(row['values'])
            limits=configured_limits(connection,account,settings.market_source,row['max_leverage'])
            rules=runtime_policy(limits,row['max_leverage'])
            allow_new=row['is_active']=='true' and settings.auto_match
            reconciled=reconcile_account(connection,owner,account,allow_new_risk=allow_new)
            if not lease.owned():
                raise ValueError('SHADOW_RISK_LEASE_LOST')
        # Protection reductions must remain committed even if the later
        # independent capital assessment refuses new risk.
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            evidence=assess(plans_for_account(connection,account),row['initial_capital'],rules)
        if not lease.owned() or not owns_dispatch():
            raise ValueError('SHADOW_RISK_LEASE_LOST')
        completed=time.monotonic()
        elapsed=completed-started
        gap=completed-previous_completed if previous_completed is not None else elapsed
        proof={'account_id':account,'scope':'NATIVE_SHADOW','completed_at':time.time(),
               'configuration_revision':str(row['revision']),'duration_seconds':elapsed,'completed_check_gap_seconds':gap,'policy_hash':digest(rules.model_dump()),
               'ready':bool(allow_new and reconciled['caught_up'] and max(elapsed,gap)<=rules.risk_max_delay_seconds),
               'reconciliation':reconciled,'capital':evidence}
        observation=previous_observation
        if proof['ready'] and (observation is None or completed-observation>=rules.reconcile_interval_seconds):
            with trading_write_engine().begin() as connection:
                record_observation(connection,owner,account,observed_at=int(proof['completed_at']),
                    continuous=observation is not None and completed-observation<=120,
                    expected_revision=row['revision'],expected_policy_hash=proof['policy_hash'])
                if not lease.owned():
                    raise ValueError('SHADOW_RISK_LEASE_LOST')
                if time.monotonic()-started>rules.risk_max_delay_seconds:
                    raise ValueError('SHADOW_RISK_OBSERVATION_EXPIRED')
            observation=completed
        elif not proof['ready']:
            observation=None
        write_cache(heartbeat_key(account),proof,max(1,int(rules.risk_heartbeat_timeout_seconds)))
        return completed,rules.risk_tick_interval_seconds,proof['ready'],observation


class ShadowRiskRuntime:
    def __init__(self, stopped):
        self.lanes={}
        self.stopped=stopped
        self.results={}
        self.lock=threading.Lock()

    def account_loop(self,owner,account,stop):
        last=None
        observation=None
        interval=1
        while not stop.is_set() and not self.stopped.is_set() and owns_dispatch():
            try:
                last,interval,ready,observation=tick_account(owner,account,last,observation)
                state={'account_id':account,'ready':ready,'observed_at':time.time()}
            except FAILURES as error:
                observation=None
                state={'account_id':account,'ready':False,'error':type(error).__name__,'observed_at':time.time()}
                write_cache(heartbeat_key(account),{**state,'scope':'NATIVE_SHADOW','completed_at':time.time()},5)
                log.warning('Shadow risk account %s unavailable (%s)',account,type(error).__name__)
            with self.lock:
                self.results[account]=state
            stop.wait(interval)

    def run(self):
        while owns_dispatch() and not self.stopped.is_set():
            try:
                with read_engine().connect() as connection:
                    rows=connection.execute(text("SELECT a.id,a.user_id "+SCOPE_SQL)).mappings().all()
                active={row['id'] for row in rows}
                for account,(lane,stop) in list(self.lanes.items()):
                    if account not in active:
                        stop.set()
                    if not lane.is_alive():
                        del self.lanes[account]
                        with self.lock:
                            self.results.pop(account,None)
                for row in rows:
                    account=row['id']
                    if account not in self.lanes:
                        stop=threading.Event()
                        lane=threading.Thread(target=self.account_loop,args=(row['user_id'],account,stop),daemon=True)
                        self.lanes[account]=(lane,stop)
                        lane.start()
                with self.lock:
                    statuses=[value for account,value in self.results.items() if account in active]
                ready=sum(bool(value['ready']) and time.time()-value['observed_at']<=60 for value in statuses)
                write_cache(HEARTBEAT,{'observed_at':int(time.time()),'accounts':len(active),
                    'ready_accounts':ready,'error':'RISK_ACCOUNTS_NOT_READY' if ready<len(active) else None},15)
            except FAILURES as error:
                write_cache(HEARTBEAT,{'observed_at':int(time.time()),'error':type(error).__name__},15)
            self.stopped.wait(1)


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("shadow_risk_worker")
    if not owns_dispatch() or not os.getenv('QUANT_TRADING_WRITE_DATABASE_URL') or not market_redis():
        raise SystemExit('Native shadow risk dispatcher is not configured')
    from services.service_health import worker_stop_event
    runtime=ShadowRiskRuntime(worker_stop_event())
    try:
        runtime.run()
    finally:
        runtime.stopped.set()
        for lane,stop in runtime.lanes.values():
            stop.set()
        for lane,stop in runtime.lanes.values():
            lane.join()


if __name__=='__main__':
    main()
