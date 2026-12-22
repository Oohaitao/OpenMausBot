"""Persist edge-trigger state and evidence for the native market signal worker."""
import json
import logging
import time
from datetime import datetime, timezone

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.market_regime import market_regime
from services.signal_rules import advance_pool, combine, evidence
from services.signal_workbench import _condition, _lock_catalog, _met, equity_signal_baselines, freeze_pool, metric_series, signal_exchange, write_engine


logger = logging.getLogger(__name__)
VENUES = ('binance', 'hyperliquid')


def _key(venue):
    return 'openmausbot.market_signal_states.' + venue


def _snapshot(venue, market_type='CRYPTO'):
    with read_engine().connect() as connection:
        value = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                                   {'key': _key(signal_exchange(venue, market_type))}).scalar_one_or_none()
    return json.loads(value) if value else {'states': {}, 'observed_at': None}


def read_states(venue, market_type='CRYPTO'):
    snapshot = _snapshot(venue, market_type)
    now = int(time.time())
    # Match the signal worker heartbeat lifetime, including when the worker stops entirely.
    offline = now - (snapshot['observed_at'] or 0) >= 120
    for item in snapshot['states'].values():
        if item.get('observed_at') is None:
            item['status'] = 'UNKNOWN'
        elif offline or now >= item.get('valid_until', 0):
            item['status'] = 'STALE'
        else:
            item['status'] = 'ACTIVE' if item['is_active'] else 'INACTIVE'
        item['is_active'] = item['status'] == 'ACTIVE'
    return snapshot


UNIVERSE_KEY = "openmausbot.crypto_signal_trade_list"


def sync_trade_list(symbols, revision):
    """Mirror the owner's plain asset codes only, with the same list revision as the host."""
    data = json.dumps(dict(revision=revision, symbols=sorted(set(symbols))))
    with write_engine().begin() as connection:
        connection.execute(text("""
            INSERT INTO system_configs(key,value,description)
            VALUES (:key,:data,'OpenMausBot signal watchlist')
            ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()
            WHERE system_configs.value <> EXCLUDED.value
              AND (system_configs.value::jsonb->>'revision')::bigint <= :revision
        """), dict(key=UNIVERSE_KEY, data=data, revision=revision))
    return {"revision": revision}


def _configured_symbols(connection, venue):
    raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                             {'key': venue + '_selected_symbols'}).scalar_one_or_none()
    listed = connection.execute(text("SELECT value FROM system_configs WHERE key=:key"),
                                {"key": UNIVERSE_KEY}).scalar_one_or_none()
    rows = _catalog_json(raw, list, []) + _catalog_json(listed, dict, {}).get("symbols", [])
    return [symbol.upper() for item in rows
            if isinstance(symbol := item.get('symbol') if isinstance(item, dict) else item, str) and symbol]


def _catalog_json(raw, expected, default):
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except json.JSONDecodeError:
        return default
    return value if isinstance(value, expected) else default


def _event(connection, record, observed, regime):
    evidence = json.dumps(record['evidence'], allow_nan=False, ensure_ascii=False)
    when = datetime.fromtimestamp(observed, timezone.utc).replace(tzinfo=None)
    connection.execute(text('''
        INSERT INTO signal_trigger_logs (signal_id, pool_id, symbol, trigger_value, triggered_at, market_regime)
        VALUES (:signal_id, :pool_id, :symbol, :evidence, :when, :regime)
    '''), {'signal_id': record.get('signal_id'), 'pool_id': record.get('pool_id'),
           'symbol': record['symbol'], 'evidence': evidence, 'when': when,
           'regime': json.dumps(regime, allow_nan=False, ensure_ascii=False) if regime else None})


def _observation(series, condition, symbol, venue, now, market_type, baseline=None):
    metric, period = _condition(condition)
    width = interval_minutes(period) * 60
    end = now // width * width
    key = (symbol, metric, period)
    if key not in series:
        sources = {}
        rows = metric_series(metric, symbol, venue, period, max(1, end - width), end,
                             market_type=market_type, baseline=baseline, provenance=sources)
        series[key] = next(((value, sources.get(end, venue)) for at, value in reversed(rows) if at == end), None)
    if series[key] is None:
        return None
    value, source = series[key]
    detail = evidence(condition, metric, period, end, value, source)
    if baseline:
        detail["instrument_id"] = baseline["instrument_id"]
    return dict(observed_at=end, valid_until=end + width, is_active=_met(condition, metric, value), evidence=detail)


def _rules(connection, storage_venue):
    definitions = connection.execute(text("""
        SELECT id, signal_name, trigger_condition FROM signal_definitions
        WHERE NOT is_deleted AND COALESCE(enabled, true) AND exchange = :venue ORDER BY id
    """), {"venue": storage_venue}).all()
    pools = connection.execute(text("""
        SELECT id, pool_name, signal_ids, symbols, logic, cooldown_seconds FROM signal_pools
        WHERE NOT is_deleted AND COALESCE(enabled, true)
            AND COALESCE(source_type, 'market_signals') = 'market_signals' AND exchange = :venue
        ORDER BY id
    """), {"venue": storage_venue}).all()
    return definitions, pools


def detect_pass(venue, market_type='CRYPTO'):
    observations, current, conditions, pool_inputs = {}, {}, {}, {}
    storage_venue = signal_exchange(venue, market_type)
    previous_snapshot = _snapshot(venue, market_type)['states']
    with read_engine().connect() as connection:
        definitions, pools = _rules(connection, storage_venue)
        default_symbols = set(_configured_symbols(connection, venue)) if market_type == 'CRYPTO' else set()
    baselines = equity_signal_baselines()[venue] if market_type == 'US_EQUITY' and definitions else {}
    if market_type == 'US_EQUITY':
        default_symbols = set(baselines)
    pool_map = []
    for row in pools:
        members = {identifier for identifier in _catalog_json(row.signal_ids, list, []) if type(identifier) is int}
        symbols = {symbol.upper() for symbol in _catalog_json(row.symbols, list, []) if isinstance(symbol, str)}
        if market_type == 'US_EQUITY' and symbols:
            symbols &= default_symbols
        else:
            symbols = symbols or default_symbols
        pool_map.append((row, members, symbols))
    now = int(time.time())
    for definition in definitions:
        condition = _catalog_json(definition.trigger_condition, dict, {})
        conditions[definition.id] = condition
        symbols = default_symbols | {symbol for _, members, options in pool_map if definition.id in members for symbol in options}
        for symbol in sorted(symbols):
            key = f'signal:{definition.id}:{symbol}'
            current[key] = dict(signal_id=definition.id, symbol=symbol, signal_name=definition.signal_name)
            prior = previous_snapshot.get(key, {})
            # A complete closed window is immutable until the next close or a rule edit.
            if (prior.get("valid_until", 0) > now and prior.get("condition") == condition
                    and prior.get("signal_name") == definition.signal_name):
                current[key] = prior
                continue
            try:
                observed = _observation(observations, condition, symbol, venue, now, market_type, baselines.get(symbol))
            except ValueError as error:
                logger.warning('Signal %d skipped: %s', definition.id, error)
                continue
            if observed is not None:
                observed["evidence"].update(signal_id=definition.id, signal_name=definition.signal_name)
                current[key].update(observed, condition=condition)
    active_definitions = {item.id for item in definitions}
    for pool, members, symbols in pool_map:
        enabled_members = members & active_definitions
        for symbol in sorted(symbols):
            key = f'pool:{pool.id}:{symbol}'
            current[key] = dict(pool_id=pool.id, symbol=symbol, pool_name=pool.pool_name, cooldown_seconds=pool.cooldown_seconds)
            evaluated = [current[f'signal:{identifier}:{symbol}'] for identifier in sorted(enabled_members)]
            known = [item for item in evaluated if item.get('observed_at') and item['valid_until'] > now]
            result = combine((pool.logic or "OR").upper(), known, len(enabled_members))
            if result:
                result["evidence"].update(pool_id=pool.id, pool_name=pool.pool_name)
                pool_inputs[key] = ({str(i): conditions[i] for i in sorted(enabled_members)}, known)
                current[key].update(result)
    regimes = {}
    for state_key, record in current.items() if market_type == 'CRYPTO' else ():
        if not record.get('is_active') or previous_snapshot.get(state_key, {}).get('is_active'):
            continue
        identity = (record['symbol'], record['observed_at'])
        if identity not in regimes:
            try:
                regimes[identity] = market_regime(identity[0], venue, identity[1])
            except Exception as error:
                regimes[identity] = None
                logger.warning('Signal market regime unavailable: %s', type(error).__name__)
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        # A user may have edited or stopped a pool while its metrics were being read.
        if _rules(connection, storage_venue) != (definitions, pools):
            return
        key = _key(storage_venue)
        raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'), {'key': key}).scalar_one_or_none()
        prior = json.loads(raw or '{}').get('states', {})
        state = {}
        for state_key, value in current.items():
            previous = prior.get(state_key, {})
            if not value.get('observed_at'):
                state[state_key] = {'observed_at': None, 'is_active': False, **(previous or value), 'valid_until': 0}
                continue
            if 'pool_id' in value:
                emit = advance_pool(previous, value, value["cooldown_seconds"])
            else:
                last = previous.get('last_trigger_at', 0)
                emit = value['is_active'] and not previous.get('is_active') and value['observed_at'] > last
                value['last_trigger_at'] = value['observed_at'] if emit else last
            if emit:
                value["evidence"]["recorded_at"] = int(time.time())
                record = value
                if state_key in pool_inputs:
                    rules, known = pool_inputs[state_key]
                    record = dict(value, evidence=freeze_pool(value["evidence"], rules, known, previous))
                _event(connection, record, value['observed_at'], regimes.get((value['symbol'], value['observed_at'])))
            elif 'pool_id' in value and previous.get('last_trigger_at') == value['observed_at'] and value['is_active']:
                for field in ("wake", "reason", "merged", "last_wake_at", "recorded_at"):
                    if field in previous.get("evidence", {}):
                        value['evidence'][field] = previous['evidence'][field]
            state[state_key] = value
        serialized = json.dumps({'states': state, 'observed_at': now, 'symbols': sorted(default_symbols)},
                                allow_nan=False, ensure_ascii=False)
        connection.execute(text('''
            INSERT INTO system_configs (key, value, description)
            VALUES (:key, :value, 'OpenMausBot native market signal states')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        '''), {'key': key, 'value': serialized})
