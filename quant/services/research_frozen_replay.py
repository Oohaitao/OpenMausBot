"""Canonical evaluations over the archived market, funding and factor observations."""
from types import SimpleNamespace

from services.evidence_hash import digest
from services.research_artifacts import ArtifactStore, read_frozen_replay
from services.research_backtest import _factor_provenance
from services.research_budget import check_budget
from services.research_request import TIMEFRAMES
from services.research_train_gate import preview
from services.strategy_backtester import EVALUATOR_VERSION, VALIDATION_COST_POLICY, FactorSeries, replay
from services.strategy_schema import StrategyDSL, registered_names
from services.trading_plans.position_kernel import evaluated_policy


class FrozenFactorIndex:
    """Task-local index of archived observations; no shared or persistent cache."""
    def __init__(self, observations):
        self.rows = {}
        for i, row in enumerate(observations):
            if i % 1000 == 0:
                check_budget()
            self.rows.setdefault((row['factor_name'], row['period']), []).append(row)
        self.series = {}

    def features(self, strategy, request, definitions):
        required = {(rule.name, rule.period) for rule in strategy.factor_requirements}
        for key in sorted(required):
            if key not in self.series:
                self.series.update(_build_features({key}, request, definitions, self.rows.get(key, [])))
        return {key: self.series[key] for key in sorted(required)}


def _features(strategy, request, definitions, observations):
    required = {(rule.name, rule.period) for rule in strategy.factor_requirements}
    return _build_features(required, request, definitions, observations)


def _build_features(required, request, definitions, observations):
    points = {key: [] for key in required}
    for i, row in enumerate(observations):
        if i % 1000 == 0:
            check_budget()
        key = (row['factor_name'], row['period'])
        if key not in required or row['value'] is None:
            continue
        if row['exchange'] != request.market_source or row['symbol'] != request.symbol:
            raise ValueError('RESEARCH_FROZEN_EVIDENCE_MISMATCH')
        width = TIMEFRAMES[row['period']]
        opened = row['timestamp']
        ready = max(opened + width, row['available_at'])
        if ready >= opened + 2 * width or ready > request.end:
            continue
        definition = definitions[key[0]]
        points[key].append((ready, row['value'], {'snapshot_id': row['id'],
            'definition_hash': definition.get('definition_hash') or digest(definition),
            'candle_open_at': opened, 'candle_closed_at': opened + width, 'available_at': ready,
            'recorded_at': row['created_at'], 'availability_basis': row['availability_basis']}))
    for key, values in points.items():
        if not values:
            raise ValueError('FACTOR_HISTORY_UNAVAILABLE:' + key[0])
    return {key: FactorSeries(sorted(points[key], key=lambda row: row[0])) for key in sorted(points)}


def replay_candidate(request, snapshot, manifest, version, *, inputs=None, factor_index=None):
    definitions = snapshot['factor_definitions']
    if (manifest['account_id'] != request.account_id or manifest['symbol'] != request.symbol
            or manifest['market_source'] != request.market_source or manifest['start'] != request.start
            or manifest['end'] != request.end or manifest['training_cutoff'] != request.end
            or manifest['config_revision'] != snapshot['revision'] or manifest['oos_included'] is not False
            or manifest['risk_version'] != digest(snapshot['trader_risk_constraints'])):
        raise ValueError('RESEARCH_FROZEN_EVIDENCE_MISMATCH')
    if digest(version['definition']) != version['definition_hash']:
        raise ValueError('IMMUTABLE_STRATEGY_HASH_MISMATCH')
    token = registered_names.set(frozenset(definitions))
    try:
        strategy = StrategyDSL.model_validate(version['definition'])
    finally:
        registered_names.reset(token)
    allowed = {(name, combo.period) for combo in request.factor_combinations for name in combo.factors}
    if (strategy.family != request.family or strategy.symbols != [request.symbol]
            or strategy.market_sources != [request.market_source] or not strategy.research_only
            or request.matching_timeframe not in strategy.compatible_matching_timeframes
            or any((r.name, r.period) not in allowed for r in strategy.factor_requirements)):
        raise ValueError('RESEARCH_CANDIDATE_SCOPE_INVALID')
    bars, funding, factors = inputs or read_frozen_replay(ArtifactStore(), manifest)
    features = (factor_index.features(strategy, request, definitions) if factor_index is not None
                else _features(strategy, request, definitions, factors['rows']))
    budget = SimpleNamespace(**snapshot['effective_budget'])
    risk = snapshot['trader_risk_constraints']
    segment = replay(strategy, bars, features, fee_rate=request.fee_rate, slippage=request.slippage,
        initial=request.initial_equity, start=request.start, end=request.end, funding=funding,
        risk_policy=risk, trade_cooldown_minutes=budget.trade_cooldown_minutes)
    gate = preview(strategy, bars, features, request, budget, funding, report=segment, risk_policy=risk)
    evidence = [_factor_provenance(name, period, series, definitions[name])
                for (name, period), series in features.items()]
    return {'schema_version': 'adaptive_evaluation_v2', 'evaluator_version': EVALUATOR_VERSION,
        'evidence_kind': 'CONFIGURED_WINDOW_ROLLING_REPLAY', 'out_of_sample': False,
        'cost_basis': 'POSITION_MARGIN', 'validation_independence': {'independent': False, 'selection_consumed': True},
        'dataset_hash': manifest['data_hash'], 'dataset_id': manifest['dataset_id'],
        'factor_snapshot_hash': manifest['factor_snapshot_hash'], 'strategy_hash': version['definition_hash'],
        'risk_policy': risk, 'risk_policy_version': digest(risk), 'holding_policy': evaluated_policy(version['definition'], risk),
        'factor_provenance': evidence, 'factor_provenance_hash': digest(evidence), 'train_gate': gate,
        'validation_cost_policy': VALIDATION_COST_POLICY, 'cost_model_hash': digest(VALIDATION_COST_POLICY),
        'funding_status': manifest['funding_coverage']['status'], 'market_source': request.market_source,
        'symbol': request.symbol, 'replay_hash': digest(segment), 'segments': {'rolling_replay': segment},
        'windows': {'rolling_replay': [request.start, request.end]},
        'state': 'SUPPORTED' if gate['state'] == 'PASSED' else 'REJECTED', 'orders_submitted': 0}
