"""Capital-scoped hard limits including durable unresolved reservations."""
from services.trading_plans.position_kernel import decimal


def available_entry_margin(*, equity, cash, margin_used, entry_limit, total_ratio, reserved_margin=0):
    """The same margin budget for real and simulated account sizing.

    cash is already net of venue holds or local pending reservations.
    Reserved margin affects the total margin cap, not cash a second time.
    """
    equity,cash,used,entry,total,reserved=map(decimal,
        (equity,cash,margin_used,entry_limit,total_ratio,reserved_margin))
    return max(decimal(0),min(cash,entry,equity*total-used-reserved))


def check_limits(policy, *, equity, margin_used, positions, reservations, proposed):
    equity = decimal(equity)
    if equity <= 0:
        raise ValueError('ACCOUNT_EQUITY_UNAVAILABLE')
    gross, risk = decimal(0), decimal(0)
    by_symbol = {}
    for fact in [*positions, *reservations, proposed]:
        size = abs(decimal(fact['quantity']))
        if not size:
            continue
        price = decimal(fact['reference_price'])
        stop = fact.get('stop_loss')
        if price <= 0 or stop is None or decimal(stop) <= 0:
            raise ValueError('ACCOUNT_POSITION_RISK_UNCONFIRMED')
        notional = size * price
        gross += notional
        risk += size * abs(price-decimal(stop))
        by_symbol[fact['symbol']] = by_symbol.get(fact['symbol'], decimal(0)) + notional
    margins = [decimal(margin_used), decimal(proposed['margin']),
        *(decimal(f['margin']) for f in reservations)]
    if any(value < 0 for value in margins):
        raise ValueError('ACCOUNT_MARGIN_EVIDENCE_INVALID')
    margin = sum(margins, decimal(0))
    checks = {'ACCOUNT_GROSS_EXPOSURE_LIMIT': gross <= equity*decimal(policy.max_gross_exposure_ratio),
        'ACCOUNT_MARGIN_LIMIT': margin <= equity*decimal(policy.max_margin_ratio),
        'ACCOUNT_STOP_RISK_LIMIT': risk <= equity*decimal(policy.max_stop_risk_ratio),
        'ACCOUNT_SYMBOL_CONCENTRATION_LIMIT': all(v <= equity*decimal(policy.max_symbol_exposure_ratio) for v in by_symbol.values())}
    for reason, passed in checks.items():
        if not passed:
            raise ValueError(reason)
    return {'gross_exposure': str(gross), 'margin_used': str(margin), 'stop_risk': str(risk),
        'symbol_exposure': {k: str(v) for k, v in by_symbol.items()}}


def correlation_report(series):
    """Aligned factual returns only; insufficient data does not become zero."""
    import math
    output = []
    names = sorted(series)
    for i, a in enumerate(names):
        for b in names[i+1:]:
            points = sorted(set(series[a]) & set(series[b]))
            pairs = [(float(series[a][t]), float(series[b][t])) for t in points
                     if series[a][t] is not None and series[b][t] is not None]
            if any(not math.isfinite(x) or not math.isfinite(y) for x, y in pairs):
                raise ValueError('NON_FINITE_PORTFOLIO_RETURN')
            n = len(pairs)
            corr = None
            if n >= 3:
                mx, my = sum(x for x, _ in pairs)/n, sum(y for _, y in pairs)/n
                vx = sum((x-mx)**2 for x, _ in pairs)
                vy = sum((y-my)**2 for _, y in pairs)
                if vx and vy:
                    corr = sum((x-mx)*(y-my) for x, y in pairs)/(vx*vy)**.5
            output.append({'symbols': [a, b], 'sample_count': n, 'correlation': corr,
                           'status': 'AVAILABLE' if corr is not None else 'INSUFFICIENT_VARIATION_OR_DATA'})
    return {'pairs': output, 'authority': 'ANALYTICS_ONLY_HARD_LIMITS_UNCHANGED'}
