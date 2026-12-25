"""Per-job cooperative wall-clock budget; no process-global mutable deadline."""
from contextvars import ContextVar
import time

deadline = ContextVar('adaptive_research_deadline', default=None)
research_meter = ContextVar('embedded_research_meter', default=None)
cancel_check = ContextVar('embedded_research_cancel', default=None)


def python_token_budget(configured, requested=None):
    return min(configured, requested if requested is not None else 50_000, 150_000)


def python_phase_budget(total, charged, phase, *, compact_decision=False):
    fraction, output_cap = {'PLAN': (.40, 4000), 'GENERATE_SCRIPT': (.60, 8000),
                            'DECIDE': (.40 if compact_decision else .30, 3000)}.get(phase, (.40, 4000))
    return min(total - charged, int(total * fraction)), output_cap


def check_budget():
    check = cancel_check.get()
    if check:
        check()
    limit = deadline.get()
    if limit is not None and time.monotonic() >= limit:
        raise ValueError('RESEARCH_RUNTIME_BUDGET_EXCEEDED')
