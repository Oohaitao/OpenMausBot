"""Canonical training, immutable batch selection and training-only conclusions."""
from types import SimpleNamespace

from services.evidence_hash import digest
from services.research_math import trial_family, selection_evidence
from services.research_budget import check_budget
from services.research_frozen_replay import FrozenFactorIndex, replay_candidate
from services.research_training_statistics import block_interval, historical_price_index, semantic_hash, statistics


def eligible_combinations(result, config):
    return [row['combination_id'] for row in result.get('combination_matrix', [])
        if row.get('state') == 'COMPLETED' and row.get('gate', {}).get('state') == 'PASSED'
        and (not config.require_baselines or row.get('kind') == 'BASELINE' or row.get('uplift'))]


def training_conclusion(result, config):
    """State what was actually tested; never generalize one failure to a topic."""
    rows = result.get('combination_matrix', [])
    if not rows:
        return None
    evidence = [{'combination_id': row['combination_id'], 'state': row.get('state'),
        'gate_state': row.get('gate', {}).get('state'),
        'trade_count': row.get('gate', {}).get('trade_count'),
        'final_net_return_percent': row.get('gate', {}).get('final_net_return_percent'),
        'rejection_reasons': row.get('gate', {}).get('reasons', []),
        'error_code': row.get('error_code')} for row in rows]
    count = len({row.get('definition_hash') for row in rows})
    remaining = max(0, config.max_train_combinations - result.get('train_combination_count', count))
    facts = []
    for row in evidence:
        if row['trade_count'] is not None and row['final_net_return_percent'] is not None:
            facts.append(f"{row['combination_id']}：{row['trade_count']} 笔交易，净收益率 {row['final_net_return_percent']}%，"
                f"门禁 {row['gate_state']}，原因 {'、'.join(row['rejection_reasons']) or '无'}")
        else:
            facts.append(f"{row['combination_id']}：{row['state']}，错误 {row['error_code'] or '无'}")
    return {'scope': 'TESTED_RULES_ONLY', 'tested_unique_rules': count,
        'training_limit': config.max_train_combinations, 'remaining_training_capacity': remaining,
        'evidence': evidence,
        'summary': f'本轮实际训练 {count} 组不同规则，账户上限 {config.max_train_combinations} 组。'
            + '；'.join(facts) + '。结论仅覆盖已测试规则，不能据此认定整个课题没有可用策略。'
            + (f'尚有 {remaining} 组训练额度未使用；模型结束本轮不代表额度耗尽。' if remaining else '')}


STOP_ERRORS = {'RESEARCH_CANCELLED', 'RESEARCH_LEASE_LOST', 'RESEARCH_RUNTIME_BUDGET_EXCEEDED'}


def compare(journal, request, snapshot, manifest, inputs, decision):
    matrix = list(journal.result.get('combination_matrix', []))
    plan = journal.result['research_plan']
    directions = {d['direction_id']: d for d in plan['directions']}
    budget = snapshot['effective_budget']
    factor_index = FrozenFactorIndex(inputs[2]['rows'])
    prices = historical_price_index(inputs[0], request.start, request.end)
    for proposal in decision.combinations:
        check_budget()
        draft = proposal.definition
        direction = directions.get(proposal.direction_id)
        if not direction or direction['direction'] != draft.direction:
            raise ValueError('COMBINATION_OUTSIDE_PLAN')
        definition = draft.model_dump()
        fingerprint = digest(definition)
        existing = next((r for r in matrix if r['combination_id'] == proposal.combination_id), None)
        if existing:
            if (existing['definition_hash'] != fingerprint or existing['kind'] != proposal.kind
                    or existing['direction_id'] != proposal.direction_id or existing.get('baseline_id') != proposal.baseline_id):
                raise ValueError('COMBINATION_ID_CONFLICT')
            continue
        if any(r['semantic_hash'] == semantic_hash(definition) for r in matrix):
            raise ValueError('DUPLICATE_TRAINING_COMBINATION')
        if len(matrix) >= budget['max_train_combinations']:
            raise ValueError('TRAIN_COMBINATION_LIMIT_REACHED')
        baseline = next((r for r in matrix if r['combination_id'] == proposal.baseline_id
            and r['kind'] == 'BASELINE' and r['state'] == 'COMPLETED' and r['direction_id'] == proposal.direction_id), None)
        if (proposal.baseline_id and not baseline or proposal.kind == 'COMBINATION'
                and budget['require_baselines'] and not baseline):
            raise ValueError('COMBINATION_BASELINE_REQUIRED')
        row = {**proposal.model_dump(), 'definition_hash': fingerprint, 'semantic_hash': semantic_hash(definition),
               'dataset_hash': manifest['data_hash'], 'plan_hash': digest(plan), 'oos_exposed': False,
               'experiment_id': journal.result['experiments'][-1]['experiment_id']}
        try:
            report = replay_candidate(request, snapshot, manifest, row, inputs=inputs, factor_index=factor_index)
            segment = report['segments']['rolling_replay']
            stats = statistics(draft, segment, inputs[0], request, inputs[1], request.end, prices=prices)
            row.update(state='COMPLETED', gate=report['train_gate'], statistics=stats,
                       math_evidence=segment.get('math_evidence'), replay_hash=report['replay_hash'])
            if baseline:
                events = {event['entry_at']: event for event in baseline['statistics']['events']}
                deltas = [event['net_horizon_return'] - events[event['entry_at']]['net_horizon_return']
                          for event in stats['events'] if event['entry_at'] in events]
                row['uplift'] = {'baseline_id': proposal.baseline_id, 'common_events': len(deltas),
                    'common_sample_net_expectancy_delta': sum(deltas)/len(deltas) if deltas else None,
                    'full_window_net_return_delta': segment['metrics']['net_return'] - baseline['gate']['metrics']['net_return'],
                    'common_sample_uncertainty': block_interval(deltas, int(fingerprint[:8], 16)), 'selection_adjusted': False}
        except ValueError as exc:
            if str(exc) in STOP_ERRORS:
                raise
            row.update(state='FAILED', error_code=str(exc))
        row['training_evidence_hash'] = digest({k: row.get(k) for k in ('definition_hash','dataset_hash','gate','diagnostics','uplift')})
        matrix.append(row)
        journal.save('COMPARE_COMBINATION', {k: row[k] for k in ('combination_id','definition_hash','state')},
                     updates={'combination_matrix': matrix, 'train_combination_count': len(matrix)})
    journal.save('COMPARE_BATCH_COMPLETE', {'total': len(matrix)}, phase='DECIDE', workflow={'answer': None})


def freeze(journal, ids, rule, budget):
    result = journal.result
    eligible = set(eligible_combinations(result, SimpleNamespace(**budget)))
    if (not ids or len(set(ids)) != len(ids) or len(ids) > min(budget['max_candidates'],budget['max_trials'])
            or not set(ids) <= eligible):
        raise ValueError('CANDIDATE_TRAIN_GATE_REQUIRED')
    by_id = {r['combination_id']: r for r in result['combination_matrix']}
    batch = {'trial_family': trial_family(result['combination_matrix']), 'schema_version': 'candidate_batch_v1', 'combination_ids': ids, 'selection_rule': rule,
             'dataset_hash': result['dataset']['data_hash'], 'plan_hash': digest(result['research_plan']),
             'skipped_directions': {}, 'selection_bias': 'TRAIN_SELECTED_MULTIPLE_CANDIDATES',
             'multiple_testing_adjusted': False, 'candidates': [
                {'combination_id': key, 'definition_hash': by_id[key]['definition_hash'],
                 'definition': by_id[key]['definition'], 'train_gate': by_id[key]['gate'], 'state': 'PENDING'}
                for key in ids]}
    batch['batch_hash'] = digest(batch)
    journal.save('BATCH_FROZEN', {'combination_ids': ids, 'batch_hash': batch['batch_hash']},
                 phase='FINISH' if result.get('campaign_phase') == 'TRAINING' else 'EVALUATE',
                 updates={'candidate_batch': batch}, workflow={'answer': None})


def evaluate(journal, request, snapshot, manifest, inputs):
    batch = journal.result['candidate_batch']
    trials = list(journal.result.get('trials', []))
    for entry in batch['candidates']:
        check_budget()
        if entry['state'] != 'PENDING':
            continue
        try:
            report = replay_candidate(request, snapshot, manifest, entry, inputs=inputs)
            report['math_evidence'] = selection_evidence(report['segments']['rolling_replay'].get('math_evidence'),
                                                         batch.get('trial_family'), entry['definition_hash'])
            trial = {'state': report['state'], 'report': report}
        except ValueError as exc:
            if str(exc) in STOP_ERRORS:
                raise
            trial = {'state': 'REJECTED', 'error_code': str(exc)}
        trial.update({k: entry[k] for k in ('combination_id','definition','definition_hash')})
        entry['state'] = 'COMPLETED' if 'report' in trial else 'FAILED'
        trials.append(trial)
        journal.save('EVALUATE_CANDIDATE', {k: trial[k] for k in ('combination_id','definition_hash','state')},
                     updates={'candidate_batch':batch, 'trials':trials, 'trial_count':len(trials)})
    journal.save('BATCH_COMPLETE', {'trial_count':len(trials)}, phase='FINISH')
