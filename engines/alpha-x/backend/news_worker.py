"""Run source collection independently of the private quant HTTP service."""
import logging
import os
import time
from threading import Event

from services.canonical_market.realtime_cache import read_cache, write_cache
from services.news_collection import collect_pass, write_engine
from services.news_memory_outbox import deliver_macro_memory
from services.news_publication import run_digest_pass
from services.news_schedules import dispatch_due_macro_schedules


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("news_worker")
    write_engine()
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    last_fetch = {}
    collector = os.getenv("QUANT_NEWS_COLLECTION_OWNER", "openmausbot")
    statuses = read_cache("quant:worker:news").get("sources", {}) if collector == "openmausbot" else {}
    while not stopped.is_set():
        failed = False
        for name, run in (
            ("collection", lambda: collect_pass(last_fetch, statuses) if collector == "openmausbot" else True),
            ('macro scheduling', dispatch_due_macro_schedules),
            ('macro publication', run_digest_pass),
            ('macro memory', deliver_macro_memory),
        ):
            try:
                failed = run() is False or failed
            except Exception as error:
                failed = True
                logging.getLogger(__name__).error('News %s pass failed: %s', name, type(error).__name__)
        write_cache('quant:worker:news', {'timestamp': int(time.time()), 'error': failed,
                    'collector': collector, 'sources': statuses}, 300)
        stopped.wait(10)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
