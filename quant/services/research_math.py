"""Diagnostics on fixed-period net equity. No admission or sizing decisions."""
import math
from collections import Counter

import numpy as np
from scipy import stats
from qtmath.check import min_track_record_length
from qtmath.level10_research_ml import probabilistic_sharpe_ratio, deflated_sharpe_ratio

VERSION = 'quant-trading-math@19e52378e8ac499bd833d51c35bb6efbadf4315c'
DAY = 86400


def daily_evidence(curve, initial, start, end, *, sessions=False):
    # Closed minute bars carry the timestamp of their right boundary.
    if sessions:
        closes = {}
        for p in curve:
            closes[(p['timestamp'] - 1) // DAY] = p
        points = list(closes.values())[1:-1]  # edge sessions may be partial
    else:
        points = ([{'timestamp': start, 'equity': initial}] if start % DAY == 0 else [])
        points += [p for p in curve if p['timestamp'] % DAY == 0]
    dates = [int(p['timestamp']) for p in points]
    result = dict(library=VERSION, period='OBSERVED_SESSION' if sessions else 'UTC_DAY',
                  window=[start, end], closes=dates, unit='NET_EQUITY_FRACTION',
                  observations=max(0, len(points)-1), benchmark=0, confidence=.95,
                  psr=None, mintrl=None, dsr=None, dsr_reason='TRIAL_HISTORY_UNKNOWN')
    if not sessions and any(b-a != DAY for a, b in zip(dates, dates[1:])):
        return dict(result, reason='MISSING_DAY')
    values = np.asarray([p['equity'] for p in points], dtype=float)
    if np.any(values <= 0) or not np.isfinite(values).all():
        return dict(result, reason='INVALID_EQUITY')
    r = values[1:] / values[:-1] - 1
    result['returns'] = r.tolist()
    if len(r) < 10:
        return dict(result, reason='SHORT_SAMPLE')
    if np.ptp(r) < 1e-14:
        return dict(result, reason='CONSTANT_RETURNS')
    sr = float(r.mean()/r.std(ddof=1))
    skew = float(stats.skew(r, bias=False))
    kurt = float(stats.kurtosis(r, fisher=False, bias=False))
    if not math.isfinite(skew+kurt) or 1-skew*sr+(kurt-1)*sr**2/4 <= 0:
        return dict(result, reason='UNSTABLE_MOMENTS')
    n = min_track_record_length(sr, 0, skew, kurt)
    return dict(result, sharpe_per_period=sr, skew=skew, kurtosis=kurt,
                psr=probabilistic_sharpe_ratio(sr, 0, len(r), skew, kurt),
                mintrl=math.ceil(n) if n is not None else None,
                mintrl_reason=None if n is not None else 'BENCHMARK_NOT_EXCEEDED',
                assumption='IID_DIAGNOSTIC_ONLY')


def trial_family(matrix):
    """Same frozen window and plan, including losing combinations."""
    members = [row['definition_hash'] for row in matrix]
    out = dict(trials=len(matrix), members=members, scope='WITHIN_PLAN_ONLY')
    evidence = [row.get('math_evidence') or {} for row in matrix]
    if len(matrix) < 2:
        return dict(out, dsr_reason='TOO_FEW_TRIALS')
    if (len({(row.get('dataset_hash'), row.get('plan_hash')) for row in matrix}) != 1
            or any(m.get('sharpe_per_period') is None or m['closes'] != evidence[0]['closes'] for m in evidence)):
        return dict(out, dsr_reason='INCOMPLETE_FAMILY')
    # Participation ratio of the return correlation matrix estimates independent dimensions.
    corr = np.corrcoef([m['returns'] for m in evidence])
    rank = len(matrix)**2 / float(np.square(corr).sum())
    sigma = float(np.std([m['sharpe_per_period'] for m in evidence], ddof=1))
    out.update(effective_trials=round(rank), effective_rank=rank, method='CORRELATION_PARTICIPATION_RATIO',
               sharpe_std=sigma)
    return dict(out, dsr_reason='NO_INDEPENDENT_SPREAD' if round(rank) < 2 or sigma <= 0 else None)


def selection_evidence(evidence, family, fingerprint):
    if not family or not evidence or fingerprint not in family['members']:
        return evidence
    summary = {**evidence, **family}
    if not family['dsr_reason'] and evidence.get('sharpe_per_period') is not None:
        summary['dsr'] = deflated_sharpe_ratio(evidence['sharpe_per_period'], family['effective_trials'],
            family['sharpe_std'], evidence['observations'], evidence['skew'], evidence['kurtosis'])
    return summary


def funding_evidence(report, segment):
    checks = segment.get('funding_settlement_checks')
    coverage = (report.get('cost_evidence') or {}).get('funding_coverage') or {}
    if (report.get('funding_coverage_verified') is True and coverage.get('expected_events') == 0
            and coverage.get('observed_events') == 0 and checks == []):
        return 'NO_SETTLEMENT_DUE'
    if not checks:
        return 'CHECKS_NOT_RECORDED' if checks is None else 'COVERAGE_UNCONFIRMED'
    states = {item.get('status') for item in checks}
    if states == {'NO_POSITION'}:
        return 'NO_POSITION'
    if states <= {'SETTLED', 'NO_POSITION'}:
        return 'SETTLED'
    return 'COVERAGE_UNCONFIRMED'


def summary(report):
    segments = report.get('segments') or {}
    segment = segments.get('rolling_replay') or segments.get('oos') or {}
    evidence = report.get('math_evidence') or segment.get('math_evidence') or {}
    checks = segment.get('funding_settlement_checks') or []
    ledger = segment.get('capital_ledger') or {}
    costs = ledger.get('cost_availability')
    metrics = segment.get('metrics') or {}
    proof = report.get('validation_independence') or {}
    if not segment and not evidence:
        return None
    return {**{k: v for k, v in evidence.items() if k not in ('returns', 'closes', 'members')},
            'reason': evidence.get('reason') if evidence else 'LEGACY_REPORT',
            'qualified': report.get('qualified'), 'qualification_blockers': report.get('qualification_blockers') or [],
            'causal_coverage': report.get('causal_coverage'), 'evaluator_version': report.get('evaluator_version'),
            'validation_plan_hash': proof.get('validation_plan_hash'),
            'funding_evidence': funding_evidence(report, segment) if segment else None,
            'funding_basis': report.get('funding_status') or ((report.get('cost_evidence') or {}).get('funding_coverage') or {}).get('status'),
            'funding_valuation': segment.get('funding_valuation'),
            'cost_model_hash': report.get('cost_model_hash'), 'cost_basis': ledger.get('cost_basis') or segment.get('cost_basis'),
            'cash_flow': {k:ledger.get(k) for k in ('currency','initial_equity','gross_pnl','fees','slippage_cost','funding','net_pnl','ending_equity')} if ledger else None,
            'metrics': {k:metrics.get(k) for k in ('trade_count','net_return','max_drawdown')},
            'funding_checks': dict(Counter(c['status'] for c in checks)), 'costs': costs,
            'window': (report.get('windows') or {}).get('rolling_replay') or (report.get('windows') or {}).get('oos') or evidence.get('window'),
            'independent_oos': report.get('out_of_sample') is True and proof.get('independent') is True
                               and proof.get('selection_consumed') is False,
            'source': report.get('market_source') or report.get('execution_venue'), 'symbol': report.get('symbol') or report.get('instrument_id'),
            'dataset_hash': report.get('dataset_hash'), 'strategy_hash': report.get('strategy_hash')}


def portfolio_tails(history):
    """Compare time-aligned hourly snapshot changes by source. Never add collateral pools."""
    from datetime import datetime, timezone
    from .trading_plans.portfolio_risk import correlation_report

    data, series = {}, {}
    for name, rows in history.items():
        marks = {}
        for item in rows:
            if item['equity'] is None:
                continue
            at = datetime.fromisoformat(str(item['observed_at']).replace('Z', '+00:00'))
            stamp = int((at if at.tzinfo else at.replace(tzinfo=timezone.utc)).timestamp())
            if stamp % 3600 >= 3000:
                marks.setdefault(stamp // 3600, float(item['equity']))
        changes = {}
        for hour, value in marks.items():
            prior = marks.get(hour - 1)
            if prior is not None and prior > 0:
                changes[hour] = value / prior - 1
        n = len(changes)
        result = dict(observations=n, var95=None, es95=None, period='1h', unit='EQUITY_CHANGE_RATIO',
                      cash_flows_adjusted=False)
        if n >= 20:
            losses = -np.asarray(list(changes.values()))
            cutoff = np.quantile(losses, .95)
            result.update(var95=float(cutoff), es95=float(losses[losses >= cutoff].mean()),
                          first_hour=min(changes), last_hour=max(changes))
            series[name] = changes
        data[name] = result
    return dict(sources=data, correlation=correlation_report(series))


def _execution_shortfall(side, reference, price, quantity):
    from qtmath.level09_microstructure import implementation_shortfall

    return implementation_shortfall(side, reference, [price], [quantity])


def native_fill_shortfall(fill):
    """Venue receipt against the frozen journal reference, in native quote currency."""
    reference = fill.get('reference_price')
    side, multiplier, currency = fill.get('side'), fill.get('contract_multiplier'), fill.get('quote_currency')
    result = dict(covered=0, total=1, filled_cost=None, bps=None, unit=currency)
    if (reference is None or float(reference) <= 0 or side not in ('buy', 'sell')
            or multiplier is None or float(multiplier) <= 0 or not currency):
        return result
    quantity = float(fill['quantity']) * float(multiplier)
    if quantity <= 0:
        return result
    reference = float(reference)
    cost = _execution_shortfall(side, reference, float(fill['price']), quantity)
    return dict(result, covered=1, filled_cost=cost, bps=10000*cost/(reference*quantity))


def fill_shortfall(ledger):
    """Execution component only. The existing ledger already includes this cost."""
    cost, notional, covered = 0., 0., 0
    fills = ledger.get('fills', [])
    for fill in fills:
        reference = fill.get('reference_price')
        if reference is None or float(reference) <= 0:
            continue
        opening = fill['action'] in ('OPEN', 'ADD')
        buy = opening == (float(ledger.get('direction', 1)) > 0)
        quantity = float(fill['quantity'])
        cost += _execution_shortfall('buy' if buy else 'sell', float(reference), float(fill['price']), quantity)
        notional += float(reference) * quantity
        covered += 1
    return dict(covered=covered, total=len(fills), unit=ledger.get('currency') or 'LEDGER_QUOTE',
                filled_cost=cost if covered else None, bps=10000*cost/notional if notional else None,
                benchmark='FILL_REFERENCE', includes_fees=False, opportunity_cost=None)
