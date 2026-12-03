"""Independent authenticated risk observations, never exchange write authority."""
import logging
import os
import threading
import time

from cryptography.fernet import InvalidToken
from redis.exceptions import RedisError
from requests.exceptions import RequestException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import market_redis,write_cache
from services.trading_engines.live_risk_observation import heartbeat_key,observe_account
from services.trading_engines.live_capital import owns_capital,refresh_capital

log=logging.getLogger(__name__)
HEARTBEAT='quant:worker:live-risk-observation'
FAILURES=(ValueError,KeyError,TypeError,InvalidToken,RequestException,SQLAlchemyError,RedisError,OSError)


def owns_dispatch():
    return os.getenv('QUANT_LIVE_RISK_OBSERVATION_OWNER')=='openmausbot'


class Runtime:
    def __init__(self, stopped):
        self.stopped=stopped
        self.lanes={}
        self.results={}
        self.lock=threading.Lock()

    def lane(self,owner,account,stop):
        previous=None
        interval=1
        while owns_dispatch() and not stop.is_set():
            started=time.monotonic()
            try:
                if owns_capital():
                    namespace=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')
                    lease=market_redis().lock(f'{namespace}:cycle:risk:{account}',timeout=120,blocking_timeout=0)
                    if not lease.acquire(blocking=False):
                        stop.wait(interval)
                        continue
                    try:
                        refresh_capital(owner,account,lease=lease)
                    finally:
                        if lease.owned():
                            lease.release()
                report=observe_account(owner,account)
                completed=time.monotonic()
                # A completed observation can still be too slow or stale.
                gap=completed-previous if previous is not None else completed-started
                previous=completed
                report['completed_check_gap_seconds']=gap
                max_delay=float(os.getenv('ADAPTIVE_RISK_MAX_DELAY_SECONDS','30'))
                if gap>max_delay:
                    report['checks_passed']=False
                    report['blockers']=sorted(set(report['blockers']+['LIVE_RISK_OBSERVATION_GAP']))
                interval=float(os.getenv('ADAPTIVE_RISK_TICK_SECONDS','1'))
            except FAILURES as error:
                previous=None
                report={'scope':'NATIVE_LIVE_OBSERVATION','account_id':account,'completed_at':time.time(),
                        'checks_passed':False,'orders_authorized':False,
                        'blockers':['LIVE_RISK_OBSERVATION_UNAVAILABLE'],'error':type(error).__name__}
                log.warning('Live risk observation unavailable for account %s (%s)',account,type(error).__name__)
            if stop.is_set() or not owns_dispatch():
                return
            ttl=max(1,int(float(os.getenv('ADAPTIVE_RISK_HEARTBEAT_SECONDS','60'))))
            write_cache(heartbeat_key(account),report,ttl)
            with self.lock:
                self.results[account]={'checks_passed':report['checks_passed'],'observed_at':time.time()}
            stop.wait(max(.1,interval-(time.monotonic()-started)))

    def run(self):
        while not self.stopped.is_set() and owns_dispatch():
            try:
                with read_engine().connect() as connection:
                    rows=connection.execute(text("""
                        SELECT a.id,a.user_id FROM accounts a JOIN adaptive_live_mandates m
                          ON m.account_id=a.id AND m.owner_id=a.user_id
                        WHERE a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='LIVE' AND NOT a.is_deleted
                        ORDER BY a.id
                    """)).mappings().all()
                active={row['id'] for row in rows}
                for account,(thread,stop) in list(self.lanes.items()):
                    if account not in active:
                        stop.set()
                    if not thread.is_alive():
                        del self.lanes[account]
                        with self.lock:
                            self.results.pop(account,None)
                for row in rows:
                    account=row['id']
                    if account not in self.lanes:
                        stop=threading.Event()
                        thread=threading.Thread(target=self.lane,args=(row['user_id'],account,stop),daemon=True)
                        self.lanes[account]=(thread,stop)
                        thread.start()
                with self.lock:
                    observed=[value for account,value in self.results.items() if account in active
                              and time.time()-value['observed_at']<=float(os.getenv('ADAPTIVE_RISK_HEARTBEAT_SECONDS','60'))]
                passed=sum(bool(value['checks_passed']) for value in observed)
                write_cache(HEARTBEAT,{'observed_at':int(time.time()),'accounts':len(active),
                    'observed_accounts':len(observed),'passed_accounts':passed,
                    'error':'LIVE_RISK_OBSERVATIONS_INCOMPLETE' if passed<len(active) else None},15)
            except FAILURES as error:
                write_cache(HEARTBEAT,{'observed_at':int(time.time()),'error':type(error).__name__},15)
            self.stopped.wait(1)


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("live_risk_observation_worker")
    if not owns_dispatch() or market_redis() is None:
        raise SystemExit('Live risk observation is not configured')
    from services.service_health import worker_stop_event
    runtime=Runtime(worker_stop_event())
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
