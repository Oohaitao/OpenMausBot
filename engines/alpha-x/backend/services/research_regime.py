"""Market regimes inferred from explicit closed-factor evidence."""
def classify_regime(factors):
    values = {r['name']: r['value'] for r in factors}
    # Only explicit evidence supports a normalized state; missing signals do
    # not become neutral or a fabricated confidence score.
    adx = values.get('ADX14')
    rsi = values.get('RSI14')
    if adx is not None and rsi is not None and adx >= 25:
        return 'TREND_UP' if rsi > 55 else 'TREND_DOWN' if rsi < 45 else 'UNCERTAIN'
    if adx is not None and adx < 20:
        return 'RANGE'
    deviation = values.get('EMA20')
    if deviation is not None and rsi is not None:
        if deviation > .005 and rsi > 55:
            return 'TREND_UP'
        if deviation < -.005 and rsi < 45:
            return 'TREND_DOWN'
        if abs(deviation) <= .005 and 40 <= rsi <= 60:
            return 'RANGE'
    return 'UNCERTAIN'


REGIME_DEPENDENCIES = {
    'RANGE': [['ADX14'], ['EMA20', 'RSI14']],
    'TREND_UP': [['ADX14', 'RSI14'], ['EMA20', 'RSI14']],
    'TREND_DOWN': [['ADX14', 'RSI14'], ['EMA20', 'RSI14']],
}


def regime_reachability(dsl):
    """Diagnose existing classifier dependencies; do not invent new regimes."""
    names = {r.name for r in dsl.factor_requirements}
    reachable = {'UNCERTAIN'}
    if 'ADX14' in names:
        reachable.add('RANGE')
    if 'RSI14' in names and names & {'ADX14', 'EMA20'}:
        reachable.update({'TREND_UP', 'TREND_DOWN'})
    if {'EMA20', 'RSI14'} <= names:
        reachable.add('RANGE')
    return {'classifier_version': 'existing_regime_v1', 'declared_factors': sorted(names),
        'reachable_states': sorted(reachable),
        'unreachable_requested_states': sorted(set(dsl.regime_allow)-reachable),
        'possible': bool(set(dsl.regime_allow) & reachable),
        'dependencies': REGIME_DEPENDENCIES}
