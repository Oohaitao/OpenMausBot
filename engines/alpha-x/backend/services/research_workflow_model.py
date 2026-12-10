"""Bound research turns and lookup of an already-dispatched professional task."""
import time
import json

from requests import Session
from requests.exceptions import RequestException

from services.evidence_hash import digest
from services.professional_quant import PROTOCOL, binding, run_professional, research_service_headers, native_research_receipt, ResearchTerminalFailure
from services.research_budget import check_budget, deadline


def _validate_lookup_receipt(receipt, dispatch, business):
    if (receipt.get('protocol') != PROTOCOL or receipt.get('task_id') != dispatch['task_id']
            or receipt.get('business_ref') != business or receipt.get('role') != 'research'
            or receipt.get('selected_model') != dispatch['model'] or receipt.get('complexity') != 'complex'
            or receipt.get('selected_instance_id') != dispatch['instance_id'] or not receipt.get('thread')):
        raise ValueError('QUANT_PROFESSIONAL_RECEIPT_MISMATCH')
    selected = dispatch.get('expected_selection')
    if selected is not None and (receipt.get('selected_effort') != selected['effort'] or
            receipt.get('selected_variant') != selected['variant']):
        raise ValueError('QUANT_PROFESSIONAL_SELECTION_MISMATCH')
    if dispatch.get('research_input') and (receipt.get('research_input') != dispatch['research_input'] or
            receipt.get('execution_plan') != dispatch.get('execution_plan')):
        raise ValueError('QUANT_PROFESSIONAL_RESEARCH_RECEIPT_MISMATCH')


def _lookup(dispatch, business):
    url, token = binding('research')
    if digest(url) != dispatch['endpoint_hash']:
        raise ValueError('RESEARCH_ORIGINAL_ENDPOINT_UNAVAILABLE')
    with Session() as session:
        session.headers.update(Authorization='Bearer ' + token)
        if dispatch.get('research_input'):
            session.headers.update(research_service_headers(url))
        while True:
            try:
                check_budget()
            except ValueError as error:
                if dispatch.get("research_input") and str(error) in ("RESEARCH_CANCELLED","RESEARCH_RUNTIME_BUDGET_EXCEEDED"):
                    try:
                        session.post(url,params={"task_id":dispatch["task_id"],"cancel":"1"},allow_redirects=False,timeout=(3,5))
                    except RequestException:
                        pass
                raise
            remaining = max(.001, deadline.get() - time.monotonic())
            try:
                response = session.get(url, params={'task_id': dispatch['task_id']}, allow_redirects=False,
                                       timeout=(min(5, remaining), min(30, remaining)))
            except RequestException:
                raise ValueError('QUANT_PROFESSIONAL_TRANSPORT_UNCERTAIN') from None
            if response.status_code not in (200, 202):
                raise ValueError('RESEARCH_PENDING_ACTION_NOT_CONFIRMED')
            receipt = response.json()
            _validate_lookup_receipt(receipt, dispatch, business)
            if receipt.get('state') == 'running':
                time.sleep(.5)
                continue
            if dispatch.get('research_input') and receipt.get('state') in ('completed','failed'):
                result = native_research_receipt(receipt)
                return receipt['result'],{**result,'recovered':True}
            if receipt.get('state') != 'completed':
                raise ValueError('QUANT_PROFESSIONAL_' + ('NEEDS_APPROVAL' if receipt.get('state') == 'needs_approval' else 'FAILED'))
            usage = receipt.get('usage')
            if usage is not None:
                counts = [usage.get(k) for k in ('input_tokens', 'output_tokens')]
                if any(type(v) is not int or v < 0 for v in counts) or sum(counts) <= 0:
                    raise ValueError('RESEARCH_RECEIPT_USAGE_INVALID')
                charged = sum(counts)
            else:
                budget = receipt.get('budget') or {}
                counts = [budget.get(k) for k in ('estimated_input_tokens', 'output_reserve_tokens')]
                if any(type(v) is not int or v <= 0 for v in counts):
                    raise ValueError('RESEARCH_RECEIPT_USAGE_INVALID')
                charged = sum(counts)
            if (receipt.get('actual_model') not in (None, dispatch['model'])
                    or receipt.get('routed_model') not in (None, dispatch['model'])):
                raise ValueError('RESEARCH_RECEIPT_MODEL_MISMATCH')
            return receipt['result'], {'task_id': dispatch['task_id'], 'thread': receipt['thread'],
                'selected_model': dispatch['model'], 'actual_model': receipt.get('actual_model'),
                'charged_tokens': charged, 'usage_scope': receipt.get('usage_scope'), 'recovered': True,
                **({'research_input':dispatch['research_input'],'execution_plan':receipt['execution_plan']} if dispatch.get('research_input') else {})}


def late_failed_receipt(dispatch, business):
    """Read only an already-dispatched native task; never dispatch, resume or cancel it."""
    if not dispatch.get('research_input'):
        return None
    url, token = binding('research')
    if digest(url) != dispatch['endpoint_hash']:
        raise ValueError('RESEARCH_ORIGINAL_ENDPOINT_UNAVAILABLE')
    with Session() as session:
        session.headers.update(Authorization='Bearer ' + token)
        session.headers.update(research_service_headers(url))
        response = session.get(url, params={'task_id': dispatch['task_id']},
                               allow_redirects=False, timeout=(3, 5))
        if response.status_code not in (200, 202):
            return None
        receipt = response.json()
        _validate_lookup_receipt(receipt, dispatch, business)
        if receipt.get('state') != 'failed':
            return None
        try:
            native_research_receipt(receipt)
        except ResearchTerminalFailure as failure:
            return failure.receipt
    return None


def model_turn(journal, schema, facts, instructions, next_phase, *, research_input=None):
    wf, saved = journal.workflow, journal.result
    job_id = journal.job['id']
    business = {'module': 'quant', 'kind': 'research_job', 'id': job_id}
    usage = saved['usage']
    budget = saved['configuration_snapshot']['effective_budget']
    available = budget['token_budget'] - usage['budget_tokens_charged']
    phase_budget, output_cap = available, None
    if budget.get('compact_phase_budget'):
        phase = wf['phase']
        fraction, output_cap = {'PLAN': (.40, 4000), 'GENERATE_SCRIPT': (.60, 8000),
                                'DECIDE': (.30, 3000)}.get(phase, (.40, 4000))
        phase_budget = min(available, int(budget['token_budget'] * fraction))
    task = f"quant-research-{job_id}-{wf['turn'] + 1}"
    wire = schema.model_json_schema()
    context_hash = digest({'facts': facts, 'instructions': instructions, 'schema': wire})
    if research_input:
        context_hash = digest({'context_hash':context_hash,'research_input':research_input})
    try:
        pending = wf.get('pending')
        if pending:
            if (pending.get('kind') != 'model' or pending['context_hash'] != context_hash
                    or pending['dispatch']['task_id'] != task):
                raise ValueError('RESEARCH_CONTINUATION_CONTEXT_CHANGED')
            output, receipt = _lookup(pending['dispatch'], business)
        else:
            endpoint, _ = binding('research')

            def dispatched(info):
                dispatch = {**info, 'endpoint_hash': digest(endpoint)}
                pending = {'kind': 'model', 'dispatch': dispatch, 'context_hash': context_hash,
                           'started_at': time.time()}
                journal.save('MODEL_DISPATCH', {'task_id': task, 'selected_model': info['model'],
                    'phase_budget':phase_budget, 'output_reserve_cap':output_cap,
                    'facts_bytes':len(json.dumps(facts, ensure_ascii=False, separators=(',', ':')).encode())},
                    workflow={'pending': pending},
                    updates={'professional_dispatch': info, 'usage': {**usage, 'calls': usage['calls'] + 1,
                              'unconfirmed': True}})

            output, receipt = run_professional('research', task, instructions, facts, wire, phase_budget,
                                             on_dispatch=dispatched, business_ref=business, research_input=research_input, output_cap=output_cap)
    except ResearchTerminalFailure as failure:
        evidence = failure.receipt
        new_usage = {**journal.result['usage'],'unconfirmed':False,
                     'budget_tokens_charged':usage['budget_tokens_charged']+evidence['charged_tokens']}
        journal.save('MODEL_TERMINAL_FAILURE',{'task_id':evidence['task_id'],'error_code':str(failure),
            'charged_tokens':evidence['charged_tokens']},workflow={'pending':None,'turn':wf['turn']+1,'answer':None},
            updates={'professional_receipt':evidence,'usage':new_usage},allow_cancel=True)
        raise
    new_usage = {**journal.result['usage'], 'unconfirmed': False,
                 'budget_tokens_charged': usage['budget_tokens_charged'] + receipt['charged_tokens']}
    journal.save('MODEL_RECEIPT', {k: receipt.get(k) for k in ('task_id','selected_model','charged_tokens')},
        phase=next_phase, workflow={'pending': None, 'turn': wf['turn'] + 1, 'answer': output},
        updates={'professional_receipt': receipt, 'usage': new_usage}, allow_cancel=True)
    if receipt['charged_tokens'] > phase_budget:
        raise ValueError('RESEARCH_TOKEN_BUDGET_EXCEEDED')
