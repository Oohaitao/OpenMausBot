"""Read-only, train-window factor diagnostics over frozen observations."""
import numpy as np

from services.research_budget import check_budget
from services.evidence_hash import digest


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
    result = {'schema_version':'factor_stability_grid_v1','scope':'DESCRIPTIVE_TRAIN_ONLY','horizons_seconds':horizons,
              'windows':[[boundaries[i],boundaries[i+1]] for i in range(3)],'rows':rows,'ablations':ablations,
              'minimum_samples':10,'independent_oos':False,'multiple_testing_adjusted':False,
              'limitations':['Common nonoverlapping labels use the longest horizon; missing observations are excluded.',
                             'In-sample standardized composites are descriptive only, not causal signals or strategy returns.',
                             'No parameter selection, profitability test, significance claim or execution authorization.']}
    return {**result,'evidence_hash':digest(result)}
