"""Train-only combination statistics from the Alpha-X research evaluator."""
import math
import random

from services.research_budget import check_budget
from services.strategy_schema import TIMEFRAMES, digest


def wilson(wins, count):
    if not count: return None
    z = 1.959963984540054
    p = wins/count; den = 1+z*z/count
    center = (p+z*z/(2*count))/den
    half = z*math.sqrt(p*(1-p)/count+z*z/(4*count*count))/den
    return [max(0., center-half), min(1., center+half)]


def block_interval(values, seed):
    """Seeded moving-block bootstrap; small samples explicitly lack an interval."""
    if len(values) < 10: return {'interval': None, 'reason': 'INSUFFICIENT_EVENTS', 'count': len(values)}
    rng = random.Random(seed); n = len(values); width = max(2, int(math.sqrt(n)))
    estimates = []
    for iteration in range(400):
        if iteration % 40 == 0: check_budget()
        sample = []
        while len(sample) < n:
            start = rng.randrange(n)
            sample.extend(values[(start+i) % n] for i in range(width))
        estimates.append(sum(sample[:n])/n)
    estimates.sort()
    return {'interval': [estimates[10], estimates[389]], 'count': n, 'method': 'CIRCULAR_MOVING_BLOCK_BOOTSTRAP',
            'block_events': width, 'replicates': 400, 'seed': seed, 'multiple_testing_adjusted': False}


def statistics(candidate, report, bars, request, funding, cutoff):
    prices = {int(b['timestamp']): float(b['open']) for b in bars if request.start <= int(b['timestamp']) < cutoff}
    horizon = TIMEFRAMES[request.matching_timeframe]
    sign = 1 if candidate.direction == 'long' else -1
    outcomes, after = [], request.start
    for trade in report['trades']:
        at = trade['entry_at']; end = at+horizon
        if at < after or at not in prices or end not in prices: continue
        gross = sign*(prices[end]/prices[at]-1)
        historical = prices.get(at-horizon)
        regime = 'RISING_PAST_HORIZON' if historical and prices[at] >= historical else 'FALLING_PAST_HORIZON' if historical else 'UNKNOWN'
        fee_rate = 0. if request.fee_rate is None else request.fee_rate
        slippage = 0. if request.slippage is None else request.slippage
        leverage = float(trade['fill_ledger']['leverage'])
        net = gross-2*(fee_rate+slippage)/leverage
        if funding:
            net -= sign*sum(float(v) for t, v in funding.items() if at <= int(t) < end)/leverage
        outcomes.append({'entry_at': at, 'end_at': end, 'gross_direction_return': gross,
                         'net_horizon_return': net, 'regime': regime})
        after = end
    count = len(outcomes); wins = sum(e['gross_direction_return'] > 0 for e in outcomes)
    pnls = [t['net_pnl']/(t['entry_price']*t['size']) for t in report['trades'] if t['size'] > 0]
    positives = [x for x in pnls if x > 0]; losses = [-x for x in pnls if x < 0]
    regime_stats = {}
    for regime in sorted({e['regime'] for e in outcomes}):
        rows = [e for e in outcomes if e['regime'] == regime]
        hit = sum(e['gross_direction_return'] > 0 for e in rows)
        regime_stats[regime] = {'count': len(rows), 'direction_hit_rate': hit/len(rows), 'wilson_95': wilson(hit, len(rows))}
    ledger = report.get('capital_ledger') or {}
    # Keep the canonical capital ledger with the training evidence.  The
    # matrix summary may omit individual events, but it must still expose the
    # exact balance and cost totals used for the gate.
    return {'direction_hit_rate': wins/count if count else None, 'direction_hit_count': wins,
            'direction_event_count': count, 'direction_hit_rate_wilson_95': wilson(wins, count),
            'direction_unavailable_reason': None if count else 'NO_NON_OVERLAPPING_COMPLETED_HORIZON_SIGNALS',
            'signal_definition': 'Canonical DSL trade entry at next minute open; fixed matching-timeframe horizon; non-overlapping events.',
            # A report-level win rate is not evidence when no canonical trade
            # ledger exists.  Keep the metric aligned with the exact trades
            # used for this combination so an empty experiment cannot inherit
            # a stale or model-reported rate.
            'trade_count': len(pnls), 'net_profitable_trade_rate': report['metrics']['win_rate'] if pnls else None,
            'net_expectancy': sum(pnls)/len(pnls) if pnls else None,
            'payoff_ratio': (sum(positives)/len(positives))/(sum(losses)/len(losses)) if positives and losses else None,
            'signal_coverage': count/max(1, (cutoff-request.start)//horizon), 'coverage_denominator': max(1, (cutoff-request.start)//horizon),
            'fee_available': request.fee_rate is not None,
            'slippage_available': request.slippage is not None,
            'funding_available': bool(funding),
            'fee_applied': request.fee_rate is not None,
            'slippage_applied': request.slippage is not None,
            'funding_applied': (ledger.get('cost_availability') or {}).get('funding_applied', bool(funding)),
            'cost_completeness': 'COMPLETE' if request.fee_rate is not None and request.slippage is not None and bool(funding) else ('PARTIAL' if request.fee_rate is not None or request.slippage is not None or bool(funding) else 'NONE'),
            'net_expectancy_uncertainty': block_interval(pnls, int(digest(candidate.model_dump())[:8], 16)),
            'regime_statistics': regime_stats, 'events': outcomes, 'training_only': True,
            'cost_basis':'POSITION_MARGIN', 'capital_ledger': ledger,
            'trade_ledger': report.get('trades', []),
            'limitations': ['Direction hit rate differs from net profitable trade rate.',
                           'Training comparisons are exploratory, not independent OOS significance.',
                           'No order-book capacity model; fixed-horizon returns and canonical exits have different denominators.']}


def semantic_hash(definition):
    value = {k:v for k,v in definition.items() if k not in {'name','family','research_only','evaluation_horizons'}}
    for key in ('symbols','market_sources','factor_timeframes','regime_allow','compatible_matching_timeframes'):
        if key in value:value[key] = sorted(value[key])
    value['factor_requirements'] = sorted([{k:v for k,v in r.items() if k not in {'role','group'}}
        for r in value.get('factor_requirements',[])],key=digest)
    return digest(value)
