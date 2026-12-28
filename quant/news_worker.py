"""Run source collection independently of the private quant HTTP service."""
import logging
import os
import time

from services.canonical_market.realtime_cache import read_cache, write_cache
from services.news_collection import collect_pass, write_engine
from services.news_memory_outbox import deliver_macro_memory
from services.news_publication import run_digest_pass
from services.news_schedules import dispatch_due_macro_schedules


def news_pass(last_fetch, statuses, collector):
    counts = {"failed_steps": 0}
    for name, run in (
        ("collection", lambda: collect_pass(last_fetch, statuses, counts) if collector == "openmausbot" else True),
        ('macro scheduling', dispatch_due_macro_schedules),
        ('macro publication', run_digest_pass),
        ('macro memory', deliver_macro_memory),
    ):
        try:
            if run() is False and not (name == "collection" and counts.get("failed_sources")):
                counts["failed_steps"] += 1
        except Exception as error:
            counts["failed_steps"] += 1
            logging.getLogger(__name__).error('News %s pass failed: %s', name, type(error).__name__)
    return counts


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
        counts = news_pass(last_fetch, statuses, collector)
        failed = bool(counts["failed_steps"] or counts.get("failed_sources"))
        write_cache('quant:worker:news', {'timestamp': int(time.time()), 'error': failed, 'counts': counts,
                    'collector': collector, 'sources': statuses}, 300)
        stopped.wait(10)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
