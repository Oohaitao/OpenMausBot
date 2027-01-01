"""Use the Bot's existing role-bound structured task and receipt protocol."""
import hashlib
import json
import os
import re
import time
from decimal import Decimal, DecimalException
from urllib.parse import urlsplit

from requests import Session
from requests.exceptions import RequestException

from services.account_scope import require_owned_account
from services.canonical_market.source import require_market_instrument
from services.evidence_hash import canonical_json
from services.research_budget import check_budget, deadline


PROTOCOL = 'omb.professional-task.v1'
PATH = re.compile(r'/hooks/api/bots/[\w-]{1,128}/professional-tasks', re.ASCII)
ROLES = frozenset({'analysis', 'decision', 'research', 'news', 'reflection', 'approval'})


def _strict_native_schema(schema):
    """Codex structured output requires all object properties and rejects defaults."""
    if isinstance(schema, list):
        return [_strict_native_schema(value) for value in schema]
    if not isinstance(schema, dict):
        return schema
    result = {}
    for key, value in schema.items():
        if key != 'default':
            result[key] = ({name: _strict_native_schema(child) for name, child in value.items()}
                           if key in ('properties', '$defs') else _strict_native_schema(value))
    if result.get('type') == 'object' and 'properties' in result:
        result['required'] = list(result['properties'])
        result['additionalProperties'] = False
    return result


def binding(role, market_type='CRYPTO'):
    if role not in ROLES:
        raise ValueError('QUANT_PROFESSIONAL_ROLE_UNKNOWN')
    bindings = json.loads(os.getenv('QUANT_PROFESSIONAL_BINDINGS') or '{}')
    configured = (bindings if market_type == 'CRYPTO' else bindings.get(market_type, {})).get(role)
    if not configured:
        raise ValueError('QUANT_PROFESSIONAL_ROLE_UNCONFIGURED')
    endpoint = urlsplit(configured['url'].strip())
    if (not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment
            or not PATH.fullmatch(endpoint.path)
            or (endpoint.scheme != 'https' and not (endpoint.scheme == 'http'
                and endpoint.hostname in {'localhost', '127.0.0.1', '::1'}))):
        raise ValueError('QUANT_PROFESSIONAL_ENDPOINT_INVALID')
    token = configured['token'].strip()
    if not token:
        raise ValueError('QUANT_PROFESSIONAL_TOKEN_INVALID')
    return endpoint.geturl(), token


def cycle_usage_limit():
    """Check the same complex tier as recorded_agent, without starting model tasks."""
    with Session() as session:
        for role in ('analysis', 'decision'):
            url, token = binding(role)
            try:
                response = session.get(url, params={'capabilities': '1'}, headers={'Authorization': 'Bearer ' + token},
                                       allow_redirects=False, timeout=(3, 25))
                response.raise_for_status()
                result = response.json()
            except RequestException:
                return {'role': role, 'unconfirmed': True}
            model = result.get('complex') or {}
            if (result.get('protocol') != PROTOCOL or result.get('role') != role
                    or result.get('market_type', 'CRYPTO') != 'CRYPTO'
                    or model.get('error') == 'professional_usage_unconfirmed'):
                return {'role': role, 'unconfirmed': True}
            if model.get('error') == 'professional_usage_limit':
                reset = model.get('reset_at')
                return {'role': role, 'model': model.get('model'),
                        'reset_at': (reset + 999) // 1000 if reset else None}


def research_service_headers(url):
    # The existing internal service credential is never forwarded to a remote endpoint.
    endpoint = urlsplit(url)
    token = os.getenv('QUANT_ENGINE_TOKEN', '').strip()
    if endpoint.scheme == 'http' and endpoint.hostname in {'localhost','127.0.0.1','::1'} and token:
        return {'X-Quant-Research-Token': token}
    return {}


class ResearchTerminalFailure(ValueError):
    """A confirmed terminal receipt, not a transport timeout or an approval wait."""
    def __init__(self, error, receipt):
        super().__init__(error)
        self.receipt = receipt


def research_terminal_receipt(payload):
    usage = payload.get('usage')
    if usage is not None:
        counts = [usage.get(key) for key in ('input_tokens','output_tokens')]
        if any(type(v) is not int or v < 0 for v in counts):
            raise ValueError('RESEARCH_RECEIPT_USAGE_INVALID')
        charged, accounting = sum(counts), 'PROVIDER_REPORTED'
    else:
        budget = payload.get('budget') or {}
        counts = [budget.get(key) for key in ('estimated_input_tokens','output_reserve_tokens')]
        if any(type(v) is not int or v <= 0 for v in counts):
            raise ValueError('RESEARCH_RECEIPT_USAGE_INVALID')
        charged, accounting = sum(counts), 'RESERVATION_ESTIMATE'
    if (payload.get('actual_model') not in (None,payload['selected_model'])
            or payload.get('routed_model') not in (None,payload['selected_model'])):
        # Keep the usage receipt even if the runtime model is not the planned one.
        error = 'RESEARCH_RECEIPT_MODEL_MISMATCH'
    else:
        error = None
    result = {'task_id':payload['task_id'],'thread':payload['thread'],'selected_model':payload['selected_model'],
              'actual_model':payload.get('actual_model'),'charged_tokens':charged,'usage_accounting':accounting,
              'usage_scope':payload.get('usage_scope'),'state':payload['state'],
              **({'usage':usage} if usage is not None else {}),
              **({'research_input':payload['research_input'],'execution_plan':payload['execution_plan']} if payload.get('research_input') is not None else {}),
              **({'scope':payload['scope']} if payload.get('scope') else {})}
    if error or payload['state']=='failed':
        raw = payload.get('error')
        error = error or (raw.upper() if isinstance(raw,str) and re.fullmatch(r'professional_[a-z0-9_]{1,80}',raw)
                          else 'QUANT_PROFESSIONAL_FAILED')
        raise ResearchTerminalFailure(error,{**result,'error_code':error})
    return result


def native_research_receipt(payload):
    return research_terminal_receipt(payload)


_LIMIT_RATIOS = frozenset({'margin_per_entry', 'margin_total', 'stop_risk', 'stop_min', 'take_profit_min'})


def _professional_messages(instructions, facts):
    """Project only the account settings supplied to this turn, never the stored evidence."""
    from services.trading_risk_policy import RETIRED_RISK_FIELDS
    shown = dict(facts)
    projected = False
    for key in ('account_risk_constraints', 'risk_state', 'risk', 'account_risk'):
        limits = facts.get(key)
        if not isinstance(limits, dict):
            continue
        # Verdicts and realized exposure use these names too. Their stop_risk is money.
        if key in ('risk', 'account_risk') and ('gross_exposure' in limits or 'symbol_exposure' in limits):
            continue
        shown[key] = {k: v for k, v in limits.items() if k not in RETIRED_RISK_FIELDS}
        ratios = _LIMIT_RATIOS.intersection(limits)
        if not ratios:
            continue
        projected = True
        for name in ratios:
            value = limits[name]
            if value is None:
                continue
            try:
                percent = (Decimal(value[:-1]) if isinstance(value, str) and value.endswith('%')
                           else Decimal(str(value)).scaleb(2))
                if not percent.is_finite():
                    raise ValueError('ACCOUNT_RISK_INVALID')
            except DecimalException:
                raise ValueError('ACCOUNT_RISK_INVALID') from None
            shown[key][name] = format(percent.normalize(), 'f') + '%'
    if projected:
        instructions += ('\nAccount limits marked % are percentages. min_leverage and max_leverage are multiples. stop_min and take_profit_min are absolute gross returns on position margin (price move fraction times leverage). '
                         'Use total account margin equity for both margin caps and include used and reserved margin once. stop_risk includes fees as a percentage of position margin. Plan with nominal limits. Quant applies 1% relative tolerance once (floors x0.99, caps x1.01), never to leverage. '
                         'Use the response schema units.')
    return [{'role': 'system', 'content': instructions},
            {'role': 'user', 'content': canonical_json(shown)}]


def run_professional(role, task_id, instructions, facts, schema, token_budget, *, tier='complex',
                     on_dispatch=None, business_ref=None, owner_id=None, account_id=None, instrument_id=None, research_input=None, output_cap=None):
    market_type = 'CRYPTO'
    scope = None
    if account_id is not None:
        if owner_id is None:
            raise ValueError('QUANT_PROFESSIONAL_ACCOUNT_OWNER_REQUIRED')
        market_type = require_owned_account(account_id, owner_id, market_type=None)
        if market_type != 'CRYPTO':
            if instrument_id is not None:
                require_market_instrument(market_type, instrument_id)
            scope = {'market_type': market_type, 'account_id': account_id}
            if instrument_id is not None:
                scope['instrument_id'] = instrument_id
    elif instrument_id is not None:
        raise ValueError('QUANT_PROFESSIONAL_ACCOUNT_REQUIRED')
    url, token = binding(role, market_type)
    messages = _professional_messages(instructions, facts)
    with Session() as session:
        session.headers.update(Authorization='Bearer ' + token)
        if research_input:
            session.headers.update(research_service_headers(url))

        end = deadline.get()
        if end is None:
            end = time.monotonic() + 120

        def exchange(method, **values):
            check_budget()
            remaining = end - time.monotonic()
            if remaining <= 0:
                raise ValueError('RESEARCH_RUNTIME_BUDGET_EXCEEDED')
            try:
                response = session.request(method, url, allow_redirects=False,
                                           timeout=(min(5, remaining), min(30, remaining)), **values)
            except RequestException:
                raise ValueError('QUANT_PROFESSIONAL_TRANSPORT_UNCERTAIN') from None
            if response.status_code not in (200, 202):
                raise ValueError(f'QUANT_PROFESSIONAL_HTTP_{response.status_code}')
            payload = response.json()
            if not isinstance(payload, dict) or payload.get('protocol') != PROTOCOL:
                raise ValueError('QUANT_PROFESSIONAL_RECEIPT_INVALID')
            return payload

        params = {'capabilities':'1'}
        if research_input:
            params['execution'] = 'research_code'
            if research_input.get('difficulty'):
                params['difficulty'] = research_input['difficulty']
            if research_input.get('repair_failure'):
                params['revision_of'] = research_input['previous_task_id']
        capabilities = exchange('GET', params=params)
        model = capabilities.get(tier, {})
        if capabilities.get('role') != role or capabilities.get('market_type', 'CRYPTO') != market_type:
            raise ValueError('QUANT_PROFESSIONAL_BINDING_MISMATCH')
        if model.get('available') is not True:
            if model.get('error') == 'professional_usage_limit':
                raise ValueError('PROFESSIONAL_USAGE_LIMIT')
            reason = model.get('error') if research_input else None
            raise ValueError(reason.upper() if isinstance(reason,str) and re.fullmatch(r'cli_[a-z_]+',reason) else 'QUANT_PROFESSIONAL_ROLE_UNAVAILABLE')
        if model.get('execution_mode') == 'native' and model['instance_id'] == 'codex':
            schema = _strict_native_schema(schema)
        limit = model['context_limit_tokens'] - model['context_overhead_tokens']
        # Lock the capability response's exact instance and reasoning selection.
        expected_selection = {'instance_id':model['instance_id'],
                              'effort':None if model.get('variant') else model.get('reasoning_effort'),
                              'variant':model.get('variant')}
        request = {'protocol': PROTOCOL, 'task_id': task_id, 'role': role, 'complexity': tier,
                   'expected_model': model['model'], 'messages': messages,
                   'response_schema': schema, 'output_reserve_tokens': 1,
                   'expected_selection': expected_selection}
        if research_input:
            request['research_input'] = research_input
        if scope:
            request['scope'] = scope
        if business_ref:
            request['business_ref'] = business_ref
        wire_bytes = len(json.dumps(request, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
        context_estimate = wire_bytes + 2048
        if output_cap is None:
            budget_input = context_estimate
        else:
            # The host measures its context limit in bytes. The phase budget is measured in tokens.
            budget_input = (wire_bytes + 1) // 2 + model['context_overhead_tokens']
        reserve = min(model['max_output_tokens'], output_cap or model['max_output_tokens'],
                      token_budget - budget_input, limit - context_estimate)
        if reserve < 128:
            raise ValueError('RESEARCH_TOKEN_BUDGET_EXCEEDED')
        request['output_reserve_tokens'] = reserve
        data = canonical_json(request).encode()
        if len(data) > capabilities['max_body_bytes']:
            raise ValueError('QUANT_PROFESSIONAL_BODY_TOO_LARGE')
        if on_dispatch:
            on_dispatch({'task_id': task_id, 'role': role, 'model': model['model'],
                         'instance_id': model['instance_id'], 'complexity': tier, 'expected_selection':expected_selection,
                         **({'research_input':research_input,'execution_plan':model.get('execution_plan')} if research_input else {})})
        def cancel_native():
            if research_input:
                try:
                    session.post(url, params={'task_id':task_id,'cancel':'1'}, allow_redirects=False, timeout=(3,5))
                except RequestException:
                    pass

        def read_receipt():
            return exchange('GET', params={'task_id': task_id},
                            headers={'X-OMB-Request-SHA256': hashlib.sha256(data).hexdigest()})

        uncertain = {'QUANT_PROFESSIONAL_TRANSPORT_UNCERTAIN', 'QUANT_PROFESSIONAL_HTTP_502',
                     'QUANT_PROFESSIONAL_HTTP_503', 'QUANT_PROFESSIONAL_HTTP_504'}
        try:
            receipt = exchange('POST', data=data, headers={'Content-Type': 'application/json',
                'X-OMB-Deadline-Ms': str(int((time.time() + end - time.monotonic()) * 1000))})
        except ValueError as error:
            if str(error) in ('RESEARCH_CANCELLED','RESEARCH_RUNTIME_BUDGET_EXCEEDED'):
                cancel_native()
            if str(error) not in uncertain:
                raise
            # A lost POST response is not evidence that a second inference is safe.
            try:
                receipt = read_receipt()
            except ValueError as lookup:
                if str(lookup) == 'QUANT_PROFESSIONAL_HTTP_404':
                    raise error from None
                raise
        retries = 0
        thread = receipt.get('thread')
        while True:
            if time.monotonic() >= end:
                cancel_native()
                raise ValueError('RESEARCH_RUNTIME_BUDGET_EXCEEDED')
            if (receipt.get('task_id') != task_id or receipt.get('thread') != thread
                    or not isinstance(thread, str) or not thread or receipt.get('role') != role
                    or receipt.get('complexity') != tier or receipt.get('selected_model') != model['model']
                    or receipt.get('selected_instance_id') != model['instance_id']):
                raise ValueError('QUANT_PROFESSIONAL_RECEIPT_MISMATCH')
            if (receipt.get('selected_effort') != expected_selection['effort'] or
                    receipt.get('selected_variant') != expected_selection['variant']):
                raise ValueError('QUANT_PROFESSIONAL_SELECTION_MISMATCH')
            if research_input and (receipt.get('research_input') != research_input or
                    receipt.get('execution_plan') != model.get('execution_plan')):
                raise ValueError('QUANT_PROFESSIONAL_RESEARCH_RECEIPT_MISMATCH')
            if receipt.get('scope') != scope:
                raise ValueError('QUANT_PROFESSIONAL_SCOPE_MISMATCH')
            if business_ref and receipt.get('business_ref') != business_ref:
                raise ValueError('QUANT_PROFESSIONAL_BUSINESS_REFERENCE_MISMATCH')
            state = receipt.get('state')
            # The journal owns settlement for both structured planning and native source turns.
            if (research_input or (role == 'research' and task_id.startswith('role-replay-'))
                    or (role == 'research' and business_ref and business_ref.get('kind') == 'research_job'
                                   and (on_dispatch is not None or output_cap is not None))) and state in ('completed','failed'):
                result = research_terminal_receipt(receipt)
                if result['charged_tokens'] > token_budget:
                    raise ResearchTerminalFailure('RESEARCH_TOKEN_BUDGET_EXCEEDED',
                        {**result,'error_code':'RESEARCH_TOKEN_BUDGET_EXCEEDED'})
                return receipt['result'], result
            if state == 'completed':
                usage = receipt.get('usage') or {}
                charged = sum(usage.get(key, 0) for key in ('input_tokens', 'output_tokens')) or context_estimate + reserve
                if charged > token_budget:
                    raise ValueError('RESEARCH_TOKEN_BUDGET_EXCEEDED')
                return receipt['result'], {'task_id': task_id, 'thread': thread, 'selected_model': model['model'],
                    'actual_model': receipt.get('actual_model'), 'charged_tokens': charged,
                    'timing': receipt.get('timing'), 'receipt_retries': retries,
                    'state':state,'routed_model':receipt.get('routed_model'),
                    'omitted_stale_liquidation':receipt.get('omitted_stale_liquidation',False),
                    'usage_scope': receipt.get('usage_scope'), 'execution_mode': receipt.get('execution_mode'),
                    'provider_turn_count': receipt.get('provider_turn_count'), **({'usage': usage} if usage else {}),
                    **({'scope': scope} if scope else {}),
                    **({'research_input':research_input,'execution_plan':receipt['execution_plan']} if research_input else {})}
            if state != 'running':
                error = receipt.get('error')
                if state == 'failed' and isinstance(error, str) and re.fullmatch(r'professional_[a-z0-9_]{1,80}', error):
                    if role in ('news', 'analysis', 'decision', 'reflection'):
                        # Persist the same verified task and thread reference as on success. The full
                        # provider diagnostic stays in the original, access-controlled chat.
                        raise ResearchTerminalFailure(error.upper(), {
                            'task_id': task_id, 'thread': thread, 'selected_model': model['model'],
                            'execution_mode': receipt.get('execution_mode'), 'error_code': error.upper(),
                            'timing': receipt.get('timing'), 'usage': receipt.get('usage'), 'state': 'failed',
                            'routed_model':receipt.get('routed_model'),'actual_model':receipt.get('actual_model'),
                            'usage_scope':receipt.get('usage_scope'),'provider_turn_count':receipt.get('provider_turn_count'),
                            'omitted_stale_liquidation':receipt.get('omitted_stale_liquidation',False)})
                    raise ValueError(error.upper())
                raise ValueError('QUANT_PROFESSIONAL_' + ('NEEDS_APPROVAL' if state == 'needs_approval' else 'FAILED'))
            time.sleep(min(.5, max(0, end - time.monotonic())))
            try:
                receipt = exchange('GET', params={'task_id': task_id})
            except ValueError as error:
                if str(error) in uncertain and retries < 2 and end - time.monotonic() > 1:
                    retries += 1
                    time.sleep(.25 * 2 ** retries)
                    continue
                if str(error) in ('RESEARCH_CANCELLED','RESEARCH_RUNTIME_BUDGET_EXCEEDED'):
                    cancel_native()
                raise
