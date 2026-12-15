"""Offline role comparison over frozen cycle inputs. No execution, admission or account writes.

Run from the backend with python -m services.research_role_replay ACCOUNT EVENT.
Use --budget for an existing analysis snapshot to compare the three prompts.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import time
from typing import Literal
from pydantic import Field
from sqlalchemy import text

from database.connection import read_engine
from services.entry_candidate_service import validate_selection, pool_diagnostics
from services.evidence_hash import digest, canonical_json
from services.professional_quant import run_professional, ResearchTerminalFailure
from services.quant_memory import (independent_research_report, _evidence_rows, _permission,
                                  _proof, current_findings, research_memory_layer)
from services.trading_plans.decision_contract import PoolSelection, WithMemoryUse


class MarketView(WithMemoryUse):
    symbol: str
    source: str
    as_of: int
    valid_until: int
    summary: str = Field(min_length=1, max_length=480)
    invalidation: str = Field(min_length=1, max_length=200)
    counter_evidence: list[str] = Field(max_length=4)


class ReplayChoice(WithMemoryUse):
    compared_strategy_version_ids: list[str]
    selected_strategy_version_id: str | None
    action: Literal['WAIT', 'CONSIDER_ENTRY', 'MANAGE_EXISTING']
    reason: str = Field(min_length=1, max_length=360)


def _legacy_records(value):
    if isinstance(value, list):
        return [_legacy_records(item) for item in value]
    if not isinstance(value, dict):
        return value
    if set(value) != {'columns','data'}:
        return {key: item if key == 'definition' else _legacy_records(item) for key,item in value.items()}
    columns, rows = value['columns'], value['data']
    if (not isinstance(columns, list) or not columns or not all(isinstance(c, str) and c for c in columns)
            or len(set(columns)) != len(columns) or not isinstance(rows, list)
            or any(not isinstance(r, list) or len(r) != len(columns) for r in rows)):
        raise ValueError('REPLAY_LEGACY_POOL_INVALID')
    return [_legacy_records(dict(zip(columns, values))) for values in rows]


def expand_legacy_pool(raw):
    pool = _legacy_records(raw)
    candidates = pool.get('candidates')
    if (not isinstance(candidates, list) or len(candidates) != raw.get('total_count')
            or not all(isinstance(c,dict) for c in candidates)):
        raise ValueError('REPLAY_LEGACY_POOL_INVALID')
    if digest({k: v for k, v in pool.items() if k not in ('pool_hash', 'comparison_identity')}) != pool.get('pool_hash'):
        raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    return pool


def _legacy_context(row):
    requests = row.prompt_metadata.get('provider_requests') or []
    if len(requests) != 1 or not requests[0].get('sent'):
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    request = requests[0]
    payload = request['payload']
    if row.agent_key == 'decision':
        # The old client hashed the exact, unsorted POST body before dispatch.
        body = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
        receipt = request.get('receipt') or {}
        if (hashlib.sha256(body).hexdigest() != request.get('payload_sha256')
                or payload['role'] != 'decision' or receipt.get('state') != 'completed'
                or receipt.get('task_id') != payload['task_id'] or not payload['task_id']):
            raise ValueError('REPLAY_LEGACY_RECEIPT_INVALID')
    messages = [m['content'] for m in payload['messages'] if m['role'] == 'user']
    if len(messages) != 1:
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    return json.loads(messages[0])['context']


def _legacy_cycle(db, account, event):
    ids = event.payload.get('agent_run_ids')
    if (event.event_type != 'SHADOW_CYCLE_COMPLETED' or not isinstance(ids, list)
            or len(ids) != 2 or ids[0] == ids[1]):
        raise ValueError('REPLAY_UNFROZEN_HISTORY')
    runs = db.execute(text("""
        SELECT run_id,agent_key,prompt_metadata,snapshot_id,started_at,finished_at FROM agent_runs
        WHERE account_id=:account AND run_id=ANY(:ids) AND status='completed'
          AND prompt_metadata->>'execution_mode'='SHADOW'
          AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
          AND started_at<=finished_at AND finished_at<to_timestamp(:at + 1) AT TIME ZONE 'UTC'
        ORDER BY agent_key
    """), {'account':account, 'ids':ids, 'at':event.available_at}).all()
    if ([r.run_id for r in runs] != ids or [r.agent_key for r in runs] != ['analysis','decision']
            or runs[0].finished_at > runs[1].started_at):
        raise ValueError('REPLAY_LEGACY_REQUEST_AMBIGUOUS')
    analysis, decision = map(_legacy_context, runs)
    for key in ('cycle_envelope','market','snapshot_id','symbol','account_risk_constraints','entry_candidate_pool'):
        if analysis[key] != decision[key]:
            raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    pool = expand_legacy_pool(analysis['entry_candidate_pool'])
    env, market = _legacy_records(analysis['cycle_envelope']), analysis['market']
    source, stamp = event.payload['market_source'], pool['market_asof']
    if (env['cycle_id'] != digest({k:v for k,v in env.items() if k!='cycle_id'})
            or env['execution_mode']!='SHADOW' or env['capital_identity']!='SHADOW:'+str(account)
            or env.get('owner_id', event.owner_id)!=event.owner_id or pool.get('execution_mode','SHADOW')!='SHADOW'
            or env['account_id']!=account or pool['account_id']!=account or env['pool_hash']!=pool['pool_hash']
            or env['configuration_revision']!=pool['configuration_revision']
            or not (env['symbol']==pool['symbol']==market['symbol']==analysis['symbol']==event.symbol)
            or not (env['execution_exchange']==market['market_source']==pool['market_source']==source)
            or not (runs[0].snapshot_id==runs[1].snapshot_id==analysis['snapshot_id']==env['snapshot_id']==market['snapshot_id'])
            or not (0 < stamp <= env['market_asof'] <= event.available_at <= env['deadline'])):
        raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    ready = pool['ready_ids']
    candidates = {c['strategy_version_id']:c for c in pool['candidates']}
    if (len(candidates)!=pool['total_count'] or not ready or len(ready)!=len(set(ready))
            or set(env['strategy_evidence'])!=set(candidates)
            or set(ready)!={k for k,v in candidates.items() if v['eligibility'] and v['readiness']}):
        raise ValueError('REPLAY_LEGACY_POOL_INVALID')
    for key, candidate in candidates.items():
        evidence = env['strategy_evidence'][key]
        if (candidate['definition_hash']!=digest(candidate['definition'])
                or evidence['definition_hash']!=candidate['definition_hash']
                or evidence['evaluation_id']!=candidate['evaluation_id']):
            raise ValueError('REPLAY_LEGACY_STRATEGY_CHANGED')
    constraints = _legacy_records(analysis['account_risk_constraints'])
    risk = digest(constraints)
    valid = db.execute(text("""
        SELECT id,strategy_version_id,strategy_hash FROM adaptive_strategy_validation_runs
        WHERE owner_id=:owner AND id=ANY(:ids) AND report->>'risk_policy_version'=:risk
          AND created_at::timestamptz <= to_timestamp(:stamp)
    """), {'owner':event.owner_id, 'ids':[candidates[v]['evaluation_id'] for v in ready],
           'risk':risk, 'stamp':stamp}).all()
    if {(v.id,v.strategy_version_id,v.strategy_hash) for v in valid} != {
            (candidates[v]['evaluation_id'],v,candidates[v]['definition_hash']) for v in ready}:
        raise ValueError('REPLAY_LEGACY_RISK_UNCONFIRMED')
    if env['position_id'] or decision.get('position') or decision.get('plan'):
        raise ValueError('REPLAY_LEGACY_POSITION_UNCONFIRMED')
    counts = pool_diagnostics(pool)['candidate_counts']
    facts = {key:decision[key] for key in ('market','account_risk_constraints','cycle_envelope','symbol','snapshot_id')}
    references = sorted(set(analysis.get('allowed_evidence_refs', [])) & set(decision.get('allowed_evidence_refs', [])))
    facts.update(entry_candidate_pool=pool, account_risk_constraints=constraints, allowed_evidence_refs=references,
                 memory={'items':_legacy_records(analysis.get('memory') or [])},
                 decision_memory={'items':_legacy_records(decision.get('memory') or [])})
    frame = {'account_id':account, 'event_id':event.id, 'symbol':event.symbol, 'source':source,
             'as_of':stamp, 'observed_at':event.available_at, 'pool_hash':pool['pool_hash'],
             'risk_policy_hash':risk, 'has_position':False, 'ready_ids':ready, 'data_gap':bool(counts.get('DATA_GAP')),
             'risk_blocked':bool(counts.get('ADMISSION_OR_RISK')), 'definitions':{v:candidates[v]['definition_hash'] for v in ready},
             'proof':'LEGACY_PAIRED_REQUESTS', 'original_body_sha256':runs[1].prompt_metadata['provider_requests'][0]['payload_sha256'],
             'input_hash':digest(facts)}
    return frame, facts


def freeze_cycle(account, event_id):
    """Do not reconstruct earlier model inputs from today's pool, approvals, price or memory."""
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as db:
        event = db.execute(text("""
            SELECT e.id,e.symbol,e.owner_id,e.event_type,e.payload,e.available_at FROM adaptive_engine_events e
            JOIN accounts a ON a.id=e.account_id AND a.user_id=e.owner_id AND NOT a.is_deleted
            WHERE e.id=:id AND e.account_id=:account AND a.market_type='CRYPTO'
              AND e.event_type IN ('SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED')
        """), {'account': account, 'id': event_id}).mappings().one_or_none()
        if not event:
            raise ValueError('REPLAY_SOURCE_UNAVAILABLE')
        cycle = event.payload
        if not any(k in cycle for k in ('risk_policy_hash','ready_ids','snapshot_id','pool_hash')):
            try:
                return _legacy_cycle(db, account, event)
            except (KeyError, IndexError, AttributeError, TypeError, json.JSONDecodeError) as exc:
                raise ValueError('REPLAY_UNFROZEN_HISTORY') from exc
        rows = db.execute(text("""
            SELECT agent_key,prompt_metadata FROM agent_runs WHERE account_id=:account AND run_id=ANY(:ids)
            AND agent_key IN ('analysis','decision') AND status='completed' AND prompt_metadata->>'snapshot_hash' IS NOT NULL
        """), {'account': account, 'ids': cycle.get('agent_run_ids') or []}).all()
        decisions = [r.prompt_metadata for r in rows if r.agent_key == 'decision']
        rows = [r.prompt_metadata for r in rows if r.agent_key == 'analysis']
    pool = {k: cycle.get(k) for k in ('ready_ids','pool_hash','market_asof','candidates','matching_timeframe')}
    if not pool['pool_hash'] or not cycle.get('risk_policy_hash') or not isinstance(pool['ready_ids'], list):
        raise ValueError('REPLAY_UNFROZEN_HISTORY')
    frame = {'account_id': account, 'event_id': event_id, 'symbol': event.symbol, 'source': cycle.get('market_source'),
             'as_of': pool['market_asof'], 'observed_at': event.available_at,
             'risk_policy_hash': cycle['risk_policy_hash'], 'pool_hash': pool['pool_hash'],
             'has_position': bool(cycle.get('has_position')), 'ready_ids': pool['ready_ids'],
             'data_gap': bool((cycle.get('candidate_counts') or {}).get('DATA_GAP')),
             'risk_blocked': bool((cycle.get('candidate_counts') or {}).get('ADMISSION_OR_RISK'))}
    if not frame['ready_ids'] and not frame['has_position']:
        return frame, {}
    if len(rows) != 1 or not rows[0].get('request_facts'):
        raise ValueError('REPLAY_ANALYSIS_INPUT_UNAVAILABLE')
    facts = rows[0]['request_facts']
    original = facts.get('entry_candidate_pool') or {}
    if (digest(facts) != rows[0]['snapshot_hash'] or original.get('pool_hash') != frame['pool_hash']
            or original.get('ready_ids') != frame['ready_ids'] or facts.get('symbol') != frame['symbol']
            or original.get('market_source') != frame['source'] or original.get('account_id') != account
            or digest(facts.get('account_risk_constraints')) != frame['risk_policy_hash']
            or not frame['as_of'] or frame['as_of'] > event.available_at):
        raise ValueError('REPLAY_SNAPSHOT_CHANGED')
    frame['definitions'] = {c['strategy_version_id']: c['definition_hash'] for c in original['candidates']
                            if c['strategy_version_id'] in frame['ready_ids']}
    if decisions:
        decision = decisions[0].get('request_facts') or {}
        if (len(decisions)!=1 or digest(decision)!=decisions[0]['snapshot_hash']
                or decision.get('cycle_envelope')!=facts.get('cycle_envelope')
                or not decision.get('cycle_envelope') or decision.get('entry_candidate_pool')!=original):
            raise ValueError('REPLAY_SNAPSHOT_CHANGED')
        facts = {**facts, 'decision_memory':decision.get('memory') or {}}
        frame['decision_snapshot_hash'] = decisions[0]['snapshot_hash']
    frame['analysis_snapshot_hash'] = rows[0]['snapshot_hash']
    frame['input_hash'] = rows[0]['snapshot_hash']
    if decisions:
        frame['input_hash'] = digest(facts)
    return frame, facts


def validate_choice(frame, choice):
    coverage = validate_selection(frame, choice)
    selected = coverage['selected_strategy_version_id']
    if coverage['status'] != 'COMPLETE':
        raise ValueError('POOL_COMPARISON_INCOMPLETE')
    if choice['action'] == 'CONSIDER_ENTRY':
        if not selected or frame['has_position']:
            raise ValueError('REPLAY_ENTRY_NOT_ALLOWED')
    elif selected or (choice['action'] == 'MANAGE_EXISTING' and not frame['has_position']):
        raise ValueError('REPLAY_HELD_STRATEGY_MISMATCH')
    return coverage


LAYERS = ('SHORT_TERM', 'MEDIUM_TERM', 'LONG_TERM', 'DISTANT_TERM')


def _replay_memory(frame, items, role):
    if not items:
        return []
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as db:
        account, at = frame['account_id'], frame['as_of']
        owner = db.execute(text("SELECT user_id FROM accounts WHERE id=:account AND NOT is_deleted"),
                           {'account':account}).scalar_one()
        if not _permission(db, account, 'research', 'read') or not _permission(db, account, role, 'read'):
            raise ValueError('REPLAY_MEMORY_DISABLED')
        rows = _evidence_rows(db, {'owner':owner, 'account':account, 'symbol':frame['symbol'],
                              'source':frame['source'], 'as_of':at, 'exclude':''}, versions=frame['ready_ids'])
    available = {r.id:r for r in current_findings([r for r in rows if not r.revoked_at
                 and (not r.expires_at or r.expires_at > time.time()) and (r.verified_at or 0) <= at
                 and _proof(r, at, at) and not r.payload.get('execution_failure')])}
    checked = []
    for item in items:
        row = available.get(item.get('memory_id'))
        if (not row or item.get('evidence_ref') != row.evidence_ref or
                item.get('strategy_version_id') != row.strategy_version_id or
                not item.get('finding') or not row.payload['finding'].startswith(item['finding']) or
                item.get('content_hash',row.content_hash) != row.content_hash):
            raise ValueError('REPLAY_MEMORY_UNCONFIRMED')
        checked.append({**item,'memory_layer':research_memory_layer(row)})
    return checked


def memory_variant(items, references, *, use_memory, exclude_layer):
    kept, hidden = list(items), set()
    while True:
        survivors = []
        for item in kept:
            ids = {item.get(k) for k in ('memory_id','evidence_ref','content_hash')} - {None}
            derived = any(ref.get('memory_id') in hidden for ref in (item.get('evidence_refs') or []) if isinstance(ref,dict))
            if not use_memory or (exclude_layer and item.get('memory_layer') == exclude_layer) or ids & hidden or derived:
                hidden.update(ids)
            else:
                survivors.append(item)
        if len(survivors)==len(kept):
            break
        kept = survivors
    return kept, [ref for ref in references if ref not in hidden]


def memory_exposure(arm):
    """Count distinct IDs per arm. Reusing one memory at two steps is still one exposure."""
    shown, uses = {}, {}
    for step in arm.get('recall', {}).values():
        shown.update(step['shown'])
        for entry in step['usage']:
            uses.setdefault(entry['memory_id'], set()).add(entry['use'])
    result = {}
    for layer in LAYERS:
        ids = {key for key, value in shown.items() if value == layer}
        result[layer] = {'shown': len(ids), **{
            use: sum(use in uses.get(key, ()) for key in ids) for use in ('cited', 'adopted', 'rejected')
        }}
    return result


def compare(frame, facts, token_budget, *, use_memory=True, exclude_layer=None):
    """A/B/C receive one immutable scope and equal caps. Results are proposals only."""
    result = {'frame': frame, 'memory': use_memory, 'budget_per_arm': token_budget, 'arms': {},
              'default': 'A', 'independent': False, 'net_return': None, 'drawdown': None}
    if not frame['ready_ids'] and not frame['has_position']:
        for arm in 'ABC':
            result['arms'][arm] = {'action': 'WAIT', 'calls': 0, 'tokens': 0, 'selection_tested': False}
        result['state'] = 'NO_ELIGIBLE_CANDIDATES'
        return result
    if not facts or not frame.get('input_hash') or digest(facts) != frame['input_hash']:
        raise ValueError('REPLAY_UNFROZEN_HISTORY')
    if exclude_layer and (not use_memory or exclude_layer not in LAYERS):
        raise ValueError('REPLAY_MEMORY_MODE_INVALID')
    role_items = {}
    for role, key in [('analysis', 'memory'), ('decision', 'decision_memory')]:
        raw = (facts.get(key) or {}).get('items') or []
        role_items[role] = _replay_memory(frame,raw,role) if use_memory else raw
    items = role_items['analysis'] + role_items['decision']
    kept, refs = memory_variant(items, facts.get('allowed_evidence_refs', []),
                                use_memory=use_memory, exclude_layer=exclude_layer)
    result.update(excluded_layer=exclude_layer, memory_count=len(kept),
                  layer_counts={key:sum(item.get('memory_layer')==key for item in items) for key in LAYERS})
    if (exclude_layer and not result['layer_counts'][exclude_layer]) or (not use_memory and not items):
        return {**result, 'state':'NO_LAYER_SAMPLE'}
    pool = facts['entry_candidate_pool']
    eligible = [item for item in pool['candidates'] if item['strategy_version_id'] in frame['ready_ids']]
    for candidate in eligible:
        evidence = candidate.get('factor_evidence') or {}
        if ((frame.get('proof') != 'LEGACY_PAIRED_REQUESTS' or 'factor_evidence_hash' in candidate)
                and candidate.get('factor_evidence_hash') != digest(evidence)
                or any(not 0 < x.get('source_bar_closed_at',0) <= x.get('available_at',0) <= frame['as_of']
                       for x in evidence.get('factors',[]))):
            raise ValueError('REPLAY_FACTOR_UNAVAILABLE')
    if (len(eligible) != len(set(frame['ready_ids'])) or
            any(not (c['eligibility'] and c['readiness']) or c.get('eligibility_reasons')
                or c.get('readiness_reasons') or not c['signal_closed_at'] <= frame['as_of'] < c['signal_valid_until']
                for c in eligible)):
        raise ValueError('REPLAY_CANDIDATE_INVALID')
    result['evaluation'] = {
        'metrics':['missed_positive_return','wait_avoided_loss','net_return','drawdown','tokens','elapsed_ms'],
        'eligibility':'subsequent_unconsumed_same_cost_dataset_window',
        'minimum_complete_windows_for_comparison':1, 'automatic_promotion':False,
        'reject':['scope_changed','incomplete_comparison','invalid_evidence','unconfirmed_model'],
    }
    if token_budget <= 0:
        return {**result, 'state': 'FROZEN'}
    # Use one configured research model for all roles and arms. No CLI workspaces or trading actions.
    base = {key: facts[key] for key in ('market','position_management_context','position','prior_plan','portfolio',
            'account_risk_constraints','allowed_evidence_refs') if facts.get(key) is not None}
    base['allowed_evidence_refs'] = [v for v in refs if v not in {i['memory_id'] for i in items}]
    def scoped_memory(target, role, versions):
        matched = [i for i in role_items[role] if i in kept and
                   (not i.get('strategy_version_id') or i['strategy_version_id'] in versions)]
        if matched:
            target['memory'] = {'items':matched}
            target['allowed_evidence_refs'] = [*base['allowed_evidence_refs'], *(i['memory_id'] for i in matched)]
        return len(matched)
    base['scope'] = {k: frame[k] for k in ('symbol','source','as_of','has_position','data_gap','risk_blocked')}
    base['eligible'] = eligible
    analysis_input = dict(base)
    scoped_memory(analysis_input,'analysis',frame['ready_ids'])
    uncertain = (frame['has_position'] or frame['data_gap'] or frame['risk_blocked'] or len(eligible) != 1
                 or any(i.get('evidence', {}).get('counter_evidence') for i in kept))
    selection = {}

    def lock_model(info):
        fingerprint = {'model': info['model'], **info['expected_selection']}
        if selection and selection != fingerprint:
            raise ValueError('REPLAY_MODEL_CHANGED')
        selection.update(fingerprint)
        summary['calls'] += 1

    for arm in 'ABC':
        started = time.monotonic()
        summary = result['arms'][arm] = {'calls': 0, 'tokens': 0, 'receipts': [], 'selection_tested': False}

        def ask(step, instructions, inputs, schema):
            key = digest([arm, step, instructions, inputs, token_budget])
            answer, receipt = run_professional('research', 'role-replay-' + key,
                'Offline historical research only. No trade, tool, external action or new data. ' + instructions,
                inputs, schema.model_json_schema(), token_budget // 2, output_cap=1800, on_dispatch=lock_model)
            summary['tokens'] += receipt['charged_tokens']
            summary['receipts'].append({'task': receipt['task_id'], 'actual': receipt.get('actual_model'),
                                        'usage': receipt.get('usage'), 'accounting':receipt.get('usage_accounting')})
            if receipt.get('actual_model') is None:
                summary['model_unconfirmed'] = True
            elif receipt['actual_model'] != selection['model']:
                raise ValueError('REPLAY_MODEL_CHANGED')
            parsed = schema.model_validate(answer).model_dump()
            shown = {item['memory_id']:item['memory_layer'] for item in inputs.get('memory',{}).get('items',[])}
            usage = parsed.get('memory_usage', [])
            claims = {item['memory_id'] for item in usage}
            if len(usage) != len(claims) or not claims <= shown.keys():
                raise ValueError('REPLAY_REFERENCE_NOT_FROZEN')
            cited = shown.keys() & set(parsed.get('supporting_evidence', []))
            summary.setdefault('recall',{})[step] = {'shown':shown, 'usage':[
                *usage, *({'memory_id': key, 'use': 'cited'} for key in sorted(cited - claims))]}
            return parsed

        try:
            decision = dict(base)
            if arm == 'A' and not frame['has_position']:
                thesis = ask('select', 'Compare every ready id. Select one or wait.', analysis_input, PoolSelection)
                if not set(thesis.get('supporting_evidence',[])) <= set(analysis_input['allowed_evidence_refs']):
                    raise ValueError('REPLAY_REFERENCE_NOT_FROZEN')
                if validate_selection(frame, thesis)['status'] != 'COMPLETE':
                    raise ValueError('POOL_COMPARISON_INCOMPLETE')
                summary['selection_tested'] = True
                chosen = thesis['selected_strategy_version_id']
                if chosen is None:
                    summary.update(action='WAIT', coverage=frame['ready_ids'])
                    continue
                decision.update(eligible=[c for c in eligible if c['strategy_version_id'] == chosen], analysis=thesis)
            elif arm != 'C' or uncertain:
                view = ask('market', 'Use the given symbol, source and as_of in UTC seconds. Describe conditions, expiry and invalidation without picking a strategy.',
                           {k: v for k, v in analysis_input.items() if k != 'eligible'}, MarketView)
                if (any(view[k] != frame[k] for k in ('source', 'symbol', 'as_of'))
                        or view['valid_until'] <= frame['as_of']):
                    raise ValueError('REPLAY_MARKET_VIEW_INVALID')
                decision['analysis'] = view
            # A version-specific recall after selection must not reveal the historical winner to other arms.
            versions = [c['strategy_version_id'] for c in decision['eligible']] if arm == 'A' else []
            summary['decision_memories'] = scoped_memory(decision,'decision',versions)
            choice = ask('decide', 'Compare exactly the supplied eligible rows. You may wait. '
                'For an existing position only manage the existing thesis or wait. Select an id only for CONSIDER_ENTRY.',
                decision, ReplayChoice)
            target = {**frame, 'ready_ids': [row['strategy_version_id'] for row in decision['eligible']]}
            validate_choice(target, choice)
            summary.update(choice, coverage=frame['ready_ids'], selection_tested=not frame['has_position'])
        except (ValueError, KeyError, TypeError) as error:
            if isinstance(error, ResearchTerminalFailure):
                receipt = error.receipt
                summary['tokens'] += receipt.get('charged_tokens', 0)
                summary['receipts'].append({'task': receipt.get('task_id'), 'actual': receipt.get('actual_model'),
                                            'usage': receipt.get('usage'), 'accounting':receipt.get('usage_accounting'),
                                            'failure': receipt.get('error_code')})
            code = str(error)
            summary['error'] = code if code.isupper() and code.replace('_','').isalnum() else 'REPLAY_INVALID_OUTPUT'
            summary['disqualified'] = True
            summary['usage_incomplete'] = len(summary['receipts']) < summary['calls']
            if summary['usage_incomplete']:
                summary['tokens'] = None
        finally:
            summary['elapsed_ms'] = int((time.monotonic() - started) * 1000)
            summary['memory_exposure'] = memory_exposure(summary)
    arms = result['arms'].values()
    result['exposed_layers'] = [layer for layer in LAYERS if any(
        not arm.get('error') and arm['memory_exposure'][layer]['shown'] for arm in arms)]
    result.update(model=selection, frozen_at=int(time.time()), state='INCOMPLETE' if any(r.get('error') for r in arms)
                  else 'MODEL_UNCONFIRMED' if any(r.get('model_unconfirmed') for r in arms)
                  else 'AWAIT_INDEPENDENT_OUTCOMES')
    return result


def score(result, rows):
    """Use unconsumed future validation only. These are strategy-window comparisons, never realized PnL."""
    frame = result['frame']
    if frame['has_position'] or not frame['ready_ids'] or result['state'] != 'AWAIT_INDEPENDENT_OUTCOMES':
        return result
    by_window = {}
    for row in rows:
        version, report = row['strategy_version_id'], row['report']
        window = (report.get('windows') or {}).get('oos') or []
        metrics = ((report.get('segments') or {}).get('oos') or {}).get('metrics') or {}
        if (not independent_research_report(report) or len(window) != 2
                or not max(result['frozen_at'], frame['observed_at']) < window[0] < window[1] <= time.time()
                or report.get('funding_status') not in ('CONFIGURED_RATE_APPLIED', 'OFFICIAL_SETTLEMENT_HISTORY')
                or not metrics.get('trade_count') or report.get('symbol') != frame['symbol']
                or report.get('market_source') != frame['source'] or not report.get('cost_model_hash')
                or report.get('strategy_hash') != frame['definitions'].get(version)
                or not all(type(metrics.get(k)) in (float, int) and math.isfinite(metrics[k])
                           for k in ('net_return', 'max_drawdown'))):
            continue
        key = (*window, report['cost_model_hash'], row['cost_parameters_hash'], report['dataset_hash'])
        by_window.setdefault(key, {}).setdefault(version, {'evaluation_id': row['id'],
            'net_return': metrics['net_return'], 'drawdown': metrics['max_drawdown']})
    for key, evaluations in sorted(by_window.items()):
        if set(evaluations) != set(frame['ready_ids']):
            continue
        best = max(value['net_return'] for value in evaluations.values())
        for arm in result['arms'].values():
            version = arm.get('selected_strategy_version_id')
            if arm['action'] == 'WAIT':
                arm.update(wait_avoided_loss=best < 0, missed_positive_return=max(0, best))
            elif version in evaluations and arm['action'] == 'CONSIDER_ENTRY':
                arm.update(strategy_window=evaluations[version])
            else:
                raise ValueError('REPLAY_CHOICE_OUTSIDE_WINDOW')
        return {**result, 'state': 'INDEPENDENT_STRATEGY_COMPARISON', 'independent': True,
                'window': list(key[:2]), 'unit': 'return_ratio', 'evidence': evaluations,
                'cost_model_hash': key[2], 'cost_parameters_hash': key[3], 'dataset_hash': key[4],
                'realized_pnl': None, 'default': 'A'}
    return result


def score_saved(frame, path):
    result = json.loads(path.read_text(encoding='utf-8-sig'))
    if result.get('frame') != frame or result.get('digest') != digest({k: v for k, v in result.items() if k != 'digest'}):
        raise ValueError('REPLAY_SOURCE_CHANGED')
    result.pop('digest')
    with read_engine().connect() as db:
        rows = db.execute(text("""
            SELECT v.id,v.strategy_version_id,v.report,j.request
            FROM adaptive_strategy_validation_runs v
            JOIN adaptive_strategy_research_jobs j ON j.owner_id=v.owner_id AND j.account_id=:account
              AND j.id=v.report->>'research_job_id' AND j.state='COMPLETED'
              AND j.result->'report'->>'evaluation_id'=v.id
            WHERE v.strategy_version_id=ANY(:versions) AND v.report->>'out_of_sample'='true'
            ORDER BY v.created_at,v.id
        """), {'account': frame['account_id'], 'versions': frame['ready_ids']}).mappings().all()
    return score(result, ({**row, 'cost_parameters_hash': digest({k: row.request.get(k) for k in
                  ('fee_rate','slippage','funding_rate','execution_exchange')})} for row in rows
                  if row.request.get('fee_rate') is not None and row.request.get('slippage') is not None))


if __name__ == '__main__':
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('account', type=int)
    args.add_argument('event_id')
    args.add_argument('--budget', type=int, default=0, help='maximum tokens per arm, 0 freezes only')
    modes = args.add_mutually_exclusive_group()
    modes.add_argument('--without-memory', action='store_true')
    modes.add_argument('--exclude-layer', choices=LAYERS, help='remove only original evidence in one layer')
    args.add_argument('--score', type=Path, help='previous comparison JSON, reads later evidence without calling models')
    params = args.parse_args()
    frame, facts = freeze_cycle(params.account, params.event_id)
    result = score_saved(frame, params.score) if params.score else compare(frame, facts, params.budget,
        use_memory=not params.without_memory, exclude_layer=params.exclude_layer)
    print(canonical_json({**result, 'digest': digest(result)}))
