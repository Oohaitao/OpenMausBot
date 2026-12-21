"""Replay a frozen strategy against canonical minutes and causal factor rows."""
import json
import math
import os
from collections import defaultdict
from datetime import timezone
from types import SimpleNamespace

from sqlalchemy import text

from database.connection import factor_write_engine
from services.canonical_market.repository import MarketDataRepository
from services.evidence_hash import digest
from services.factor_materialization import calculate_history, historical_expression_error, persist_history
from services.factor_reads import active_custom_factors, lock_factor_catalog
from services.factor_registry import FACTOR_BY_NAME
from services.news_factor_evidence import replay_news_factor
from services.research_budget import check_budget
from services.research_request import ResearchRequest, TIMEFRAMES
from services.research_train_gate import preview
from services.strategy_backtester import EVALUATOR_VERSION, FactorSeries, VALIDATION_COST_POLICY, replay, verify_minutes
from services.strategy_schema import StrategyDSL, registered_names
from services.trading_risk_policy import configured_limits
from services.trading_plans.position_kernel import evaluated_policy


REPLAY_SETTING_FIELDS = (
    'training_initial_equity', 'research_fee_rate', 'research_slippage',
    'research_funding_rate', 'trade_cooldown_minutes', 'minimum_total_trades',
    'minimum_final_net_return_percent', 'maximum_factor_missing_rate',
    'max_runtime_seconds', 'max_candidates', 'max_trials', 'token_budget',
)
def configuration(connection, account, exchange, request):
    raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                             {'key': f'adaptive.research.v25.{account.id}'}).scalar_one_or_none()
    settings = json.loads(raw) if raw else {}
    if not settings.get('enabled'):
        raise ValueError('LAB_CONFIGURATION_REQUIRED')
    if any(key not in settings for key in REPLAY_SETTING_FIELDS) or not settings['training_initial_equity']:
        raise ValueError('RESEARCH_CONFIGURATION_FIELDS_REQUIRED')
    limits = configured_limits(connection, account.id, exchange, account.max_leverage)
    risk = {**limits.model_dump(), 'max_leverage': min(limits.max_leverage, account.max_leverage or limits.max_leverage)}
    budget = {key: settings[key] for key in REPLAY_SETTING_FIELDS}
    for key in ('max_candidates', 'max_trials', 'max_runtime_seconds', 'token_budget'):
        cap = getattr(request, key)
        if cap is not None:
            budget[key] = min(budget[key], cap)
    if not (1 <= budget['max_candidates'] <= budget['max_trials'] <= 32
            and 1 <= budget['max_runtime_seconds'] and 500 <= budget['token_budget'] <= 1_000_000_000):
        raise ValueError('RESEARCH_CONFIGURATION_INVALID')
    resolved = ResearchRequest.model_validate({**request.model_dump(),
        'initial_equity': budget['training_initial_equity'], 'fee_rate': budget['research_fee_rate'],
        'slippage': budget['research_slippage'], 'funding_rate': budget['research_funding_rate']})
    snapshot={'account_id':account.id,'effective_budget':budget,'trader_risk_constraints':risk,
              'revision':digest({'resources':settings,'risk':risk})}
    if request.research_mode=='AI_PYTHON':
        from services.strategy_schema import MatchSettings
        execution=connection.execute(text('SELECT values FROM adaptive_account_settings WHERE account_id=:account'),
                                     {'account':account.id}).scalar_one_or_none()
        if execution is None:
            raise ValueError('ACCOUNT_EXECUTION_CONFIGURATION_REQUIRED')
        snapshot['market_execution_timeframe']=MatchSettings.model_validate(execution).execution_timeframe
    return resolved,snapshot


def _available_samples(connection, request, rule, definition, beginning):
    width = TIMEFRAMES[rule.period]
    rows = connection.execute(text('''
        SELECT DISTINCT ON (timestamp) id, exchange, timestamp, created_at, value, historical_value, available_at, availability_basis
        FROM factor_values
        WHERE exchange IN ('binance','hyperliquid') AND symbol= :symbol AND period = :period AND factor_name = :name
          AND timestamp >= :beginning AND timestamp < :end
        AND (value IS NOT NULL OR historical_value IS NOT NULL)
        ORDER BY timestamp, CASE WHEN historical_value IS NOT NULL AND available_at IS NOT NULL
            THEN available_at ELSE EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC') END, id DESC
    '''), {'source': request.market_source, 'symbol': request.symbol, 'period': rule.period, 'name': rule.name,
           'beginning': (beginning // width - 1) * width, 'end': request.end}).mappings()
    samples = []
    for row in rows:
        reconstructed = row['historical_value'] is not None and row['available_at'] is not None
        value = row['historical_value'] if reconstructed else row['value']
        if value is None or not math.isfinite(float(value)):
            continue
        opened = int(row['timestamp'])
        recorded = row['created_at']
        available = row['available_at'] if reconstructed else None
        if available is None:
            if recorded is None:
                continue
            available = int(recorded.replace(tzinfo=recorded.tzinfo or timezone.utc).timestamp())
        ready = max(opened + width, int(available))
        if ready >= opened + 2 * width or ready > request.end:
            continue
        proof = {'snapshot_id': row['id'], 'source': row.get('exchange'), 'definition_hash': definition.get('definition_hash') or digest(definition),
                 'candle_open_at': opened, 'candle_closed_at': opened + width, 'available_at': ready,
                 'recorded_at': recorded.isoformat() if recorded else None,
                 'availability_basis': (row['availability_basis'] or 'RECONSTRUCTED_CLOSED_BAR')
                 if reconstructed else 'OBSERVED_DATABASE_WRITE'}
        samples.append((ready, float(value), proof))
    if not samples:
        raise ValueError('FACTOR_HISTORY_UNAVAILABLE:' + rule.name)
    return FactorSeries(sorted(samples, key=lambda sample: sample[0]))


def prepare_factor_history(request, snapshot, version):
    if not os.getenv('QUANT_FACTOR_WRITE_DATABASE_URL', '').strip():
        return
    grouped = defaultdict(set)
    if version:
        for rule in version['definition']['factor_requirements']:
            grouped[rule['period']].add(rule['name'])
    else:
        for combination in request.factor_combinations:
            grouped[combination.period].update(combination.factors)
    definitions = snapshot['factor_definitions']
    with factor_write_engine().begin() as connection:
        lock_factor_catalog(connection)
        active = {row.name: row for row in active_custom_factors(connection)}
        for period, names in sorted(grouped.items()):
            width = TIMEFRAMES[period]
            start = max(width, (request.start // width - 1) * width)
            supported = []
            for name in sorted(names):
                if name in FACTOR_BY_NAME:
                    supported.append(name)
                    continue
                definition = definitions.get(name, {})
                if definition.get('compute_type') != 'expression':
                    continue
                current = active.get(name)
                if current is None or current.expression != definition['expression']:
                    raise ValueError('FACTOR_DEFINITION_CHANGED:' + name)
                if historical_expression_error(current.expression) is None:
                    supported.append(name)
            if supported and start < request.end:
                rows = calculate_history(request.market_source, request.symbol, period, supported, start,
                                         request.end, active.values(), for_research=True)
                persist_history(connection, rows)


def _news_samples(connection, owner_id, rule, definition, decisions):
    samples = []
    found = False
    for index, (at, fact) in enumerate(replay_news_factor(connection, owner_id, rule.name,
                                                         definition['definition_hash'], decisions)):
        if index % 1000 == 0:
            check_budget()
        if not fact or fact['state'] != 'FRESH' or not math.isfinite(float(fact['value'])):
            samples.append((at, None, {'decision_at': at, 'state': fact['reason'] if fact else 'UNAVAILABLE'}))
            continue
        samples.append((at, float(fact['value']), {**fact, 'decision_at': at, 'availability_basis': 'PUBLISHED_NEWS_FACTOR'}))
        found = True
    if not found:
        raise ValueError('FACTOR_HISTORY_UNAVAILABLE:' + rule.name)
    return FactorSeries(samples)


def _factor_provenance(name, period, series, definition):
    return {'name': name, 'period': period, 'observations': series.provenance,
            'definition_hash': definition.get('definition_hash') or digest(definition),
            'snapshot_ids': list(dict.fromkeys(proof['snapshot_id'] for proof in series.provenance
                                               if proof.get('snapshot_id') is not None))}


def _funding(connection, request):
    bindings = connection.execute(text('''
        SELECT DISTINCT exchange FROM exchange_account_bindings
        WHERE account_id=:account AND status='ACTIVE' AND environment='mainnet'
    '''), {'account': request.account_id}).scalars().all()
    if request.execution_exchange and bindings and request.execution_exchange not in bindings:
        raise ValueError('RESEARCH_EXECUTION_EXCHANGE_MISMATCH')
    exchange = request.execution_exchange or (bindings[0] if len(bindings) == 1 else None)
    if not exchange and request.funding_rate is None:
        return {}, 'EXECUTION_EXCHANGE_NOT_BOUND'
    rows = connection.execute(text('''
        SELECT settlement_time, rate FROM adaptive_funding_settlements
        WHERE exchange = :exchange AND symbol = :symbol AND settlement_time >= :start AND settlement_time < :end
        ORDER BY settlement_time
    '''), {'exchange': exchange, 'symbol': request.symbol, 'start': request.start, 'end': request.end}).all()
    if request.funding_rate is None:
        proof = {'exchange': exchange,'market_source': request.market_source,'symbol': request.symbol,
                 'start': request.start,'end_exclusive': request.end,'source': 'OFFICIAL_SETTLEMENT_HISTORY'}
        raw = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                                 {'key': 'research.funding.coverage.' + digest(proof)}).scalar_one_or_none()
        if not raw:
            return {}, 'OFFICIAL_SETTLEMENT_COVERAGE_UNAVAILABLE'
        saved = json.loads(raw)
        official = [(at, float(rate)) for at, rate in rows]
        if (not all(math.isfinite(rate) for _, rate in official)
                or saved.get('status') != 'OFFICIAL_RANGE_FETCH_COMPLETE'
                or saved.get('count') != len(official) or saved.get('settlement_hash') != digest(official)):
            return {}, 'SETTLEMENT_GAP_OR_CHANGED'
        return dict(official), 'OFFICIAL_SETTLEMENT_HISTORY'
    interval = 8 * 3600
    timestamps = [at for at, _ in rows] or range((request.start + interval - 1) // interval * interval, request.end, interval)
    return {at: request.funding_rate for at in timestamps}, 'CONFIGURED_RATE_APPLIED'


def equity_backtest(connection, instrument, strategy, features, *, start, end, as_of, initial,
                    fee_rate, slippage, risk_policy, trade_cooldown_minutes=0, prepared=None, expected_baseline=None,
                    size_at_fill=True, point_in_time_signals=True):
    from services.policy_replay import replay as policy_replay
    from services.research_dataset import prepare_equity_replay
    from services.trading_plans.simulation_costs import EquityReplayCosts, EquitySpreadUnavailable

    instrument_id = instrument['instrument_id']
    scope = {'market_type': 'US_EQUITY', 'instrument_id': instrument_id,
             'out_of_sample': False, 'validation_independence': {'independent': False}}

    def unavailable(reason):
        return {**scope, 'state': 'UNAVAILABLE', 'reason': reason}

    if strategy.get('market_type') != 'US_EQUITY' or strategy.get('instrument_id') != instrument_id:
        raise ValueError('STRATEGY_MARKET_MISMATCH')
    if digest(strategy['definition']) != strategy['definition_hash']:
        raise ValueError('IMMUTABLE_STRATEGY_HASH_MISMATCH')
    definition = strategy['definition']
    if (definition.get('market_type') != 'US_EQUITY' or definition.get('instrument_id') != instrument_id
            or definition['symbols'] != [instrument['venue_symbol']]
            or definition['market_sources'] != [instrument['venue']]):
        raise ValueError('STRATEGY_MARKET_MISMATCH')
    token = registered_names.set(frozenset(name for name, _ in features))
    try:
        dsl = StrategyDSL.model_validate(definition)
    finally:
        registered_names.reset(token)
    product = instrument['instrument_type']
    if product == 'TOKENIZED_EQUITY' and (dsl.direction == 'short' or dsl.holding_policy.leverage_cap > 1):
        return unavailable('TOKENIZED_EQUITY_LONG_ONLY_UNLEVERAGED')
    multiplier = 1 if product == 'TOKENIZED_EQUITY' else instrument['contract_multiplier']
    currency = instrument['quote_currency']
    if not multiplier or not currency:
        return unavailable('INSTRUMENT_COST_SPECIFICATION_UNAVAILABLE')
    if fee_rate is None or slippage is None:
        return unavailable('CONFIGURED_FEE_AND_SLIPPAGE_REQUIRED')
    if not (math.isfinite(fee_rate) and 0 <= fee_rate <= .01 and math.isfinite(slippage) and 0 <= slippage <= .01):
        raise ValueError('REPLAY_COSTS_INVALID')

    known_features = {}
    provenance = []
    for rule in dsl.factor_requirements:
        key = (rule.name, rule.period)
        samples = features.get(key, FactorSeries([]))
        records = []
        for (available_at, value), proof in zip(samples, samples.provenance, strict=True):
            if proof.get('instrument_id') != instrument_id:
                raise ValueError('EQUITY_FACTOR_INSTRUMENT_MISMATCH')
            observed_bar = proof.get('timestamp')
            if (type(observed_bar) is not int or observed_bar + TIMEFRAMES[rule.period] > available_at
                    or proof.get('available_at') != available_at):
                raise ValueError('EQUITY_FACTOR_AVAILABILITY_INVALID')
            if available_at <= end and value is not None and math.isfinite(value):
                records.append((available_at, value, proof))
        if rule.required and not records:
            return unavailable('REQUIRED_FACTOR_EVIDENCE_UNAVAILABLE')
        series = FactorSeries(sorted(records, key=lambda item: item[0]))
        known_features[key] = series
        provenance.append({'name': rule.name, 'period': rule.period, 'samples': len(series),
                           'snapshot_hash': digest(series.provenance)})
    if prepared is None:
        evidence = prepare_equity_replay(connection, instrument, start, end, as_of=as_of,
                                         expected_baseline=expected_baseline)
    else:
        expected = {'market_type': 'US_EQUITY', 'instrument_id': instrument_id,
                    'start': start, 'end': end, 'as_of': as_of}
        if expected_baseline is not None:
            expected['baseline'] = expected_baseline
        if any(prepared.get(key) != value for key, value in expected.items()):
            raise ValueError('EQUITY_REPLAY_DATASET_SCOPE_MISMATCH')
        evidence = prepared
    if evidence['status'] != 'available':
        return {**unavailable(evidence['reason']), **{key: evidence[key]
                for key in ('corporate_action_evidence', 'funding_coverage', 'timestamp') if key in evidence}}
    bars = evidence['bars']
    settlements = evidence['settlements']
    funding_coverage = evidence['funding_coverage']
    funding_status = funding_coverage['status']
    equity_costs = EquityReplayCosts(instrument_id, currency, float(multiplier), evidence['half_spreads'],
                                    settlements, funding_status)
    try:
        segment = policy_replay(dsl, bars, known_features, fee_rate=fee_rate, slippage=slippage,
                                initial=initial, start=start, end=end, funding=None, risk_policy=risk_policy,
                                trade_cooldown_minutes=trade_cooldown_minutes, equity_costs=equity_costs,
                                size_at_fill=size_at_fill, point_in_time_signals=point_in_time_signals)
    except EquitySpreadUnavailable as error:
        return {**unavailable('OBSERVED_SPREAD_UNAVAILABLE_AT_FILL'), 'timestamp': error.args[0]}
    cost_evidence = {**equity_costs.evidence(), 'funding_coverage': funding_coverage}
    if funding_status == 'OBSERVED_RATES_COVERAGE_UNVERIFIED':
        cost_evidence['funding_valuation'] = 'OBSERVED_MARK_OR_MINUTE_OPEN_PROXY_TIMES_SIGNED_BASE_EXPOSURE'
        segment['funding_valuation'] = cost_evidence['funding_valuation']
    segment['capital_ledger']['currency'] = currency
    quote_conversion = evidence.get('quote_conversion')
    dataset = {'instrument_id': instrument_id, 'baseline': evidence['baseline'],
               'as_of': as_of, 'bars': bars, 'factors': provenance,
               'sessions': evidence['session_evidence_hash'],
               'corporate_actions': evidence['corporate_action_evidence']}
    report_conversion = {}
    if quote_conversion is not None:
        dataset.update(baseline_bars=evidence['baseline_bars'], quote_conversion=quote_conversion)
        observations = quote_conversion['observations']
        report_conversion = {'quote_conversion': {
            'baseline_currency': quote_conversion['baseline_currency'], 'execution_currency': currency,
            'method': quote_conversion['method'], 'observation_count': len(observations),
            'observation_hash': digest(observations),
        }}
    evaluator_version = 'equity_session_replay_v3' if quote_conversion is not None else 'equity_session_replay_v2'
    if size_at_fill:
        evaluator_version = 'equity_session_replay_v4'
    if point_in_time_signals:
        evaluator_version = 'equity_session_replay_v5'
    dataset_hash = digest(dataset)
    cost_model_hash = digest({'fee_rate': fee_rate, 'slippage': slippage, 'model': cost_evidence,
                              'spread_observations': evidence['spread_observations'], 'settlements': settlements})
    return {**scope, 'state': 'REPLAYED', 'evidence_kind': 'CONFIGURED_WINDOW_ROLLING_REPLAY',
            'dataset_hash': dataset_hash, 'strategy_hash': strategy['definition_hash'],
            'cost_model_hash': cost_model_hash, 'evaluator_version': evaluator_version,
            'baseline': evidence['baseline'], **report_conversion,
            'factor_provenance': provenance, 'cost_evidence': cost_evidence,
            'session_evidence_hash': evidence['session_evidence_hash'],
            'funding_coverage_verified': funding_status == 'OFFICIAL_SETTLEMENT_HISTORY' if product == 'PERPETUAL' else None,
            'spread_missing_boundaries': evidence['spread_missing_boundaries'],
            'windows': {'rolling_replay': [start, end]}, 'segments': {'rolling_replay': segment},
            'corporate_action_evidence': evidence['corporate_action_evidence'], 'orders_submitted': 0}


def _equity_holdout_causal_coverage(definition, bars, features):
    signal_width = TIMEFRAMES[definition['signal_timeframe']]
    openings = {int(row['timestamp']) for row in bars}
    decisions = {opened + 60 for opened in openings if (opened + 60) % signal_width == 0
                 and opened + 60 in openings}
    late_closes = sum(1 for row in bars if row['timestamp'] + 60 in decisions
                      and max(row['observed_at_ms'], row['received_at_ms']) > (row['timestamp'] + 60) * 1000)
    missing = []
    for rule in definition['factor_requirements']:
        if not rule.get('required', True):
            continue
        period = rule['period']
        width = TIMEFRAMES[period]
        series = features.get((rule['name'], period), FactorSeries([]))
        coverage = set()
        for (available_at, value), proof in zip(series, series.provenance, strict=True):
            opened = proof.get('timestamp')
            if type(opened) is not int or opened % width or value is None or not math.isfinite(value):
                continue
            closed_at = opened + width
            if available_at >= closed_at:
                coverage.update(at for at in range(
                    (available_at + signal_width - 1) // signal_width * signal_width,
                    closed_at + width, signal_width) if at in decisions)
        missing.append({'name': rule['name'], 'period': period, 'missing_decisions': len(decisions - coverage)})
    return {'decision_count': len(decisions), 'late_closes': late_closes, 'required_factors': missing}


def replay_equity_holdout(connection, instrument, strategy, features, *, reservation, start, end, as_of,
                          initial, fee_rate, slippage, risk_policy, requires_issuer_actions=False,
                          expected_baseline=None):
    from services.research_dataset import prepare_equity_replay

    frozen = {'market_type': 'US_EQUITY', 'instrument_id': instrument['instrument_id'],
              'account_id': strategy['definition']['account_id'], 'definition_hash': strategy['definition_hash'],
              'start': start, 'end': end, 'initial_equity': initial, 'fee_rate': fee_rate, 'slippage': slippage,
              'risk_policy_hash': digest(risk_policy)}
    if any(reservation.get(name) != value for name, value in frozen.items()):
        raise ValueError('EQUITY_HOLDOUT_RESERVATION_MISMATCH')
    if not 0 < reservation['training_cutoff'] <= reservation['reserved_at'] < start < end:
        raise ValueError('EQUITY_HOLDOUT_WINDOW_NOT_INDEPENDENT')
    proof = {'holdout_id': reservation['holdout_id'], 'reserved_at': reservation['reserved_at'],
             'training_cutoff': reservation['training_cutoff'], 'training_dataset_hash': reservation['training_dataset_hash'],
             'validation_plan_hash': reservation['validation_plan_hash']}
    scope = {'market_type': 'US_EQUITY', 'instrument_id': instrument['instrument_id'],
             'evidence_kind': 'FUTURE_HOLDOUT_REPLAY', 'out_of_sample': False, 'independent': False,
             'qualified': False, 'holdout': proof}
    if as_of < end:
        return {**scope, 'state': 'UNAVAILABLE', 'reason': 'EQUITY_HOLDOUT_WINDOW_PENDING'}

    prepared = prepare_equity_replay(connection, instrument, start, end, as_of=as_of,
                                     expected_baseline=expected_baseline)
    if prepared['status'] != 'available':
        return {**scope, 'state': 'UNAVAILABLE', 'reason': prepared['reason'],
                **{key: prepared[key] for key in ('corporate_action_evidence', 'funding_coverage', 'timestamp') if key in prepared}}
    evaluator = reservation['evaluator_version']
    report = equity_backtest(connection, instrument, strategy, features, start=start, end=end, as_of=as_of,
                             initial=initial, fee_rate=fee_rate, slippage=slippage, risk_policy=risk_policy,
                             prepared=prepared, size_at_fill=evaluator in ('equity_session_replay_v4', 'equity_session_replay_v5'),
                             point_in_time_signals=evaluator == 'equity_session_replay_v5')
    if report['state'] != 'REPLAYED':
        return {**report, **scope}
    if report['evaluator_version'] != reservation['evaluator_version']:
        raise ValueError('EQUITY_HOLDOUT_EVALUATOR_CHANGED')
    coverage = _equity_holdout_causal_coverage(strategy['definition'], prepared['bars'], features)
    blockers = []
    if coverage['decision_count'] == 0 or coverage['late_closes'] or any(
        factor['missing_decisions'] for factor in coverage['required_factors']
    ):
        blockers.append('EQUITY_HOLDOUT_CAUSAL_COVERAGE_INCOMPLETE')
    if prepared['spread_missing_boundaries']:
        blockers.append('EQUITY_HOLDOUT_SPREAD_COVERAGE_INCOMPLETE')
    segment = report['segments']['rolling_replay']
    if segment.get('signal_diagnostics', {}).get('risk_atr_unavailable', 0):
        blockers.append('EQUITY_HOLDOUT_RISK_INPUT_COVERAGE_INCOMPLETE')
    actions = report['corporate_action_evidence']
    perpetual = instrument['instrument_type'] == 'PERPETUAL'
    issuer_coverage_required = requires_issuer_actions or not perpetual
    if issuer_coverage_required and actions['status'] != 'VERIFIED':
        blockers.append(actions['reason'])
    if perpetual and report['funding_coverage_verified'] is not True:
        blockers.append('OFFICIAL_SETTLEMENT_COVERAGE_UNAVAILABLE')
    return {**report, **scope, 'out_of_sample': True, 'independent': True, 'qualified': not blockers,
            'qualification_blockers': blockers, 'causal_coverage': coverage,
             'issuer_action_coverage_required': issuer_coverage_required,
            'validation_independence': {'independent': True, 'selection_consumed': False, **proof},
            'windows': {'oos': [start, end]}, 'segments': {'oos': segment}}


def backtest(connection, request, snapshot, version, *, owner_id):
    definitions = snapshot['factor_definitions']
    token = registered_names.set(frozenset(definitions))
    try:
        strategy = StrategyDSL.model_validate(version['definition'])
    finally:
        registered_names.reset(token)
    if digest(version['definition']) != version['definition_hash']:
        raise ValueError('IMMUTABLE_STRATEGY_HASH_MISMATCH')
    if request.symbol not in strategy.symbols or request.market_source not in strategy.market_sources:
        raise ValueError('STRATEGY_MARKET_MISMATCH')
    repository = MarketDataRepository(source=request.market_source)
    warmup = 15 * TIMEFRAMES[strategy.execution_timeframe]
    earliest = max(0, request.start - warmup)
    bars = repository.read_1m(request.symbol, earliest, request.end)
    bars = [bar for bar in bars if earliest <= int(bar['timestamp']) and int(bar['timestamp']) + 60 <= request.end]
    verify_minutes(bars)
    if int(bars[0]['timestamp']) > request.start or int(bars[-1]['timestamp']) + 60 != request.end:
        raise ValueError('INCOMPLETE_MINUTE_HISTORY')
    features = {}
    signal_width = TIMEFRAMES[strategy.signal_timeframe or strategy.execution_timeframe]
    decisions = range((request.start // signal_width + 1) * signal_width, request.end + 1, signal_width)
    for rule in strategy.factor_requirements:
        check_budget()
        if rule.name not in definitions:
            raise ValueError('FACTOR_NOT_REGISTERED:' + rule.name)
        definition = definitions[rule.name]
        if definition['compute_type'] == 'news_snapshot':
            samples = _news_samples(connection, owner_id, rule, definition, decisions)
        else:
            samples = _available_samples(connection, request, rule, definition, int(bars[0]['timestamp']))
        features[rule.name, rule.period] = samples
    funding, funding_status = _funding(connection, request)
    budget = SimpleNamespace(**snapshot['effective_budget'])
    risk = snapshot['trader_risk_constraints']
    result = replay(strategy, bars, features, fee_rate=request.fee_rate, slippage=request.slippage,
                    initial=request.initial_equity, start=request.start, end=request.end, funding=funding,
                    risk_policy=risk, trade_cooldown_minutes=budget.trade_cooldown_minutes)
    gate = preview(strategy, bars, features, request, budget, funding, report=result, risk_policy=risk)
    evidence = [_factor_provenance(name, period, series, definitions[name])
                for (name, period), series in features.items()]
    return {'schema_version': 'adaptive_evaluation_v2', 'evaluator_version': EVALUATOR_VERSION,
            'evidence_kind': 'CONFIGURED_WINDOW_ROLLING_REPLAY', 'cost_basis': 'POSITION_MARGIN',
            'out_of_sample': False, 'strategy_hash': version['definition_hash'], 'dataset_hash': digest(bars),
            'validation_independence': {'independent': False, 'selection_consumed': True},
            'factor_provenance': evidence, 'factor_provenance_hash': digest(evidence), 'replay_hash': digest(result),
            'holding_policy': evaluated_policy(strategy.model_dump(), risk), 'risk_policy': risk,
            'risk_policy_version': digest(risk), 'train_gate': gate,
            'validation_cost_policy': VALIDATION_COST_POLICY, 'cost_model_hash': digest(VALIDATION_COST_POLICY),
            'funding_status': funding_status, 'market_source': request.market_source, 'symbol': request.symbol,
            'state': 'SUPPORTED' if gate['state'] == 'PASSED' else 'REJECTED',
            'segments': {'rolling_replay': result}, 'windows': {'rolling_replay': [request.start, request.end]},
            'orders_submitted': 0}
