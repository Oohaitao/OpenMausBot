"""OpenMausBot Quant global training selection, frozen membership and rolling replay ranking."""
from itertools import zip_longest

from services.evidence_hash import canonical_json, digest

TERMINAL = {'COMPLETED', 'CANCELLED', 'FAILED', 'INTERRUPTED'}


def frozen_candidates(job):
    batch = job['result'].get('candidate_batch')
    if not batch:
        return []
    original = {key: value for key, value in batch.items() if key != 'batch_hash'}
    if digest(original) != batch['batch_hash']:
        raise ValueError('CANDIDATE_BATCH_IMMUTABLE')
    dataset_hash = job['result']['dataset']['data_hash']
    if dataset_hash != batch['dataset_hash']:
        raise ValueError('FROZEN_DATASET_CHANGED')
    return batch['candidates']


def select_training(jobs, accept_interrupted):
    selected, rejected, seen = [], [], set()
    for job in jobs:
        result = job['result']
        if job['state'] not in TERMINAL:
            raise ValueError('CAMPAIGN_TRAINING_INCOMPLETE')
        if result.get('trials') or result.get('candidates'):
            raise ValueError('CAMPAIGN_PREMATURE_FORMAL_EXPOSURE')
        if job['state'] != 'COMPLETED':
            if result.get('continuation_available') and not accept_interrupted:
                raise ValueError('CAMPAIGN_RESEARCH_CONTINUATION_AVAILABLE')
            rejected.append({'job_id': job['id'], 'reason': job['error_code'] or job['state']})
            continue
        candidates = frozen_candidates(job)
        if not candidates:
            rejected.append({'job_id': job['id'], 'reason': 'NO_MODEL_FROZEN_CANDIDATES'})
            continue
        matrix = {row['definition_hash']: row for row in result['combination_matrix']}
        for candidate in candidates:
            definition = candidate['definition']
            row = matrix.get(candidate['definition_hash'])
            if (digest(definition) != candidate['definition_hash'] or not row
                    or row['combination_id'] != candidate['combination_id']
                    or candidate['train_gate'] != row.get('gate')):
                raise ValueError('VALIDATION_BATCH_MEMBERSHIP_INVALID')
            reasons = []
            if row['gate']['state'] != 'PASSED':
                reasons.append('TRAIN_GATE_REJECTED')
            if row['kind'] != 'COMBINATION' or len(definition['factor_requirements']) < 2:
                reasons.append('BASELINE_CONTROL_ONLY')
            uplift = row.get('uplift') or {}
            if (uplift.get('full_window_net_return_delta') or 0) <= 0:
                reasons.append('NO_POSITIVE_BASELINE_GAIN')
            canonical = {key: value for key, value in definition.items() if key != 'name'}
            canonical['factor_requirements'] = sorted(canonical['factor_requirements'], key=canonical_json)
            fingerprint = digest(canonical)
            if fingerprint in seen:
                reasons.append('DUPLICATE_STRATEGY')
            identity = {'job_id': job['id'], 'combination_id': row['combination_id']}
            if reasons:
                rejected.append({**identity, 'reasons': reasons})
                continue
            seen.add(fingerprint)
            selected.append({**identity, 'definition_hash': candidate['definition_hash'], 'semantic_hash': fingerprint,
                'definition': definition, 'train_gate': row['gate'], 'uplift': uplift,
                'statistics': {k: v for k, v in row['statistics'].items() if k != 'events'},
                'dataset_hash': result['dataset']['data_hash'], 'per_job_batch_hash': result['candidate_batch']['batch_hash']})
    groups = {}
    for row in sorted(selected, key=lambda r: float(r['statistics'].get('net_expectancy') or 0), reverse=True):
        definition = row['definition']
        group = (tuple(definition['symbols']), tuple(definition['compatible_matching_timeframes']),
                 definition['direction'], definition['family'])
        groups.setdefault(group, []).append(row)
    ordered = [item for layer in zip_longest(*groups.values()) for item in layer if item is not None]
    rejected.extend({'job_id': r['job_id'], 'combination_id': r['combination_id'],
                     'reason': 'GLOBAL_TRAIN_SELECTION_LIMIT'} for r in ordered[20:])
    return ordered[:20], rejected


def rank_evaluations(evaluations):
    def rank(row):
        metrics = row['segments']['rolling_replay']
        trades = metrics.get('trade_count') or 0
        return (metrics.get('sharpe') or 0, (metrics.get('net_return') or 0) / max(1, trades),
                metrics.get('max_drawdown') or 0, trades)

    qualified = sorted((row for row in evaluations if row['state'] == 'SUPPORTED'), key=rank, reverse=True)
    return [{**row, 'rank': index, 'ranking_basis': list(rank(row))} for index, row in enumerate(qualified[:10], 1)]
