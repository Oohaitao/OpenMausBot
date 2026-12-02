"""Per-job cooperative wall-clock budget; no process-global mutable deadline."""
from contextvars import ContextVar
import time

deadline = ContextVar('adaptive_research_deadline', default=None)
research_meter = ContextVar('embedded_research_meter', default=None)
cancel_check = ContextVar('embedded_research_cancel', default=None)


def check_budget():
    check = cancel_check.get()
    if check:
        check()
    limit = deadline.get()
    if limit is not None and time.monotonic() >= limit:
        raise ValueError('RESEARCH_RUNTIME_BUDGET_EXCEEDED')
