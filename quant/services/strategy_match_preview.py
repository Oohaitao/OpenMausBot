"""Use the OpenMausBot Quant deterministic matcher with an account's formal seats."""
import os
import time
from contextlib import nullcontext
from datetime import datetime
from uuid import uuid4

from redis.exceptions import RedisError
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.canonical_market.realtime_cache import market_redis
from services.evidence_hash import canonical_json, digest
from services.factor_reads import factor_catalog, lock_factor_catalog
from services.factor_snapshot import collect_evidence
from services.quant_memory import independent_research_report
from services.research_regime import classify_regime
from services.strategy_schema import MatchSettings, StrategyDSL, TIMEFRAMES, registered_names, satisfied


MATCH_POLICY = 'deterministic_v2'


def evaluation_sample(report):
    """Keep only the already published out-of-sample evidence with the candidate."""
    proof = report.get('validation_independence') or {}
    segment = (report.get('segments') or {}).get('oos') or {}
    metrics = segment.get('metrics') or {}
    costs = (segment.get('capital_ledger') or {}).get('cost_availability') or {}
    return {'independent': independent_research_report(report), 'window': (report.get('windows') or {}).get('oos'),
            'evidence_kind': report.get('evidence_kind'), 'cost_basis': report.get('cost_basis'),
            'dataset_hash': report.get('dataset_hash'), 'cost_model_hash': report.get('cost_model_hash'),
            'cost_parameters_hash': proof.get('cost_parameters_hash'), 'funding': report.get('funding_status'),
            'costs_available': all(costs.get(k) is True for k in ('fee_available','slippage_available','funding_available')),
            'trade_count': metrics.get('trade_count'), 'net_return': metrics.get('net_return')}


def score_strategy(version, strategy, snapshot, minimum, *, source, symbol, as_of, sample=None):
    reasons = []
    if digest(version['definition']) != version['definition_hash']:
        reasons.append('IMMUTABLE_STRATEGY_HASH_MISMATCH')
    if version['state'] != 'APPROVED' or not version['approved_at']:
        reasons.append('STRATEGY_NOT_APPROVED')
    supported = version['evaluation_state'] == 'SUPPORTED' and version['strategy_hash'] == version['definition_hash']
    if not supported:
        reasons.append('NO_VALID_STRATEGY_EVALUATION')
    # 同窗研究可以进入观察，但不能获得独立样本外验证的加分。
    report = version.get('report') or {}
    sample = sample or evaluation_sample(report)
    window = sample['window'] or []
    oos = (supported and sample['independent'] and report.get('symbol') == symbol
           and report.get('market_source') == source and len(window) == 2
           and all(type(t) is int for t in window) and 0 < window[0] < window[1] <= as_of
           and sample['costs_available'] and (sample['trade_count'] or 0) > 0
           and (sample['net_return'] or 0) > 0)
    factors = {(row['name'], row['period']): row for row in snapshot['factors']}
    groups = {}
    for rule in strategy.factor_requirements:
        fact = factors.get((rule.name, rule.period))
        hit = bool(fact and satisfied(rule, fact['value']))
        if not hit and rule.required:
            reasons.append('MISSING_REQUIRED_FACTOR' if fact is None else 'FACTOR_CONDITION_FAILED')
        groups.setdefault(rule.group, []).append(int(hit))
    regime = classify_regime(snapshot['factors'])
    if regime not in strategy.regime_allow:
        reasons.append('REGIME_NOT_ALLOWED')
    confirmation = sum(sum(hits) / len(hits) for hits in groups.values()) / max(1, len(groups))
    components = {'regime_fit': float(regime in strategy.regime_allow), 'factor_confirmation': confirmation,
                  'strategy_oos_support': float(oos)}
    points = {'regime': .4 * components['regime_fit'], 'factors': .4 * confirmation,
              'oos': .2 * components['strategy_oos_support']}
    score = sum(points.values())
    if score < minimum and not reasons:
        reasons.append('BELOW_MATCH_THRESHOLD')
    return {'strategy_version_id': version['id'], 'name': strategy.name, 'family': strategy.family,
            'eligible': not reasons, 'score': round(score, 4), 'score_components': components, 'points': points,
            'reject_reasons': sorted(set(reasons)), 'regime': regime,
            'evaluation_ref': version['evaluation_id'], 'oos_ref': version['evaluation_id'] if oos else None}


def match_preview(owner, account, source, symbol):
    return _match(owner, account, source, symbol)


def publish_match(owner, account, source, symbol, *, skip_busy=False):
    if os.getenv('QUANT_MATCHING_DISPATCH_OWNER') != 'openmausbot':
        raise ValueError('NATIVE_MATCHING_DISPATCH_DISABLED')
    redis = market_redis()
    if redis is None:
        raise ValueError('ADAPTIVE_LEASE_UNAVAILABLE')
    namespace = os.getenv('ADAPTIVE_NAMESPACE', 'alpha:adaptive')
    try:
        lease = redis.lock(f'{namespace}:cycle:{account}', timeout=240, blocking_timeout=0)
        if not lease.acquire(blocking=False):
            if skip_busy:
                return None
            raise ValueError('ADAPTIVE_LEASE_UNAVAILABLE')
        try:
            return _match(owner, account, source, symbol, lease=lease)
        finally:
            if lease.owned():
                lease.release()
    except RedisError:
        raise ValueError('ADAPTIVE_LEASE_UNAVAILABLE') from None


def current_match(connection, account, source, symbol, settings, revision, at):
    timeframe = settings.symbol_overrides.get(symbol, settings.default_timeframe)
    width = TIMEFRAMES[timeframe]
    row = connection.execute(text("""
        SELECT id, state, policy_version, matching_timeframe, bar_closed_at, available_at, selected_version_id, factor_snapshot_id
        FROM adaptive_strategy_match_runs WHERE account_id=:account AND market_source=:source AND symbol=:symbol
          AND matching_timeframe=:timeframe AND bar_closed_at=:end AND settings_revision=:revision
          AND available_at<=:at
    """), dict(account=account, source=source, symbol=symbol, timeframe=timeframe,
                end=at//width*width, revision=revision, at=at)).mappings().one_or_none()
    return dict(row) if row else None


def _match(owner, account, source, symbol, *, lease=None):
    now = int(time.time())
    args = {'owner': owner, 'account': account, 'source': source, 'symbol': symbol}
    engine = strategy_write_engine() if lease else read_engine()
    with engine.connect().execution_options(isolation_level='REPEATABLE READ') as connection, (
        connection.begin() if lease else nullcontext()
    ):
        require_owned_account(account, owner, connection=connection)
        settings = connection.execute(text('''
            SELECT config.revision,config.values,config.effective_at FROM adaptive_account_settings AS config
            JOIN accounts AS account ON account.id=config.account_id AND account.engine_type='FACTOR_DRIVEN'
            WHERE config.account_id=:account AND account.is_deleted IS FALSE
        ''' + (' FOR SHARE OF config,account' if lease else '')), args).mappings().one_or_none()
        if not settings:
            raise ValueError('ADAPTIVE_SETTINGS_REQUIRED')
        if lease and connection.execute(text('''
            SELECT account.execution_mode IS DISTINCT FROM 'SHADOW' OR account.is_active IS DISTINCT FROM 'true' OR EXISTS (
                SELECT 1 FROM adaptive_live_mandates WHERE account_id=:account AND enabled IS TRUE)
            FROM accounts AS account WHERE account.id=:account
        '''), args).scalar_one():
            raise ValueError('NATIVE_MATCHING_REQUIRES_SHADOW_ACCOUNT')
        values = MatchSettings.model_validate(settings['values'])
        if source != values.market_source or symbol not in values.symbols:
            raise ValueError('MARKET_OUTSIDE_ACCOUNT_SCOPE')
        timeframe = values.symbol_overrides.get(symbol, values.default_timeframe)
        end = now // TIMEFRAMES[timeframe] * TIMEFRAMES[timeframe]
        if end <= datetime.fromisoformat(settings['effective_at']).timestamp():
            raise ValueError('CONFIGURATION_NOT_EFFECTIVE_FOR_BUCKET')
        identity = {**args, 'timeframe': timeframe, 'end': end, 'revision': settings['revision'], 'now': now}
        old = connection.execute(text('''
            SELECT id,state,policy_version,selected_version_id,factor_snapshot_id,available_at,candidates
            FROM adaptive_strategy_match_runs WHERE account_id=:account AND symbol=:symbol AND market_source=:source
              AND matching_timeframe=:timeframe AND bar_closed_at=:end AND settings_revision=:revision
            FOR UPDATE
        '''), identity).mappings().one_or_none() if lease else None
        if old and old['state'] != 'PENDING':
            return {**dict(old), 'matching_timeframe': timeframe, 'bar_closed_at': end,
                    'account_id': account, 'symbol': symbol, 'market_source': source, 'min_score': values.min_score,
                    'preview': False, 'orders_submitted': 0, 'reused': True}
        lock_factor_catalog(connection)
        versions = connection.execute(text('''
            SELECT version.id,version.definition,version.definition_hash,version.state,version.approved_at,version.version,
                version.evaluation_id,evaluation.state AS evaluation_state,evaluation.strategy_hash,
                CASE WHEN evaluation.report->>'out_of_sample'='true' THEN evaluation.report END AS report
            FROM adaptive_strategy_pool_seats AS seat
            JOIN adaptive_strategy_versions AS version ON version.id=seat.strategy_version_id AND version.owner_id=seat.owner_id
            LEFT JOIN adaptive_strategy_validation_runs AS evaluation ON evaluation.id=version.evaluation_id
              AND evaluation.strategy_version_id=version.id AND evaluation.owner_id=version.owner_id
            WHERE seat.account_id=:account AND seat.owner_id=:owner AND version.deleted_at IS NULL AND version.state='APPROVED'
        ''' + (' FOR SHARE OF seat,version' if lease else '')), args).mappings().all()
        names = {row['name'] for row in factor_catalog(owner, connection=connection)['factors']}
        token = registered_names.set(frozenset(names))
        candidates, rejected = [], []
        try:
            for version in versions:
                definition = version['definition']
                if (version['approved_at'] and datetime.fromisoformat(version['approved_at']).timestamp() <= end
                        and symbol in definition['symbols'] and source in definition['market_sources']
                        and timeframe in definition['compatible_matching_timeframes']):
                    try:
                        candidates.append((version, StrategyDSL.model_validate(definition)))
                    except ValueError:
                        rejected.append({'strategy_version_id': version['id'], 'eligible': False,
                                         'reject_reasons': ['CURRENT_STRATEGY_DEFINITION_INVALID']})
        finally:
            registered_names.reset(token)
        requirements = sorted({(rule.name, rule.period) for _, strategy in candidates for rule in strategy.factor_requirements})
        snapshot = collect_evidence(connection, {'owner_id': owner, 'source': source, 'symbol': symbol,
            'bar_end': end, 'observed_at': now}, requirements)
        scores = [score_strategy(version, strategy, snapshot, values.min_score, source=source, symbol=symbol, as_of=now)
                  for version, strategy in candidates]
        scores.sort(key=lambda row: (-row['score'], row['strategy_version_id']))
        best = next((row for row in scores if row['eligible']), None)
        # The matching tick can precede the first factor publication after an hourly close.
        if lease and best and now - end < min(30, values.max_wait_seconds) and any(
                item['reason'] in ('MISSING_REQUIRED_FACTOR', 'FACTOR_NOT_AVAILABLE')
                and end % TIMEFRAMES[item['period']] == 0 for item in snapshot['missing']):
            best = None
        pending = bool(not best and candidates and snapshot['missing'] and now - end < values.max_wait_seconds)
        state = 'PENDING' if pending else 'MATCHED' if best else 'NO_ELIGIBLE_STRATEGY'
        current = connection.execute(text('''
            SELECT id,strategy_version_id,activated_at,revision FROM adaptive_account_active_strategies
            WHERE account_id=:account AND symbol=:symbol AND market_source=:source
        '''), args).mappings().one_or_none()
        if best and current and current['strategy_version_id'] != best['strategy_version_id']:
            incumbent = next((row for row in scores if row['strategy_version_id'] == current['strategy_version_id']), None)
            if incumbent and incumbent['eligible'] and (now - current['activated_at'] < values.cooldown_seconds
                    or best['score'] - incumbent['score'] < values.min_improvement):
                best, state = incumbent, 'KEPT'
        result = {'state': state, 'account_id': account, 'symbol': symbol, 'market_source': source,
                'settings_revision': settings['revision'], 'matching_timeframe': timeframe, 'bar_closed_at': end,
                'available_at': now, 'selected_version_id': best['strategy_version_id'] if best else None,
                'policy_version': MATCH_POLICY, 'min_score': values.min_score,
                'candidates': scores + rejected, 'factor_evidence': snapshot, 'preview': lease is None, 'orders_submitted': 0}
        if lease:
            result.update(_persist(connection, identity, result, candidates, old, current))
            if not lease.owned():
                raise ValueError('ADAPTIVE_LEASE_LOST')
        return result


def _persist(connection, identity, result, candidates, old, current):
    match_id = old['id'] if old else str(uuid4())
    snapshot = str(uuid4())
    selected = result['selected_version_id']
    state = result['state']
    evidence = result['factor_evidence']
    proof = {'selected_version_id': selected, 'factor_snapshot_id': snapshot, 'candidates': result['candidates'],
             'state': state, 'market_source': identity['source'], 'bar_closed_at': identity['end'], 'orders_submitted': 0}
    if os.getenv('QUANT_SHADOW_DISPATCH_OWNER') == 'openmausbot':
        proof['review_scope'] = 'CYCLE_INPUT'
    data = {**identity, 'policy': MATCH_POLICY, 'id': match_id, 'snapshot': snapshot, 'selected': selected, 'state': state,
            'hash': digest(evidence), 'evidence': canonical_json(evidence),
            'pool': digest(sorted((row['id'], row['definition_hash']) for row, _ in candidates)),
            'candidates': canonical_json(result['candidates']), 'event': 'STRATEGY_MATCH_' + state,
            'event_id': str(uuid4()), 'event_key': f'match:{match_id}:{state}', 'proof': canonical_json(proof)}
    connection.execute(text('''
        INSERT INTO adaptive_factor_snapshots (id,account_id,symbol,market_source,matching_timeframe,bar_closed_at,
             asof_at,available_at,evidence,value_hash)
        VALUES (:snapshot,:account,:symbol,:source,:timeframe,:end,:end,:now,CAST(:evidence AS json),:hash)
    '''), data)
    if old:
        connection.execute(text('''
            UPDATE adaptive_strategy_match_runs SET state=:state,selected_version_id=:selected,
              factor_snapshot_id=:snapshot,candidates=CAST(:candidates AS json),available_at=:now WHERE id=:id
        '''), data)
    else:
        connection.execute(text('''
            INSERT INTO adaptive_strategy_match_runs (id,account_id,symbol,market_source,matching_timeframe,
               bar_closed_at,settings_revision,policy_version,pool_digest,factor_snapshot_id,
               selected_version_id,state,candidates,available_at)
            VALUES (:id,:account,:symbol,:source,:timeframe,:end,:revision,:policy,:pool,
               :snapshot,:selected,:state,CAST(:candidates AS json),:now)
        '''), data)
    connection.execute(text('''
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
             event_key,occurred_at,available_at,payload)
        VALUES (:event_id,:owner,:account,:symbol,:event,'match',:id,:event_key,:now,:now,CAST(:proof AS json))
        ON CONFLICT (event_key) DO NOTHING
    '''), data)
    if state != 'PENDING':
        version = next((row for row, _ in candidates if row['id'] == selected), None)
        revision = current['revision'] + 1 if current else 1
        payload = {'state': state, 'strategy': {key: version[key] for key in
            ('id', 'definition', 'definition_hash', 'version', 'state')} if version else None,
            'candidates': result['candidates'], 'factor_snapshot_id': snapshot, 'settings_revision': identity['revision']}
        data.update(active_id=current['id'] if current else str(uuid4()), next_revision=revision,
                    revision_id=str(uuid4()), revision_payload=canonical_json(payload))
        connection.execute(text('''
            INSERT INTO adaptive_active_strategy_revisions (id,account_id,symbol,market_source,strategy_version_id,
              match_run_id,revision,effective_at,payload)
            VALUES (:revision_id,:account,:symbol,:source,:selected,:id,:next_revision,:now,CAST(:revision_payload AS json))
        '''), data)
        if current:
            data.update(prior=current['revision'], activated=current['activated_at'] if current['strategy_version_id'] == selected else identity['now'])
            changed = connection.execute(text('''
                UPDATE adaptive_account_active_strategies SET strategy_version_id=:selected,match_run_id=:id,
                  revision=:next_revision,activated_at=:activated WHERE id=:active_id AND revision=:prior
            '''), data).rowcount
            if changed != 1:
                raise ValueError('ACTIVE_STRATEGY_REVISION_CONFLICT')
        else:
            connection.execute(text('''
                INSERT INTO adaptive_account_active_strategies (id,account_id,symbol,market_source,strategy_version_id,
                  match_run_id,revision,activated_at)
                VALUES (:active_id,:account,:symbol,:source,:selected,:id,:next_revision,:now)
            '''), data)
    return {'id': match_id, 'factor_snapshot_id': snapshot}
