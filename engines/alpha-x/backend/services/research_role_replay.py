"""Offline role comparison over frozen cycle inputs. No execution, admission or account writes.

Run from the backend with python -m services.research_role_replay ACCOUNT EVENT.
Use --budget for an existing analysis snapshot to compare the three prompts.
"""
import argparse
import json
import math
from pathlib import Path
import time
from typing import Literal
from pydantic import Field
from sqlalchemy import text

from database.connection import read_engine
from services.entry_candidate_service import validate_selection
from services.evidence_hash import digest, canonical_json
from services.professional_quant import run_professional, ResearchTerminalFailure
from services.quant_memory import independent_research_report
from services.strategy_schema import Strict
from services.trading_plans.decision_contract import PoolSelection


class MarketView(Strict):
    symbol: str
    source: str
    as_of: int
    valid_until: int
    summary: str = Field(min_length=1, max_length=480)
    invalidation: str = Field(min_length=1, max_length=200)
    counter_evidence: list[str] = Field(max_length=4)


class ReplayChoice(Strict):
    compared_strategy_version_ids: list[str]
    selected_strategy_version_id: str | None
    action: Literal['WAIT', 'CONSIDER_ENTRY', 'MANAGE_EXISTING']
    reason: str = Field(min_length=1, max_length=360)


def freeze_cycle(account, event_id):
    """Do not reconstruct earlier model inputs from today's pool, approvals, price or memory."""
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as db:
        event = db.execute(text("""
            SELECT e.id,e.symbol,e.payload,e.available_at FROM adaptive_engine_events e
            JOIN accounts a ON a.id=e.account_id AND a.user_id=e.owner_id AND NOT a.is_deleted
            WHERE e.id=:id AND e.account_id=:account AND a.market_type='CRYPTO'
              AND e.event_type IN ('SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED')
        """), {'account': account, 'id': event_id}).mappings().one_or_none()
        if not event:
            raise ValueError('REPLAY_SOURCE_UNAVAILABLE')
        cycle = event.payload
        rows = db.execute(text("""
            SELECT prompt_metadata FROM agent_runs WHERE account_id=:account AND run_id=ANY(:ids)
            AND agent_key='analysis' AND status='completed' AND prompt_metadata->>'snapshot_hash' IS NOT NULL
        """), {'account': account, 'ids': cycle.get('agent_run_ids') or []}).scalars().all()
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
    frame['input_hash'] = rows[0]['snapshot_hash']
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


def compare(frame, facts, token_budget, *, use_memory=True):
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
    if token_budget <= 0:
        return {**result, 'state': 'FROZEN'}
    pool = facts['entry_candidate_pool']
    eligible = [item for item in pool['candidates'] if item['strategy_version_id'] in frame['ready_ids']]
    if (len(eligible) != len(set(frame['ready_ids'])) or
            any(not (c['eligibility'] and c['readiness']) or c.get('eligibility_reasons')
                or c.get('readiness_reasons') or not c['signal_closed_at'] <= frame['as_of'] < c['signal_valid_until']
                for c in eligible)):
        raise ValueError('REPLAY_CANDIDATE_INVALID')
    # Use one configured research model for all roles and arms. No CLI workspaces or trading actions.
    base = {key: facts[key] for key in ('market','position_management_context','position','prior_plan','portfolio',
            'account_risk_constraints','allowed_evidence_refs') if facts.get(key) is not None}
    if use_memory:
        base['memory'] = facts.get('memory', {})
    else:
        ids = {entry['memory_id'] for entry in (facts.get('memory') or {}).get('items', [])}
        base['allowed_evidence_refs'] = [key for key in base.get('allowed_evidence_refs', []) if key not in ids]
    base['scope'] = frame
    base['eligible'] = eligible
    uncertain = (frame['has_position'] or frame['data_gap'] or frame['risk_blocked'] or len(eligible) != 1
                 or any(i.get('evidence', {}).get('counter_evidence') for i in base.get('memory', {}).get('items', [])))
    selection = {}

    def lock_model(info):
        fingerprint = {'model': info['model'], **info['expected_selection']}
        if selection and selection != fingerprint:
            raise ValueError('REPLAY_MODEL_CHANGED')
        selection.update(fingerprint)

    for arm in 'ABC':
        started = time.monotonic()
        summary = result['arms'][arm] = {'calls': 0, 'tokens': 0, 'receipts': [], 'selection_tested': False}

        def ask(step, instructions, inputs, schema):
            key = digest([arm, step, instructions, inputs, token_budget])
            summary['calls'] += 1
            answer, receipt = run_professional('research', 'role-replay-' + key,
                'Offline historical research only. No trade, tool, external action or new data. ' + instructions,
                inputs, schema.model_json_schema(), token_budget // 2, output_cap=1800, on_dispatch=lock_model)
            summary['tokens'] += receipt['charged_tokens']
            summary['receipts'].append({'task': receipt['task_id'], 'actual': receipt.get('actual_model'),
                                        'usage': receipt.get('usage')})
            if receipt.get('actual_model') != selection['model']:
                raise ValueError('REPLAY_MODEL_UNCONFIRMED')
            return schema.model_validate(answer).model_dump()

        try:
            decision = dict(base)
            if arm == 'A' and not frame['has_position']:
                thesis = ask('select', 'Compare every ready id. Select one or wait.', base, PoolSelection)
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
                           {k: v for k, v in base.items() if k != 'eligible'}, MarketView)
                if (any(view[k] != frame[k] for k in ('source', 'symbol', 'as_of'))
                        or view['valid_until'] <= frame['as_of']):
                    raise ValueError('REPLAY_MARKET_VIEW_INVALID')
                decision['analysis'] = view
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
                                            'usage': receipt.get('usage'), 'failure': receipt.get('error_code')})
            code = str(error)
            summary['error'] = code if code.isupper() and code.replace('_','').isalnum() else 'REPLAY_INVALID_OUTPUT'
            summary['disqualified'] = True
            summary['usage_incomplete'] = len(summary['receipts']) < summary['calls']
        finally:
            summary['elapsed_ms'] = int((time.monotonic() - started) * 1000)
    result.update(model=selection, frozen_at=int(time.time()), state='INCOMPLETE' if any(r.get('error') for r in result['arms'].values())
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
    args.add_argument('--without-memory', action='store_true')
    args.add_argument('--score', type=Path, help='previous comparison JSON, reads later evidence without calling models')
    params = args.parse_args()
    frame, facts = freeze_cycle(params.account, params.event_id)
    result = score_saved(frame, params.score) if params.score else compare(frame, facts, params.budget,
                                                                         use_memory=not params.without_memory)
    print(canonical_json({**result, 'digest': digest(result)}))
