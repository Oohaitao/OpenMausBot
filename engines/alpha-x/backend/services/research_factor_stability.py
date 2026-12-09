"""Read-only, train-window factor diagnostics over frozen observations."""
import math
from collections import Counter
from datetime import datetime, timezone

import numpy as np
from scipy.special import stdtr

from services.research_budget import check_budget
from services.evidence_hash import digest
from services.research_request_timeframes import TIMEFRAMES


def frozen_observation_audit(manifest, inputs):
    """Describe archived point-in-time provenance; do not infer signal causality."""
    bars, _, factors = inputs
    rows = factors['rows']
    cutoff = manifest['training_cutoff']
    counts = Counter()
    bases = Counter()
    identities = set()
    for index, row in enumerate(rows):
        if index % 1000 == 0:
            check_budget()
        basis = row.get('availability_basis') or 'UNKNOWN'
        bases[basis] += 1
        at, opened = row['available_at'], row['timestamp']
        width = TIMEFRAMES[row['period']]
        identity = (row['exchange'],row['symbol'],row['period'],row['factor_name'],opened)
        if identity in identities:
            counts['duplicate_identity'] += 1
        identities.add(identity)
        if (row['exchange'],row['symbol']) != (manifest['market_source'],manifest['symbol']):
            counts['scope_mismatch'] += 1
        if at < opened + width:
            counts['before_bar_close'] += 1
        if at > cutoff:
            counts['after_cutoff'] += 1
        if at >= opened + 2*width:
            counts['late_for_next_bar'] += 1
        if row['value'] is None:
            counts['missing_value'] += 1
        if basis == 'RECONSTRUCTED_CLOSED_BAR':
            counts['reconstructed'] += 1
        elif basis == 'OBSERVED_DATABASE_WRITE':
            counts['observed'] += 1
        else:
            counts['unknown_basis'] += 1
        recorded = row.get('created_at')
        if recorded:
            dt = datetime.fromisoformat(recorded.replace('Z','+00:00'))
            stamp = (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()
            # available_at is integer seconds; compare at its actual precision.
            if int(stamp) > at:
                counts['recorded_after_claimed_availability'] += 1
                if basis == 'OBSERVED_DATABASE_WRITE':
                    counts['observed_recorded_after_availability'] += 1
            if int(stamp) > cutoff:
                counts['recorded_after_cutoff'] += 1
        else:
            counts['record_time_missing'] += 1
    future_bars = sum(int(b['timestamp'])+60>cutoff for b in bars)
    snapshot_matches = digest(rows)==factors['snapshot_hash']==manifest['factor_snapshot_hash']
    issues = ('duplicate_identity','scope_mismatch','before_bar_close','after_cutoff','observed_recorded_after_availability')
    result = {'schema_version':'frozen_observation_audit_v1','scope':'ARCHIVE_PROVENANCE_ONLY',
              'dataset_hash':manifest['data_hash'],'training_cutoff':cutoff,'minute_rows':len(bars),
              'future_minute_rows':future_bars,'factor_rows':len(rows),'availability_bases':dict(bases),
              'snapshot_hash_matches':snapshot_matches,'counts':{key:counts[key] for key in (*issues,
                  'late_for_next_bar','missing_value','reconstructed','observed','unknown_basis',
                  'recorded_after_claimed_availability','recorded_after_cutoff','record_time_missing')},
              'status':'TIMESTAMP_OR_IDENTITY_ANOMALIES' if future_bars or not snapshot_matches or any(counts[k] for k in issues) else 'CHECKED_TIMESTAMPS_AND_IDENTITY_CONSISTENT',
              'provenance_status':'RECONSTRUCTED_ONLY' if rows and counts['reconstructed']==len(rows) else
                  'OBSERVED_ONLY' if rows and counts['observed']==len(rows) else 'MIXED_OR_UNKNOWN',
              'limitations':['Reconstructed timestamps are not proof of actual contemporaneous collection.',
                             'Archive provenance does not establish absence of future leakage in arbitrary code or signals.']}
    return {**result,'evidence_hash':digest(result)}


def nominal_holm_family(rows):
    """Conditional Pearson null diagnostics across the entire planned grid.

    Uncomputable cells count in the family size. Serial dependence may invalidate
    the nominal IID null; these values are descriptive and never gate decisions.
    """
    cells = [cell for row in rows for cell in row['cells']]
    tested = []
    for cell in cells:
        r, n = cell['ic'], cell['sample_count']
        cell['iid_nominal_p'] = cell['iid_holm_p'] = None
        if r is None or n < 10:
            continue
        p = 0.0 if abs(r)==1 else float(2*stdtr(n-2,-abs(r)*math.sqrt((n-2)/(1-r*r))))
        cell['iid_nominal_p'] = p
        tested.append(cell)
    previous = 0.0
    for index,cell in enumerate(sorted(tested,key=lambda c:c['iid_nominal_p'])):
        previous = max(previous,min(1.0,cell['iid_nominal_p']*(len(cells)-index)))
        cell['iid_holm_p'] = previous
    return {'method':'HOLM_CONDITIONAL_PEARSON_IID_NULL','planned_cells':len(cells),'computed_cells':len(tested),
            'unavailable_cells':len(cells)-len(tested),'serial_dependence_accounted_for':False,
            'scope':'FIXED_FACTOR_GRID_ONLY','inferential_status':'ASSUMPTIONS_NOT_ESTABLISHED',
            'strategy_profitability_corrected':False,'ablation_tests_included':False}


def _ic(x, y):
    if len(x) < 10:
        return None
    a, b = x - x.mean(), y - y.mean()
    scale = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.clip(np.dot(a, b) / scale, -1, 1)) if scale > 0 else None


def _sample_times(times, width):
    kept = []
    for at in sorted(times):
        if not kept or at >= kept[-1] + width:
            kept.append(at)
    return kept


def factor_stability_grid(features, bars, start, cutoff, horizon):
    """Fixed horizons and chronological thirds; no candidate ranking or orders.

    Each factor uses the same anchors across all horizons. Pairwise ablation
    describes an equal-weight standardized composite on matched observations,
    not a fitted strategy. All cells are explicitly in-sample diagnostics.
    """
    horizons = [horizon, 2 * horizon, 4 * horizon]
    width = horizons[-1]
    prices = {int(b['timestamp']) + 60: float(b['close']) for b in bars
              if start <= int(b['timestamp']) + 60 <= cutoff}
    boundaries = [start, start + (cutoff-start)//3, start + 2*(cutoff-start)//3, cutoff]
    values = {}
    for key, points in sorted(features.items()):
        check_budget()
        values[key] = {int(at):float(value) for at,value in points
                       if start <= at < cutoff and np.isfinite(value)}

    def anchors(keys, begin, end):
        common = set.intersection(*(set(values[k]) for k in keys))
        return _sample_times((at for at in common if begin <= at and at+width <= end
                              and prices.get(at,0)>0 and all(prices.get(at+h,0)>0 for h in horizons)),width)

    def labels(times):
        return np.asarray([[prices[at+h]/prices[at]-1 for h in horizons] for at in times],dtype=float).reshape(-1,len(horizons))

    rows = []
    for key in values:
        check_budget()
        cells = []
        for i in range(3):
            times = anchors([key],boundaries[i],boundaries[i+1])
            x = np.asarray([values[key][at] for at in times],dtype=float)
            y = labels(times)
            for j,h in enumerate(horizons):
                cells.append({'window':i,'horizon_seconds':h,'sample_count':len(times),'ic':_ic(x,y[:,j])})
        stability = []
        for h in horizons:
            observed = [cell['ic'] for cell in cells if cell['horizon_seconds']==h and cell['ic'] is not None]
            stability.append({'horizon_seconds':h,'available_windows':len(observed),
                              'ic_range': [min(observed),max(observed)] if len(observed)==3 else None,
                              'sign_consistent': bool(all(v>0 for v in observed) or all(v<0 for v in observed)) if len(observed)==3 else None})
        rows.append({'factor':key[0],'period':key[1],'cells':cells,'stability':stability})
    # Compare factors only on their identical timestamps, within the same
    # period. A fixed-size family avoids quadratic growth of model context.
    ablations = []
    periods = sorted({key[1] for key in values})
    for period in periods:
        keys = [key for key in values if key[1]==period and values[key]]
        if len(keys)<2:
            continue
        check_budget()
        times = anchors(keys,start,cutoff)
        if len(times)<10:
            ablations.append({'period':period,'sample_count':len(times),'status':'INSUFFICIENT_COMMON_OBSERVATIONS','factors':[k[0] for k in keys]})
            continue
        matrix = np.asarray([[values[key][at] for key in keys] for at in times],dtype=float)
        deviation = matrix.std(axis=0)
        usable = deviation>0
        keys = [key for key,ok in zip(keys,usable) if ok]
        if len(keys)<2:
            ablations.append({'period':period,'sample_count':len(times),'status':'INSUFFICIENT_VARIABLE_FACTORS','factors':[k[0] for k in keys]})
            continue
        matrix = matrix[:,usable]
        standardized = (matrix-matrix.mean(axis=0))/matrix.std(axis=0)
        total = standardized.sum(axis=1)
        full = total/len(keys)
        label = labels(times)[:,0]
        baseline = _ic(full,label)
        removals = []
        for j,key in enumerate(keys):
            removed = _ic((total-standardized[:,j])/(len(keys)-1),label)
            removals.append({'factor':key[0],'ic_without':removed,
                             'ic_difference':removed-baseline if removed is not None and baseline is not None else None})
        ablations.append({'period':period,'sample_count':len(times),'status':'OBSERVED','factors':[k[0] for k in keys],
                          'horizon_seconds':horizon,'ic_full':baseline,'removals':removals})
    nominal_family = nominal_holm_family(rows)
    result = {'schema_version':'factor_stability_grid_v1','scope':'DESCRIPTIVE_TRAIN_ONLY','horizons_seconds':horizons,
              'windows':[[boundaries[i],boundaries[i+1]] for i in range(3)],'rows':rows,'ablations':ablations,
              'minimum_samples':10,'independent_oos':False,'multiple_testing_adjusted':False,
              'nominal_multiple_comparison':nominal_family,
              'limitations':['Common nonoverlapping labels use the longest horizon; missing observations are excluded.',
                             'In-sample standardized composites are descriptive only, not causal signals or strategy returns.',
                             'Conditional IID p-values account for grid multiplicity only; serial dependence is untested.',
                             'No parameter selection, profitability test, significance claim or execution authorization.']}
    return {**result,'evidence_hash':digest(result)}
