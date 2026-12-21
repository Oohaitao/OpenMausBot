"""Run native market signal detection as a separate worker."""
import logging
import time
from threading import Thread

from services.canonical_market.realtime_cache import write_cache
from services.canonical_market.source import get_primary_source
from services.signal_runtime import VENUES, detect_pass
from services.signal_workbench import write_engine
from services.wallet_signal_runtime import watch_wallet_events


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("signal_worker")
    write_engine()
    from services.service_health import worker_stop_event
    interval = worker_stop_event()
    wallet = Thread(target=watch_wallet_events, args=(interval,), name='wallet-signals', daemon=True)
    wallet.start()
    try:
        while not interval.is_set():
            failed = False
            for market, venue in (("CRYPTO", None), *(("US_EQUITY", v) for v in VENUES)):
                try:
                    detect_pass(venue or get_primary_source(), market)
                except Exception as error:
                    failed = True
                    logging.getLogger(__name__).error('Signal pass failed (%s/%s): %s', market, venue, type(error).__name__)
            write_cache('quant:worker:signal', {'timestamp': int(time.time()), 'error': failed}, 120)
            interval.wait(15)
    finally:
        interval.set()
        wallet.join(timeout=20)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
