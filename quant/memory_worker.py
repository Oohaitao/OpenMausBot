"""Deliver staged research memories using event-first wakeup and bounded fallback recovery."""
import logging
import os
import select
import time

from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import write_cache
from services.gbrain_client import MemoryRateLimited
from services.quant_memory import (
    MEMORY_EVENT_CHANNEL,
    MemoryUnavailable,
    deliver_pending_memory,
    next_memory_work_due,
    recover_cycle_memory,
    recover_equity_reflection_memory,
    recover_outcome_memory,
    recover_reflection_memory,
    recover_research_memory,
)


log = logging.getLogger(__name__)

# Historical gap recovery runs on startup and every 10 minutes thereafter;
# revocations, corrections, forgets, and pending deliveries wake immediately via NOTIFY.
RECOVERY_INTERVAL_SECONDS = max(60, int(os.getenv('QUANT_MEMORY_RECOVERY_INTERVAL_SECONDS', '600')))
HEARTBEAT_POLL_SECONDS = max(5, int(os.getenv('QUANT_MEMORY_HEARTBEAT_POLL_SECONDS', '60')))


class MemoryEventListener:
    """Listens on PostgreSQL LISTEN/NOTIFY for immediate revoke/forget/pending wakeups."""

    def __init__(self, channel=MEMORY_EVENT_CHANNEL):
        self.channel = channel
        self._conn = None

    def _connect(self):
        if self._conn is not None:
            return self._conn
        try:
            raw = read_engine().raw_connection()
            driver = getattr(raw, 'driver_connection', raw)
            if getattr(driver, 'autocommit', None) is not True:
                driver.set_isolation_level(0)
            with driver.cursor() as cursor:
                cursor.execute(f'LISTEN {self.channel}')
            self._conn = raw
        except (SQLAlchemyError, OSError, AttributeError) as error:
            log.warning('Memory event listener unavailable (%s); using bounded poll fallback', type(error).__name__)
            self.close()
        return self._conn

    def wait(self, timeout, stopped):
        """Wait for a memory event, stop signal, or timeout. Returns True if woken by an event."""
        timeout = max(0.0, float(timeout))
        if stopped.is_set():
            return False
        raw = self._connect()
        if raw is None:
            stopped.wait(timeout)
            return False
        driver = getattr(raw, 'driver_connection', raw)
        deadline = time.monotonic() + timeout
        while not stopped.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            step = min(1.0, remaining)
            try:
                readable, _, _ = select.select([driver], [], [], step)
            except (OSError, ValueError) as error:
                log.warning('Memory event select failed (%s); resetting listener', type(error).__name__)
                self.close()
                stopped.wait(min(5.0, max(0.0, deadline - time.monotonic())))
                return False
            if readable:
                try:
                    driver.poll()
                except (OSError, ValueError) as error:
                    log.warning('Memory event poll failed (%s); resetting listener', type(error).__name__)
                    self.close()
                    return False
                if getattr(driver, 'notifies', None):
                    driver.notifies.clear()
                    return True
        return False

    def close(self):
        if self._conn is not None:
            try:
                invalidate = getattr(self._conn, 'invalidate', None)
                if callable(invalidate):
                    invalidate()
                else:
                    self._conn.close()
            except Exception:
                pass
            self._conn = None


def _drain_pending():
    drained = False
    while deliver_pending_memory():
        drained = True
        write_cache('quant:worker:memory', {'observed_at': int(time.time())}, 180)
    return drained


def _run_historical_recoveries():
    cycle_recovered = recover_cycle_memory()
    recovered = recover_reflection_memory()
    outcome_recovered = recover_outcome_memory()
    equity_recovered = recover_equity_reflection_memory()
    research_recovered = recover_research_memory()
    if research_recovered:
        log.info("Recovered missing private research memory from a terminal research job")
    return bool(cycle_recovered or recovered or outcome_recovered or equity_recovered or research_recovered)


def run_memory_iteration(last_recovery_at, *, force_recovery=False, event_woke=False, recovery_interval=RECOVERY_INTERVAL_SECONDS, heartbeat_poll=HEARTBEAT_POLL_SECONDS):
    """Run one event-first iteration and return (updated_last_recovery_at, next_wait_seconds)."""
    now_mono = time.monotonic()
    due_info = {'due_now': True, 'next_due_at': None}
    if event_woke or force_recovery:
        _drain_pending()
    else:
        due_info = next_memory_work_due()
        if due_info['due_now']:
            _drain_pending()

    if force_recovery or last_recovery_at is None or (now_mono - last_recovery_at) >= recovery_interval:
        if _run_historical_recoveries():
            _drain_pending()
        last_recovery_at = time.monotonic()

    write_cache('quant:worker:memory', {'observed_at': int(time.time())}, 180)

    next_recovery_in = max(1.0, recovery_interval - (time.monotonic() - last_recovery_at))
    wait_seconds = min(float(heartbeat_poll), next_recovery_in)
    next_due_at = due_info.get('next_due_at')
    if next_due_at is not None:
        wait_seconds = min(wait_seconds, max(1.0, next_due_at - time.time()))
    return last_recovery_at, wait_seconds


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("memory_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not os.getenv('QUANT_MEMORY_WRITE_DATABASE_URL', '').strip():
        raise SystemExit('The memory writer database is not configured')
    listener = MemoryEventListener()
    last_recovery_at = None
    force_recovery = True
    event_woke = False
    try:
        while not stopped.is_set():
            wait_seconds = 5.0
            try:
                last_recovery_at, wait_seconds = run_memory_iteration(
                    last_recovery_at,
                    force_recovery=force_recovery,
                    event_woke=event_woke,
                )
                force_recovery = False
            except MemoryRateLimited as error:
                resume = time.time() + error.retry_after
                while not stopped.is_set() and time.time() < resume:
                    write_cache('quant:worker:memory', {'observed_at': int(time.time()), 'retry_at': int(resume)}, 180)
                    stopped.wait(max(0, min(60, resume - time.time())))
                event_woke = True
                continue
            except (MemoryUnavailable, SQLAlchemyError) as error:
                log.warning('GBrain memory delivery cycle unavailable (%s)', type(error).__name__)
                write_cache('quant:worker:memory', {'observed_at': int(time.time()), 'error': type(error).__name__}, 180)
                wait_seconds = 5.0
            event_woke = listener.wait(wait_seconds, stopped)
    finally:
        listener.close()


if __name__ == '__main__':
    main()
