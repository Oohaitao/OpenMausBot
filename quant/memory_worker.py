"""Deliver staged research memories using the original bounded receipt queue."""
import logging
import os
import time

from sqlalchemy.exc import SQLAlchemyError

from services.canonical_market.realtime_cache import write_cache
from services.gbrain_client import MemoryRateLimited
from services.quant_memory import (
    MemoryUnavailable, deliver_pending_memory, recover_cycle_memory, recover_equity_reflection_memory, recover_outcome_memory, recover_reflection_memory, recover_research_memory,
)


log = logging.getLogger(__name__)


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("memory_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not os.getenv('QUANT_MEMORY_WRITE_DATABASE_URL', '').strip():
        raise SystemExit('The memory writer database is not configured')
    while not stopped.is_set():
        try:
            # Drain the durable queue before recovering historical gaps.
            if deliver_pending_memory():
                write_cache('quant:worker:memory', {'observed_at': int(time.time())}, 180)
                continue
            cycle_recovered = recover_cycle_memory()
            recovered = recover_reflection_memory()
            outcome_recovered = recover_outcome_memory()
            equity_recovered = recover_equity_reflection_memory()
            research_recovered = recover_research_memory()
            if research_recovered:
                log.info("Recovered missing private research memory from a terminal research job")
            write_cache('quant:worker:memory', {'observed_at': int(time.time())}, 180)
            if cycle_recovered or recovered or outcome_recovered or equity_recovered or research_recovered:
                continue
        except MemoryRateLimited as error:
            resume = time.time() + error.retry_after
            while not stopped.is_set() and time.time() < resume:
                write_cache('quant:worker:memory', {'observed_at': int(time.time()), 'retry_at': int(resume)}, 180)
                stopped.wait(max(0, min(60, resume - time.time())))
            continue
        except (MemoryUnavailable, SQLAlchemyError) as error:
            log.warning('GBrain memory delivery cycle unavailable (%s)', type(error).__name__)
            write_cache('quant:worker:memory', {'observed_at': int(time.time()), 'error': type(error).__name__}, 180)
        stopped.wait(5)


if __name__ == '__main__':
    main()
