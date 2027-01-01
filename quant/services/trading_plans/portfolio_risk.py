"""Capital-scoped hard limits including durable unresolved reservations."""
from services.trading_plans.position_kernel import decimal


def available_entry_margin(*, equity, cash, margin_used, entry_limit, total_ratio, reserved_margin=0):
    """Account equity is total margin equity, not the available balance.

    cash is already net of venue holds or local pending reservations.
    Reserved margin affects the total margin cap, not cash a second time.
    """
    equity,cash,used,entry,total,reserved=map(decimal,
        (equity,cash,margin_used,entry_limit,total_ratio,reserved_margin))
    return max(decimal(0),min(cash,entry,equity*min(decimal(1),total)-used-reserved))


def check_limits(policy, *, equity, margin_used, positions, reservations, proposed, spot_usd=None, observation=False):
    equity = decimal(equity)
    if equity <= 0:
        raise ValueError('ACCOUNT_EQUITY_UNAVAILABLE')
    gross, risk = decimal(0), decimal(0)
    by_symbol = {}
    missing_stop = False
    # Fully paid spot can lose its full value. Do not invent a stop or credit the wallet as cash.
    for symbol, value in (spot_usd or {}).items():
        amount = decimal(value)
        if amount <= 0:
            raise ValueError('SPOT_VALUATION_UNAVAILABLE')
        gross += amount
        risk += amount
        by_symbol[symbol] = amount
    for fact in [*positions, *reservations, proposed]:
        size = abs(decimal(fact['quantity']))
        if not size:
            continue
        price = decimal(fact['reference_price'])
        stop = fact.get('stop_loss')
        if price <= 0:
            raise ValueError('ACCOUNT_POSITION_RISK_UNCONFIRMED')
        notional = size * price
        gross += notional
        if stop is None or decimal(stop) <= 0:
            if not observation:
                raise ValueError('ACCOUNT_POSITION_RISK_UNCONFIRMED')
            missing_stop = True
        else:
            risk += size * abs(price-decimal(stop))
        by_symbol[fact['symbol']] = by_symbol.get(fact['symbol'], decimal(0)) + notional
    margins = [decimal(margin_used), decimal(proposed['margin']),
        *(decimal(f['margin']) for f in reservations)]
    if any(value < 0 for value in margins):
        raise ValueError('ACCOUNT_MARGIN_EVIDENCE_INVALID')
    margin = sum(margins, decimal(0))
    checks = {'ACCOUNT_GROSS_EXPOSURE_LIMIT': gross <= equity*decimal(policy.max_gross_exposure_ratio),
        'ACCOUNT_MARGIN_LIMIT': margin <= equity*min(decimal(1),decimal(policy.max_margin_ratio)),
        'ACCOUNT_STOP_RISK_LIMIT': risk <= equity*decimal(policy.max_stop_risk_ratio),
        'ACCOUNT_SYMBOL_CONCENTRATION_LIMIT': all(v <= equity*decimal(policy.max_symbol_exposure_ratio) for v in by_symbol.values())}
    for reason, passed in checks.items():
        if not passed:
            raise ValueError(reason)
    return {'gross_exposure': str(gross), 'margin_used': str(margin), 'stop_risk': None if missing_stop else str(risk),
        'symbol_exposure': {k: str(v) for k, v in by_symbol.items()}}


def rule_comparison(facts):
    """Explain the original candidates without invoking a model or looking up current balances."""
    from .cycle_evidence import decision_capital

    assets = facts.get('portfolio') or {}
    result = dict(state='UNKNOWN', calls=0, currency=assets.get('currency'),
                  observed_at=assets.get('observed_at'), orders_submitted=0)
    if facts.get('instrument_id'):
        # Equity entry sizing and lot rounding already happen before either role is called.
        candidate = facts.get('candidate') or {}
        result['costs'] = facts.get('cost_basis')
        if assets.get('status') != 'available':
            return {**result, 'reason':'CAPITAL_GAP'}
        instrument = facts['instrument_id']
        if any(item['instrument_id']==instrument for item in assets['reservations']):
            return {**result, 'reason':'PENDING_ORDER'}
        if candidate.get('quantity') is None:
            return {**result, 'reason':'NO_RULE_CANDIDATE'}
        current = next((decimal(p['quantity']) for p in assets['positions'] if p['instrument_id']==instrument),decimal(0))
        delta = decimal(candidate['quantity'])
        if candidate['action']=='REDUCE':
            if not current or not 0 < delta <= abs(current):
                return {**result,'reason':'POSITION_UNCONFIRMED'}
            delta = -delta if current>0 else delta
        elif candidate['action'] not in ('ADD','OPEN'):
            return {**result,'reason':'NO_RULE_CANDIDATE'}
        target = current + delta
        return {**result,'state':'FLAT' if target==0 else 'RULE_CANDIDATE',
                'action':candidate['action'],'current':str(current),'target':str(target),'delta':str(delta),
                'reserved_margin':assets.get('pending_reserved_usd'),'unit':instrument}

    symbol = facts.get('symbol')
    pool = facts.get('entry_candidate_pool') or {}
    ready, rejected = [], []
    for row in sorted(pool.get('candidates') or [], key=lambda c:c['strategy_version_id']):
        version = row['strategy_version_id']
        reasons = list(row.get('eligibility_reasons') or []) + list(row.get('readiness_reasons') or [])
        if not row.get('eligibility') or not row.get('readiness') or version not in (pool.get('ready_ids') or []):
            reasons = reasons or ['NOT_READY']
        elif not (row.get('signal_closed_at',0) <= (pool.get('market_asof') or 0) < (row.get('signal_valid_until') or 0)):
            reasons.append('EXPIRED_SIGNAL')
        if reasons:
            rejected.append({'version':version, 'reasons':reasons})
        else:
            ready.append(row)
    result.update(excluded=rejected, ready=len(ready), entry_margin_limit=facts.get('entry_margin_limit'),
                  samples=[{'version':r['strategy_version_id'], **(r.get('evaluation_sample') or {})} for r in ready])
    capital = decision_capital(assets,symbol,'WAIT')
    if capital=='CAPITAL_GAP':
        return {**result,'reason':capital}
    if 'pending_orders' not in assets or assets['pending_orders']:
        return {**result,'reason':'PENDING_ORDER','pending':assets.get('pending_orders')}
    if assets['positions'].get(symbol):
        return {**result,'state':'KEEP','reason':'POSITION_HELD'}
    if not ready or capital!='AVAILABLE' or 'PROPOSE_ENTRY' not in (facts.get('allowed_actions') or []):
        return {**result,'state':'KEEP','reason':capital if capital!='AVAILABLE' else 'NO_RULE_CANDIDATE'}
    # Compare like-for-like historical returns only. These do not predict the next fill.
    comparable = set()
    for row in ready:
        sample = row.get('evaluation_sample') or {}
        window = sample.get('window') or []
        if (not sample.get('independent') or not sample.get('costs_available')
                or not sample.get('trade_count') or sample.get('net_return') is None
                or len(window)!=2 or not window[0]<window[1]<=pool['market_asof']
                or not all(sample.get(k) for k in ('cost_model_hash','cost_parameters_hash','dataset_hash'))):
            return {**result,'reason':'INCOMPLETE_NET_EVIDENCE'}
        comparable.add((*window, sample['cost_model_hash'],sample['cost_parameters_hash'],sample['dataset_hash'],
                        (row.get('holding_policy') or {}).get('max_holding_seconds')))
    if len(comparable)!=1:
        return {**result,'reason':'NONCOMPARABLE_SAMPLES'}
    best = max(ready,key=lambda r:decimal(r['evaluation_sample']['net_return']))
    if decimal(best['evaluation_sample']['net_return'])<=0:
        return {**result,'state':'KEEP','reason':'NONPOSITIVE_SAMPLE','action':'WAIT'}
    positive = [r for r in ready if decimal(r['evaluation_sample']['net_return'])>0]
    if len({r['definition']['direction'] for r in positive})!=1:
        return {**result,'state':'KEEP','reason':'OPPOSING_SIGNALS','action':'WAIT'}
    result.update(selected_strategy_version_id=best['strategy_version_id'],action='CONSIDER_ENTRY',
                  state='RESEARCH_ONLY',reason='QUANTITY_UNCONFIRMED')
    portion = (best['definition'].get('management_rules') or {}).get('initial_position_portion')
    holding = best.get('holding_policy') or {}
    if portion and holding.get('max_position_portion') and result['entry_margin_limit'] is not None:
        result['margin_ceiling'] = str(min(decimal(result['entry_margin_limit']),
            decimal(assets['total_assets'])*min(decimal(portion),decimal(holding['max_position_portion']))))
    return result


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
