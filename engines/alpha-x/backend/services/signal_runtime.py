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


def read_states(venue, market_type='CRYPTO'):
    with read_engine().connect() as connection:
        value = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'),
                                   {'key': _key(signal_exchange(venue, market_type))}).scalar_one_or_none()
    return json.loads(value) if value else {'states': {}, 'observed_at': None}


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
        series[key] = next(((at, value) for at, value in reversed(rows) if at == end
                            or market_type == 'US_EQUITY' and at == end - width), None)
    row = series[key]
    if row is None:
        return None
    at, value = row
    return {'observed_at': at, 'is_active': _met(condition, metric, value),
            'evidence': {'metric': metric, 'value': value, 'threshold': condition.get('threshold'),
                         'operator': condition.get('operator'), 'source': venue, 'time_window': period,
                         **({'instrument_id': baseline['instrument_id']} if baseline else {})}}


def detect_pass(venue, market_type='CRYPTO'):
    observations = {}
    current = {}
    storage_venue = signal_exchange(venue, market_type)
    previous_snapshot = read_states(venue, market_type)['states']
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
            current[key] = None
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
            current[key] = None
            evaluated = [current.get(f'signal:{signal_id}:{symbol}') for signal_id in sorted(enabled_members)]
            known = [item for item in evaluated if item is not None]
            matches = [item for item in known if item['is_active']]
            is_and = (pool.logic or 'OR').upper() == 'AND'
            if not known or (len(known) < len(enabled_members) and (is_and or not matches)):
                continue
            current[key] = {
                'pool_id': pool.id, 'symbol': symbol, 'observed_at': max(item['observed_at'] for item in known),
                'is_active': len(matches) == len(enabled_members) if is_and else bool(matches),
                'evidence': {'logic': 'AND' if is_and else 'OR', 'source': venue, 'trigger_type': 'signal',
                             'source_type': 'market_signals',
                             'signals_triggered': [{'signal_id': item['signal_id'], **item['evidence']} for item in matches]},
            }
    regimes = {}
    for state_key, record in current.items() if market_type == 'CRYPTO' else ():
        if record is None or not record['is_active'] or previous_snapshot.get(state_key, {}).get('is_active'):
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
            if value is None or (previous and value['observed_at'] <= previous['observed_at']):
                if previous:
                    state[state_key] = previous
                continue
            if value['is_active'] and not (previous and previous['is_active']):
                _event(connection, value, value['observed_at'], regimes.get((value['symbol'], value['observed_at'])))
            state[state_key] = value
        serialized = json.dumps({'states': state, 'observed_at': now}, allow_nan=False, ensure_ascii=False)
        connection.execute(text('''
            INSERT INTO system_configs (key, value, description)
            VALUES (:key, :value, 'OpenMausBot native market signal states')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        '''), {'key': key, 'value': serialized})
