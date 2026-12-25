"""Explicit worker entry for native quant research jobs."""
import logging
import os
import time

from sqlalchemy.exc import SQLAlchemyError

from services.assistant_reports import run_report_once
from services.trading_plans.delegated_cognition import run_once as run_cognition_once
from services.research_jobs import dispatch_reserved_holdouts, require_research_dispatch_owner, run_once
from services.research_workflow_journal import reconcile_failed_model_receipts
from services.research_campaign import dispatch_campaigns
from services.native_initialization import advance
from services.review_followup import dispatch_review_followups
from services.native_reflection import mature_shadow_once, run_classic_reflection_once, run_equity_reflection_once, run_reflection_once
from services.native_research_schedule import dispatch_due_research
from services.strategy_review import dispatch_automatic_reviews, run_review_once
from services.canonical_market.realtime_cache import RESEARCH_WORKER_KEY, write_cache


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("research_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL'):
        raise SystemExit('Strategy writer is not configured')
    require_research_dispatch_owner()
    next_receipt_check = 0.
    while not stopped.is_set():
        try:
            if time.monotonic() >= next_receipt_check:
                next_receipt_check = time.monotonic() + 300
                settled = reconcile_failed_model_receipts()
                dispatch_reserved_holdouts()
                if settled:
                    logging.info("Settled %s late research terminal receipts", settled)
            dispatch_campaigns()
            dispatch_review_followups()
            advance()
            dispatch_due_research()
            write_cache(RESEARCH_WORKER_KEY, {'observed_at': int(time.time())}, 180)
            research_processed = run_once()
            dispatch_automatic_reviews()
            review_processed = run_review_once()
            report_processed = run_report_once()
            cognition_processed = run_cognition_once()
            matured = mature_shadow_once()
            reflection_processed = run_reflection_once()
            equity_reflection_processed = run_equity_reflection_once()
            classic_reflection_processed = run_classic_reflection_once()
            if any((research_processed, review_processed, reflection_processed, equity_reflection_processed,
                    classic_reflection_processed, matured, report_processed, cognition_processed)):
                continue
        except SQLAlchemyError as error:
            logging.warning('Research store is unavailable (%s)', type(error).__name__)
            write_cache(RESEARCH_WORKER_KEY, {'observed_at': int(time.time()), 'error': type(error).__name__}, 180)
        stopped.wait(5)


if __name__ == '__main__':
    main()
