"""Persist edge-trigger state and evidence for the native market signal worker."""
import json
import logging
import time
from datetime import datetime, timezone

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.market_regime import market_regime
from services.signal_workbench import _condition, _lock_catalog, _met, equity_signal_baselines, metric_series, signal_exchange, write_engine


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
        if item['observed_at'] is None:
            item['status'] = 'UNKNOWN'
        elif offline or now >= item.get('valid_until', 0):
            item['status'] = 'STALE'
        else:
            item['status'] = 'ACTIVE' if item['is_active'] else 'INACTIVE'
        item['is_active'] = item['status'] == 'ACTIVE'
    return snapshot


def _configured_symbols(connection, venue):
    raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                             {'key': venue + '_selected_symbols'}).scalar_one_or_none()
    rows = _catalog_json(raw, list, [])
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
        rows = metric_series(metric, symbol, venue, period, max(1, end - width), end,
                             market_type=market_type, baseline=baseline)
        series[key] = next(((at, value) for at, value in reversed(rows) if at == end), None)
    row = series[key]
    if row is None:
        return None
    at, value = row
    return {'observed_at': at, 'valid_until': at + width, 'is_active': _met(condition, metric, value),
            'evidence': {'metric': metric, 'value': value, 'threshold': condition.get('threshold'),
                         'operator': condition.get('operator'), 'source': venue, 'time_window': period,
                         **({'instrument_id': baseline['instrument_id']} if baseline else {})}}


def detect_pass(venue, market_type='CRYPTO'):
    observations = {}
    current = {}
    storage_venue = signal_exchange(venue, market_type)
    previous_snapshot = _snapshot(venue, market_type)['states']
    with read_engine().connect() as connection:
        definitions = connection.execute(text('''
            SELECT id, trigger_condition FROM signal_definitions
            WHERE NOT is_deleted AND COALESCE(enabled, true) AND exchange = :venue ORDER BY id
        '''), {'venue': storage_venue}).all()
        pools = connection.execute(text('''
            SELECT id, signal_ids, symbols, logic FROM signal_pools
            WHERE NOT is_deleted AND COALESCE(enabled, true)
                AND COALESCE(source_type, 'market_signals') = 'market_signals' AND exchange = :venue
            ORDER BY id
        '''), {'venue': storage_venue}).all()
        default_symbols = set(_configured_symbols(connection, venue)) if market_type == 'CRYPTO' else set()
    baselines = equity_signal_baselines()[venue] if market_type == 'US_EQUITY' and definitions else {}
    if market_type == 'US_EQUITY':
        default_symbols = set(baselines)
    pool_map = []
    for row in pools:
        members = {identifier for identifier in _catalog_json(row.signal_ids, list, []) if type(identifier) is int}
        symbols = {symbol.upper() for symbol in _catalog_json(row.symbols, list, []) if isinstance(symbol, str)}
        if market_type == 'US_EQUITY' and symbols:
            pool_map.append((row, members, symbols & default_symbols))
        else:
            pool_map.append((row, members, symbols or default_symbols))
    now = int(time.time())
    for definition in definitions:
        condition = _catalog_json(definition.trigger_condition, dict, {})
        symbols = default_symbols | {symbol for _, members, options in pool_map if definition.id in members for symbol in options}
        for symbol in sorted(symbols):
            key = f'signal:{definition.id}:{symbol}'
            current[key] = {'signal_id': definition.id, 'symbol': symbol}
            try:
                observed = _observation(observations, condition, symbol, venue, now, market_type, baselines.get(symbol))
            except ValueError as error:
                logger.warning('Signal %d skipped: %s', definition.id, error)
                continue
            if observed is not None:
                current[key] = {**observed, 'signal_id': definition.id, 'symbol': symbol}
    active_definitions = {item.id for item in definitions}
    for pool, members, symbols in pool_map:
        enabled_members = members & active_definitions
        if not enabled_members:
            continue
        for symbol in sorted(symbols):
            key = f'pool:{pool.id}:{symbol}'
            current[key] = {'pool_id': pool.id, 'symbol': symbol}
            evaluated = [current.get(f'signal:{signal_id}:{symbol}') for signal_id in sorted(enabled_members)]
            known = [item for item in evaluated if item and 'observed_at' in item]
            matches = [item for item in known if item['is_active']]
            is_and = (pool.logic or 'OR').upper() == 'AND'
            if not known or (len(known) < len(enabled_members) and (is_and or not matches)):
                continue
            current[key] = {
                'pool_id': pool.id, 'symbol': symbol, 'observed_at': max(item['observed_at'] for item in known),
                'valid_until': min(item['valid_until'] for item in known),
                'is_active': len(matches) == len(enabled_members) if is_and else bool(matches),
                'evidence': {'logic': 'AND' if is_and else 'OR', 'source': venue, 'trigger_type': 'signal',
                             'source_type': 'market_signals',
                             'member_times': {item['signal_id']: item['observed_at'] for item in known},
                             'signals_triggered': [{'signal_id': item['signal_id'], **item['evidence']} for item in matches]},
            }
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
        key = _key(storage_venue)
        raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'), {'key': key}).scalar_one_or_none()
        prior = json.loads(raw or '{}').get('states', {})
        state = {}
        for state_key, value in current.items():
            previous = prior.get(state_key)
            # Retain the last edge across data gaps. The API only exposes active, fresh observations.
            if 'observed_at' not in value:
                state[state_key] = {'observed_at': None, 'is_active': False, **(previous or value), 'valid_until': 0}
                continue
            # Late members can change a pool without advancing its maximum timestamp.
            if previous and (previous['observed_at'] or 0) > value['observed_at'] and 'pool_id' not in value:
                state[state_key] = previous
                continue
            last_trigger = (previous or {}).get('last_trigger_at', 0)
            if value['is_active'] and not (previous and previous['is_active']) and value['observed_at'] > last_trigger:
                _event(connection, value, value['observed_at'], regimes.get((value['symbol'], value['observed_at'])))
                last_trigger = value['observed_at']
            value['last_trigger_at'] = last_trigger
            state[state_key] = value
        serialized = json.dumps({'states': state, 'observed_at': now}, allow_nan=False, ensure_ascii=False)
        connection.execute(text('''
            INSERT INTO system_configs (key, value, description)
            VALUES (:key, :value, 'OpenMausBot native market signal states')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        '''), {'key': key, 'value': serialized})
