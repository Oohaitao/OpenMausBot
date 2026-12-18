"""Point-in-time factors built from canonical US equity market observations."""

import json
from bisect import bisect_left
from collections import deque
from datetime import date
from itertools import accumulate
from math import ceil, isfinite
from statistics import correlation, covariance, pvariance, variance
from time import time
from uuid import NAMESPACE_URL, uuid5

from services.canonical_market.equity_market import OPEN_SESSIONS
from services.canonical_market.repository import utc_seconds
from services.canonical_market.source import equity_baseline, equity_baseline_bindings, instrument_catalog, require_market_instrument
from services.factor_registry import FACTOR_BY_NAME


MARKET = 'US_EQUITY'
PERIOD_SECONDS = 60
TECHNICAL = ('EMA20', 'EMA50', 'SMA20', 'MACD_HIST', 'MACD_SIGNAL', 'ATR14', 'BOLL_WIDTH',
             'BOLL_POSITION', 'ROC10', 'ROC20', 'VOLUME_SMA_RATIO', 'OBV')
FLOW = ('CVD_RATIO', 'TAKER_BUY_RATIO')
ORDERBOOK = ('DEPTH_RATIO',)
ASSET = ('FUNDING_RATE', 'OI_CHANGE_PCT')
SESSION = ('SESSION_REGULAR', 'SESSION_OVERNIGHT', 'SESSION_CONTINUOUS')
BASIS = ('BASIS_PCT',)
BENCHMARK = ('BENCHMARK_BETA20', 'BENCHMARK_RELATIVE_RETURN_PCT')
CROSS_SECTION = ('CROSS_SECTION_MOMENTUM_RANK20', 'CROSS_SECTION_LOW_VOLATILITY_RANK20')
INDUSTRY_RELATIVE = 'SEC_SIC_INDUSTRY_RELATIVE_RETURN20'
CRYPTO_CORRELATION = 'CRYPTO_REFERENCE_CORRELATION20'
OPEN_GAP = 'REGULAR_OPEN_GAP_PCT'
OPEN_RANGE = 'REGULAR_OPEN_RANGE_BREAKOUT_PCT'
SEC_FILING = 'SEC_FILING_EVENT'
SEC_MARGIN = 'SEC_FY_NET_MARGIN_PCT'
MACRO_ACTUAL = 'MACRO_ACTUAL_RELEASE_COUNT'
SEC_REVENUE = 'RevenueFromContractWithCustomerExcludingAssessedTax'
SEC_INCOME = 'NetIncomeLoss'
BAR_COLUMNS = 'open, high, low, close, volume, is_closed, session_status, observed_at, received_at'
MAPPING = {
    'equity_market.market_klines_1m': TECHNICAL + SESSION + BENCHMARK + CROSS_SECTION,
    'equity_market.market_klines_1m + market_klines_1m': (CRYPTO_CORRELATION,),
    'equity_market.market_flow_1m': FLOW,
    'equity_market.market_orderbook_1m': ORDERBOOK,
    'equity_market.market_asset_metrics': ASSET,
    'equity_market.market_basis_1m': BASIS,
    'quant_market_sessions + equity_market.market_klines_1m': (OPEN_GAP, OPEN_RANGE),
    'quant_equity_sec_evidence': (SEC_FILING, SEC_MARGIN),
    'quant_equity_issuer_classifications + equity_market.market_klines_1m': (INDUSTRY_RELATIVE,),
    'macro_digest_versions': (MACRO_ACTUAL,),
}


def equity_factor_catalog():
    extra = {
        'BASIS_PCT': {'category': 'basis', 'unit': '%', 'display_name_zh': '美股参考基差'},
        'SESSION_REGULAR': {'category': 'session', 'unit': 'flag', 'display_name_zh': '常规交易时段'},
        'SESSION_OVERNIGHT': {'category': 'session', 'unit': 'flag', 'display_name_zh': '夜间交易时段'},
        'SESSION_CONTINUOUS': {'category': 'session', 'unit': 'flag', 'display_name_zh': '连续交易时段'},
        'BENCHMARK_BETA20': {'category': 'benchmark', 'unit': '', 'display_name_zh': '20 分钟基准贝塔'},
        'BENCHMARK_RELATIVE_RETURN_PCT': {'category': 'benchmark', 'unit': 'pp', 'display_name_zh': '相对基准收益'},
        CROSS_SECTION[0]: {'category': 'cross_section', 'unit': '0–1', 'display_name_zh': '横截面20分钟动量排名'},
        CROSS_SECTION[1]: {'category': 'cross_section', 'unit': '0–1', 'display_name_zh': '横截面20分钟低波动排名'},
        INDUSTRY_RELATIVE: {'category': 'industry', 'unit': 'pp', 'display_name_zh': 'SEC SIC同行业20分钟相对收益'},
        CRYPTO_CORRELATION: {'category': 'benchmark', 'unit': '', 'display_name_zh': '20 分钟加密基准收益相关性'},
        OPEN_GAP: {'category': 'session', 'unit': '%', 'display_name_zh': '常规时段开盘跳空'},
        OPEN_RANGE: {'category': 'session', 'unit': '%', 'display_name_zh': '常规开盘后15分钟区间突破'},
        SEC_FILING: {'category': 'event', 'unit': 'count', 'display_name_zh': 'SEC 披露事件数'},
        SEC_MARGIN: {'category': 'fundamental', 'unit': '%', 'display_name_zh': 'SEC 年度净利率',
                     'description': 'Same-filing annual US GAAP NetIncomeLoss divided by USD contract revenue'},
        MACRO_ACTUAL: {'category': 'event', 'unit': 'count', 'display_name_zh': '已公布宏观实际值事件数',
                       'description': 'First shared publication of Finnhub calendar events with an actual value'},
    }
    return {'market_type': MARKET, 'periods': ['1m'], 'items': [
        {'name': name, **FACTOR_BY_NAME.get(name, extra.get(name, {})), 'source': table}
        for table, names in MAPPING.items() for name in names
    ]}


def _factor_roster_key(owner_id, account_id, roster_id):
    return f'quant.equity.factor_roster:{owner_id}:{account_id}:{roster_id}'


def _factor_roster(connection, key):
    from sqlalchemy import text

    existing = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'), {'key': key}).scalar_one_or_none()
    return json.loads(existing) if existing is not None else None


def freeze_equity_factor_roster(owner_id, account_id, member_ids, request_id):
    from sqlalchemy import text
    from database.connection import strategy_write_engine
    from services.account_scope import require_owned_account
    from services.evidence_hash import canonical_json

    member_ids = sorted(member_ids)
    if not 3 <= len(member_ids) <= 24 or len(set(member_ids)) != len(member_ids):
        raise ValueError('EQUITY_FACTOR_ROSTER_SIZE_INVALID')
    roster_id = str(uuid5(NAMESPACE_URL, f'openmausbot:equity-factor-roster:{owner_id}:{account_id}:{request_id}'))
    key = _factor_roster_key(owner_id, account_id, roster_id)

    with strategy_write_engine().begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=MARKET)
        saved = _factor_roster(connection, key)
        if saved is None:
            catalog = instrument_catalog(MARKET, connection=connection)['instruments']
            bindings = equity_baseline_bindings(connection=connection)
            candidates = {row['instrument_id']: row for row in catalog}
            members = []
            for identity in member_ids:
                product = candidates.get(identity)
                baseline = equity_baseline(product, bindings=bindings, catalog=catalog) if product else None
                if baseline is None:
                    raise ValueError('EQUITY_FACTOR_ROSTER_BASELINE_REQUIRED')
                source = candidates[baseline['instrument_id']]
                members.append({**baseline, 'observed_at': source['observed_at'], 'received_at': source['received_at']})
            if len({row['underlying_id'] for row in members}) != len(members):
                raise ValueError('EQUITY_FACTOR_ROSTER_DUPLICATE_UNDERLYING')
            created_at = connection.execute(text("""
                SELECT CEIL(EXTRACT(EPOCH FROM clock_timestamp()))::bigint
            """)).scalar_one()
            if any(max(row['observed_at'], row['received_at'], row['selected_at']) > created_at for row in members):
                raise ValueError('EQUITY_FACTOR_ROSTER_MEMBER_NOT_YET_OBSERVED')
            selection = {'market_type': MARKET, 'account_id': account_id, 'roster_id': roster_id,
                         'created_at': created_at, 'member_ids': member_ids, 'members': members}
            written = connection.execute(text("""
                INSERT INTO system_configs(key,value)
                VALUES (:key,:value) ON CONFLICT (key) DO NOTHING RETURNING key
            """), {'key': key, 'value': canonical_json(selection)}).scalar_one_or_none()
            saved = selection if written is not None else _factor_roster(connection, key)
        if saved.get('member_ids', [item['instrument_id'] for item in saved['members']]) != member_ids:
            raise ValueError('EQUITY_FACTOR_ROSTER_REQUEST_CONFLICT')
    return saved


def read_equity_factor_roster(owner_id, account_id, roster_id):
    from database.connection import read_engine
    from services.account_scope import require_owned_account

    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=MARKET)
        saved = _factor_roster(connection, _factor_roster_key(owner_id, account_id, roster_id))
    if saved is None:
        raise ValueError('EQUITY_FACTOR_ROSTER_NOT_FOUND')
    return saved


def list_equity_factor_rosters(owner_id, account_id, offset, limit):
    from sqlalchemy import text
    from database.connection import read_engine
    from services.account_scope import require_owned_account

    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=MARKET)
        rows = connection.execute(text("""
            SELECT value FROM system_configs WHERE key LIKE :prefix
            ORDER BY (CAST(value AS jsonb)->>'created_at')::bigint DESC, key DESC
            OFFSET :offset LIMIT :limit
        """), {'prefix': _factor_roster_key(owner_id, account_id, '%'),
               'offset': offset, 'limit': limit + 1}).scalars().all()
    return {'market_type': MARKET, 'account_id': account_id,
            'items': [json.loads(value) for value in rows[:limit]], 'has_more': len(rows) > limit}


def _market_rows(client, table, columns, instrument, start, end, reference=None, minutes=None, *,
                 reference_kind=None, known_at=None):
    conditions = []
    params = {'instrument': instrument, 'start': start, 'end': end}
    order = 'ts'
    if table == 'market_klines_1m':
        # received_at 属于表的排序键。FINAL 后同一分钟仍可有修订，先限定当时可见的闭合版本。
        params['cutoff'] = end if known_at is None else known_at
        conditions.append('AND is_closed=1 AND observed_at<=fromUnixTimestamp({cutoff:Int64}) '
                          'AND received_at<=fromUnixTimestamp({cutoff:Int64})')
        order = 'ts, received_at DESC, version DESC LIMIT 1 BY ts'
    if reference is not None:
        params['reference'] = reference
        conditions.append('AND reference_instrument_id={reference:String}')
    if reference_kind is not None:
        params['reference_kind'] = reference_kind
        conditions.append('AND reference_kind={reference_kind:String}')
    if minutes is not None:
        params['minutes'] = minutes
        conditions.append('AND toInt64(toUnixTimestamp(ts)) IN {minutes:Array(Int64)}')
    result = client.query(f"""
        SELECT toUnixTimestamp(ts) AS timestamp, {columns}
        FROM equity_market.{table} FINAL
        WHERE instrument_id={{instrument:String}}
          AND ts>=fromUnixTimestamp({{start:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})
          {' '.join(conditions)}
        ORDER BY {order}
    """, parameters=params)
    return list(result.named_results())


def _known_at(row, *fields):
    return max(row['timestamp'] + PERIOD_SECONDS,
               *(ceil(utc_seconds(row[field])) for field in fields if row[field] is not None))


def _finite(value):
    return value is not None and isfinite(value)


def _closed_bars(rows, cutoff):
    return [row for row in rows
            if row['is_closed'] and row['session_status'] in OPEN_SESSIONS
            and all(_finite(row[key]) and row[key] > 0 for key in ('open', 'high', 'low', 'close'))
            and _known_at(row, 'observed_at', 'received_at') <= cutoff]


def _segments(bars, require_volume):
    segment = []
    for bar in bars:
        if segment and bar['timestamp'] != segment[-1]['timestamp'] + PERIOD_SECONDS:
            yield segment
            segment = []
        if require_volume and (not _finite(bar['volume']) or bar['volume'] < 0):
            if segment:
                yield segment
                segment = []
            continue
        segment.append(bar)
    if segment:
        yield segment


def _technical_points(names, bars, add):
    if not names or not bars:
        return
    from services.factor_series import extract_derived_series, extract_technical_series, warmup_bars

    for require_volume in (False, True):
        selected = [name for name in names if (FACTOR_BY_NAME[name]['category'] == 'volume') == require_volume]
        if not selected:
            continue
        warmups = {name: warmup_bars(FACTOR_BY_NAME[name]) for name in selected}
        for segment in _segments(bars, require_volume):
            ready = [name for name, count in warmups.items() if len(segment) >= count]
            if not ready:
                continue
            indicator_keys = list(dict.fromkeys(FACTOR_BY_NAME[name]['indicator_key'] for name in ready
                                                if FACTOR_BY_NAME[name]['compute_type'] == 'technical'))
            indicators = {}
            if indicator_keys:
                from services.technical_indicators import calculate_indicators
                indicators = calculate_indicators(segment, indicator_keys)
            known = list(accumulate((_known_at(bar, 'observed_at', 'received_at') for bar in segment), max))
            for name in ready:
                definition = FACTOR_BY_NAME[name]
                if definition['compute_type'] == 'technical':
                    values = extract_technical_series(definition, indicators, segment, len(segment))
                else:
                    values = extract_derived_series(definition, segment, len(segment))
                warmup = warmups[name] - 1
                if values:
                    for bar, value, available in zip(segment[warmup:], values[warmup:], known[warmup:]):
                        add(name, bar, value, available)


def equity_research_baselines(connection, instrument, benchmark_instrument_id):
    baseline = equity_baseline(instrument, connection=connection)
    benchmark = None
    if benchmark_instrument_id is not None:
        product = require_market_instrument(MARKET, benchmark_instrument_id, connection=connection)
        if product['underlying_id'] == instrument['underlying_id']:
            raise ValueError('Benchmark must have a distinct underlying equity')
        benchmark = equity_baseline(product, connection=connection)
    return {'baseline': baseline, 'benchmark_baseline': benchmark}


def read_equity_factor_evidence(owner_id, account_id, instrument_id, names, start, end, *,
                                reference_instrument_id=None, benchmark_instrument_id=None,
                                crypto_reference_source=None, crypto_reference_symbol=None, roster_id=None,
                                expected_baselines=None):
    from clickhouse_connect.driver.exceptions import ClickHouseError
    from sqlalchemy.exc import ProgrammingError
    from database.clickhouse_connection import get_clickhouse_client
    from database.connection import read_engine
    from services.account_scope import require_owned_account
    from services.canonical_market.source import validate_source

    sources = {name: table for table, factors in MAPPING.items() for name in factors}
    names = list(dict.fromkeys(names))
    if not names or any(name not in sources for name in names):
        raise ValueError('Unsupported equity factor')
    if not (0 < start < end <= int(time()) and start % PERIOD_SECONDS == end % PERIOD_SECONDS == 0
            and end - start <= 10_000 * PERIOD_SECONDS):
        raise ValueError('Invalid equity factor window')
    if crypto_reference_source is not None and crypto_reference_symbol is not None:
        validate_source(crypto_reference_source)
        if not crypto_reference_symbol.isascii() or not crypto_reference_symbol.isalnum() or not crypto_reference_symbol.isupper():
            raise ValueError('Invalid public Crypto reference symbol')
    selected_cross_section = set(names).intersection((*CROSS_SECTION, INDUSTRY_RELATIVE))
    roster, roster_changed = None, False
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=MARKET)
        instrument = require_market_instrument(MARKET, instrument_id, connection=connection)
        baselines = equity_research_baselines(connection, instrument, benchmark_instrument_id)
        baseline, benchmark = baselines['baseline'], baselines['benchmark_baseline']
        if 'BASIS_PCT' in names and reference_instrument_id is not None:
            reference = require_market_instrument(MARKET, reference_instrument_id, connection=connection)
            if (reference['instrument_type'] != 'PERPETUAL' or not instrument['underlying_id']
                    or reference['underlying_id'] != instrument['underlying_id']):
                raise ValueError('Reference must be a perpetual for the same underlying equity')
        if selected_cross_section and roster_id is not None:
            roster = _factor_roster(connection, _factor_roster_key(owner_id, account_id, roster_id))
            if roster is None:
                raise ValueError('EQUITY_FACTOR_ROSTER_NOT_FOUND')
            bindings = equity_baseline_bindings(connection=connection)
            for member in roster['members']:
                binding = bindings.get(member['underlying_id'], {})
                if 'version' not in member or any(binding.get(key) != member[key]
                                                  for key in ('instrument_id', 'version', 'selected_at')):
                    roster, roster_changed = None, True
                    break

    series = {name: {'name': name, 'source': sources[name], 'status': 'unavailable',
                     'reason': 'no_eligible_observations', 'items': []} for name in names}
    result = {'market_type': MARKET, 'instrument_id': instrument_id, 'period': '1m', 'start': start,
              'end': end, 'known_at': end, **baselines, 'series': list(series.values())}
    if baseline is None or (expected_baselines is not None and expected_baselines != baselines):
        reason = 'baseline_mapping_unavailable' if baseline is None else 'baseline_mapping_changed'
        for factor in series.values():
            factor['reason'] = reason
        return result
    baseline_id = baseline['instrument_id']
    for name in ASSET:
        if name in series and baseline['instrument_type'] != 'PERPETUAL':
            series[name].update(status='not_applicable', reason='requires_perpetual')
    basis_reference = reference_instrument_id or baseline_id
    basis_kind = 'NATIVE_MARK_ORACLE' if basis_reference == baseline_id else 'CROSS_VENUE_MARK'
    if 'BASIS_PCT' in series:
        series['BASIS_PCT'].update(reference_instrument_id=basis_reference, reference_kind=basis_kind)
        if baseline['instrument_type'] != 'PERPETUAL':
            series['BASIS_PCT'].update(status='not_applicable', reason='requires_perpetual')
    benchmark_names = [name for name in BENCHMARK if name in series]
    for name in benchmark_names:
        if benchmark is None:
            series[name]['reason'] = ('benchmark_mapping_unavailable' if benchmark_instrument_id is not None
                                      else 'benchmark_instrument_required')
        else:
            series[name]['benchmark_instrument_id'] = benchmark['instrument_id']
    if CRYPTO_CORRELATION in series and (crypto_reference_source is None or crypto_reference_symbol is None):
        series[CRYPTO_CORRELATION]['reason'] = 'public_crypto_reference_required'
    underlying = instrument['underlying_id']
    if not underlying:
        for name in (SEC_FILING, SEC_MARGIN):
            if name in series:
                series[name]['reason'] = 'underlying_instrument_required'
    target_reference = None
    if roster is not None:
        target_reference = next((row['instrument_id'] for row in roster['members']
                                 if row['underlying_id'] == underlying), None)
        result['roster_id'] = roster['roster_id']
    for name in selected_cross_section:
        if roster is None:
            series[name]['reason'] = ('cross_section_roster_baseline_changed' if roster_changed
                                      else 'cross_section_roster_required')
        else:
            series[name]['reason'] = ('cross_section_target_not_in_roster' if target_reference is None
                                      else 'cross_section_aligned_history_unavailable')

    def add(name, bar, value, available, **provenance):
        if start <= bar['timestamp'] < end and available <= end and _finite(value):
            factor = series[name]
            factor.update(status='available', reason=None)
            factor['items'].append({'timestamp': bar['timestamp'], 'value': float(value), 'available_at': available,
                                    'session_status': bar['session_status'], 'baseline_instrument_id': baseline_id,
                                    'baseline_version': baseline['version'], **provenance})

    try:
        client = get_clickhouse_client()
        warmup_start = max(0, start - 100 * PERIOD_SECONDS)
        bars = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS,
                                         baseline_id, warmup_start, end), end)
        bar_by_time = {bar['timestamp']: bar for bar in bars if bar['timestamp'] >= start}
    except ClickHouseError:
        for factor in series.values():
            if factor['reason'] in {'no_eligible_observations', 'cross_section_aligned_history_unavailable'}:
                factor['reason'] = 'storage_unavailable'
        return result

    _technical_points([name for name in names if name in TECHNICAL], bars, add)
    for bar in bar_by_time.values():
        for name in SESSION:
            if name in series:
                value = bar['session_status'] == name.removeprefix('SESSION_')
                add(name, bar, value, _known_at(bar, 'observed_at', 'received_at'))

    if benchmark_names and benchmark and bar_by_time:
        try:
            comparison = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS,
                                                    benchmark['instrument_id'], warmup_start, end), end)
            _benchmark_points(benchmark_names, bars, comparison, add)
        except ClickHouseError:
            for name in benchmark_names:
                series[name]['reason'] = 'benchmark_storage_unavailable'
    if CRYPTO_CORRELATION in series and crypto_reference_source and crypto_reference_symbol and bar_by_time:
        try:
            reference = _public_crypto_reference(client, crypto_reference_source, crypto_reference_symbol, warmup_start, end)
            _benchmark_points([CRYPTO_CORRELATION], bars, reference, add,
                              provenance={'reference_market_type': 'CRYPTO', 'reference_venue': crypto_reference_source,
                                          'reference_symbol': crypto_reference_symbol})
        except ClickHouseError:
            series[CRYPTO_CORRELATION]['reason'] = 'benchmark_storage_unavailable'

    if target_reference is not None and bar_by_time:
        try:
            active_factors = selected_cross_section - {INDUSTRY_RELATIVE}
            if active_factors:
                _cross_section_points(client, roster, target_reference, bar_by_time, active_factors, start, end, add)
            if INDUSTRY_RELATIVE in selected_cross_section:
                from services.news.sec_edgar_adapter import read_issuer_classifications

                with read_engine().connect() as connection:
                    classifications = read_issuer_classifications(
                        connection, [member['underlying_id'] for member in roster['members']], roster['created_at'])
                classification = classifications.get(underlying)
                peers = [member for member in roster['members'] if classification and
                         (classifications.get(member['underlying_id']) or {}).get('code') == classification['code']]
                if len(peers) < 3:
                    series[INDUSTRY_RELATIVE]['reason'] = 'sic_peer_coverage_at_roster_freeze_unavailable'
                else:
                    _cross_section_points(client, {**roster, 'members': peers}, target_reference, bar_by_time,
                        {INDUSTRY_RELATIVE}, start, end, add,
                        industry=[classifications[member['underlying_id']] for member in peers])
        except ClickHouseError:
            for name in selected_cross_section:
                if not series[name]['items']:
                    series[name]['reason'] = 'cross_section_storage_unavailable'
        except ProgrammingError:
            series[INDUSTRY_RELATIVE]['reason'] = 'issuer_classification_storage_unavailable'

    session_factors = series.keys() & {OPEN_GAP, OPEN_RANGE}
    if session_factors and bar_by_time:
        try:
            with read_engine().connect() as connection:
                pairs = _regular_session_pairs(connection, baseline_id, start, end)
            if OPEN_GAP in series:
                _gap_points(client, baseline_id, bars, pairs, end, add)
            if OPEN_RANGE in series:
                _open_range_points(bar_by_time, pairs, add)
        except (ClickHouseError, ProgrammingError):
            for name in session_factors:
                series[name]['reason'] = 'session_storage_unavailable'

    if bar_by_time:
        for name, key, read_points in (
            (SEC_FILING, underlying, _filing_points),
            (SEC_MARGIN, underlying, _fundamental_points),
            (MACRO_ACTUAL, owner_id, _macro_actual_points),
        ):
            if name not in series or key is None:
                continue
            try:
                with read_engine().connect() as connection:
                    read_points(connection, key, bar_by_time, start, end, add)
            except ProgrammingError:
                series[name]['reason'] = 'published_evidence_storage_unavailable'

    for table, selected, columns in (
        ('market_flow_1m', FLOW, 'taker_buy_volume, taker_sell_volume'),
        ('market_orderbook_1m', ORDERBOOK, 'bid_depth_avg, ask_depth_avg, sample_count'),
        ('market_asset_metrics', ASSET, 'funding_rate, open_interest'),
        ('market_basis_1m', BASIS, 'basis, status, product_observed_at, reference_observed_at, fx_observed_at'),
    ):
        requested = [name for name in selected if name in series and series[name]['reason'] == 'no_eligible_observations']
        if not requested or not bar_by_time:
            continue
        is_basis = selected == BASIS
        timestamps = ('observed_at',)
        if is_basis:
            timestamps = ('product_observed_at', 'reference_observed_at')
            if basis_kind == 'CROSS_VENUE_MARK':
                timestamps += ('fx_observed_at',)
        try:
            rows = _market_rows(client, table, f'{columns}, received_at' + ('' if is_basis else ', observed_at'),
                                baseline_id, start - PERIOD_SECONDS if selected == ASSET else start, end,
                                reference=basis_reference if is_basis else None,
                                reference_kind=basis_kind if is_basis else None)
        except ClickHouseError:
            for name in requested:
                series[name]['reason'] = 'storage_unavailable'
            continue
        previous = None
        for row in rows:
            bar = bar_by_time.get(row['timestamp'])
            if bar is not None and all(row[field] is not None for field in timestamps):
                available = max(_known_at(bar, 'observed_at', 'received_at'),
                                _known_at(row, *timestamps, 'received_at'))
                provenance = {'reference_instrument_id': basis_reference, 'reference_kind': basis_kind} if is_basis else {}
                for name in requested:
                    value, first_known = _market_value(name, row, previous, available)
                    add(name, bar, value, first_known, **provenance)
            previous = row
    return result


def _cross_section_points(client, roster, target, bars, names, start, end, add, *, industry=None):
    identities = [member['instrument_id'] for member in roster['members']]
    history_start = max(start - 20 * PERIOD_SECONDS, roster['created_at'])
    if history_start + 21 * PERIOD_SECONDS > end:
        return
    source = client.query("""
        SELECT instrument_id, toUnixTimestamp(ts) AS timestamp,
               open, high, low, close, is_closed, session_status, observed_at, received_at
        FROM equity_market.market_klines_1m
        WHERE instrument_id IN {instruments:Array(String)}
          AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
          AND observed_at<=fromUnixTimestamp({end:Int64}) AND received_at<=fromUnixTimestamp({end:Int64})
          AND is_closed=1
        ORDER BY instrument_id, ts, received_at DESC, version DESC LIMIT 1 BY instrument_id, ts
    """, parameters={'instruments': identities, 'start': history_start, 'end': end}).named_results()
    by_minute = {}
    for quote in _closed_bars(source, end):
        if quote['session_status'] == 'REGULAR':
            by_minute.setdefault(quote['timestamp'], {})[quote['instrument_id']] = quote
    window = deque(maxlen=21)
    for timestamp, members in sorted(by_minute.items()):
        if window and timestamp != window[-1][0] + PERIOD_SECONDS:
            window.clear()
        if any(identity not in members for identity in identities):
            window.clear()
            continue
        window.append((timestamp, members))
        product_bar = bars.get(timestamp)
        if product_bar is None or len(window) != window.maxlen:
            continue
        available = max(_known_at(product_bar, 'observed_at', 'received_at'),
                        *(_known_at(quote, 'observed_at', 'received_at')
                          for _, quotes in window for quote in quotes.values()))
        trajectories = {identity: [quotes[identity]['close'] for _, quotes in window] for identity in identities}
        momentum = {key: closes[-1] / closes[0] - 1 for key, closes in trajectories.items()}
        if industry:
            peer_returns = [value for key, value in momentum.items() if key != target]
            add(INDUSTRY_RELATIVE, product_bar, (momentum[target] - sum(peer_returns) / len(peer_returns)) * 100,
                available, roster_id=roster['roster_id'], roster_created_at=roster['created_at'],
                reference_instrument_id=target, industry_classifications=industry,
                member_count=len(identities), first_reference_minute=window[0][0])
        for name in CROSS_SECTION:
            if name not in names:
                continue
            if name == CROSS_SECTION[0]:
                values = momentum
            else:
                values = {key: -pvariance(after / before - 1 for before, after in zip(closes, closes[1:]))
                          for key, closes in trajectories.items()}
            value = values[target]
            rank = (sum(other < value for other in values.values())
                    + (sum(other == value for other in values.values()) - 1) / 2) / (len(values) - 1)
            add(name, product_bar, rank, available, roster_id=roster['roster_id'],
                roster_created_at=roster['created_at'], reference_instrument_id=target,
                member_count=len(identities), first_reference_minute=window[0][0])


def _market_value(name, row, previous, available):
    if name in FLOW:
        buy, sell = row['taker_buy_volume'], row['taker_sell_volume']
        if _finite(buy) and _finite(sell) and min(buy, sell) >= 0 and buy + sell > 0:
            return ((buy - sell) if name == 'CVD_RATIO' else buy) / (buy + sell), available
    elif name == 'DEPTH_RATIO':
        bid, ask = row['bid_depth_avg'], row['ask_depth_avg']
        if row['sample_count'] and _finite(bid) and _finite(ask) and bid >= 0 and ask > 0:
            return bid / ask, available
    elif name == 'FUNDING_RATE':
        if _finite(row['funding_rate']):
            return row['funding_rate'] * 100, available
    elif name == 'OI_CHANGE_PCT':
        if previous is not None and previous['timestamp'] + PERIOD_SECONDS == row['timestamp']:
            before, after = previous['open_interest'], row['open_interest']
            if _finite(before) and _finite(after) and before > 0 and after >= 0:
                return (after / before - 1) * 100, max(available, _known_at(previous, 'observed_at', 'received_at'))
    elif name == 'BASIS_PCT' and row['status'] == 'available' and _finite(row['basis']):
        return row['basis'] * 100, available
    return None, available


def _public_crypto_reference(client, source, symbol, start, end):
    rows = client.query("""
        SELECT toUnixTimestamp(ts) AS timestamp, close, ts + INTERVAL 1 MINUTE AS observed_at,
               ingested_at AS received_at
        FROM market_klines_1m
        WHERE source={source:String} AND symbol={symbol:String} AND is_closed=1
          AND ts >= fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64})
          AND ingested_at <= fromUnixTimestamp({end:Int64})
        ORDER BY ts, version DESC LIMIT 1 BY ts
    """, parameters={'source': source, 'symbol': symbol, 'start': start, 'end': end}).named_results()
    return [row for row in rows if _finite(row['close']) and row['close'] > 0]


def _benchmark_points(names, bars, reference_bars, add, *, provenance=None):
    benchmark_by_time = {bar['timestamp']: bar for bar in reference_bars}
    returns = deque(maxlen=20)
    previous = None
    for bar in bars:
        timestamp = bar['timestamp']
        benchmark = benchmark_by_time.get(timestamp)
        if benchmark is None:
            previous = None
            returns.clear()
            continue
        available = max(_known_at(bar, 'observed_at', 'received_at'), _known_at(benchmark, 'observed_at', 'received_at'))
        if previous and previous[0] + PERIOD_SECONDS == timestamp:
            _, price, benchmark_price, previous_available = previous
            product_return = bar['close'] / price - 1
            benchmark_return = benchmark['close'] / benchmark_price - 1
            known = max(available, previous_available)
            returns.append((product_return, benchmark_return, known))
            if BENCHMARK[1] in names:
                add(BENCHMARK[1], bar, (product_return - benchmark_return) * 100, known)
            if len(returns) == returns.maxlen:
                products, benchmarks, known_times = zip(*returns)
                benchmark_variance = variance(benchmarks)
                if BENCHMARK[0] in names and benchmark_variance > 0:
                    add(BENCHMARK[0], bar, covariance(products, benchmarks) / benchmark_variance, max(known_times))
                if CRYPTO_CORRELATION in names and benchmark_variance > 0 and variance(products) > 0:
                    add(CRYPTO_CORRELATION, bar, correlation(products, benchmarks), max(known_times), **provenance)
        else:
            returns.clear()
        previous = (timestamp, bar['close'], benchmark['close'], available)


def _regular_session_pairs(connection, instrument, start, end):
    from sqlalchemy import text

    return connection.execute(text("""
        WITH first_boundary AS (
            SELECT max(starts_at) AS starts_at FROM quant_market_sessions
            WHERE instrument_id=:instrument AND session_status='REGULAR'
              AND starts_at<:start AND observed_at<=:end AND received_at<=:end
        ), latest AS (
            SELECT DISTINCT ON (starts_at) starts_at, ends_at, trade_date, source, observed_at, received_at
            FROM quant_market_sessions
            WHERE instrument_id=:instrument AND session_status='REGULAR'
              AND (starts_at>=:start OR starts_at=(SELECT starts_at FROM first_boundary))
              AND starts_at<:end AND observed_at<=:end AND received_at<=:end
            ORDER BY starts_at, received_at DESC, observed_at DESC
        ), paired AS (
            SELECT *, lag(ends_at) OVER by_start AS previous_end,
                      lag(trade_date) OVER by_start AS previous_trade_date,
                      lag(observed_at) OVER by_start AS previous_observed_at,
                      lag(received_at) OVER by_start AS previous_received_at
            FROM latest WINDOW by_start AS (ORDER BY starts_at)
        )
        SELECT * FROM paired WHERE ends_at>:start AND ends_at IS NOT NULL
        ORDER BY starts_at
    """), {'instrument': instrument, 'start': start, 'end': end}).mappings().all()


def _gap_points(client, instrument, bars, pairs, end, add):
    pairs = [row for row in pairs if row['previous_end'] is not None and row['previous_end'] <= row['starts_at']
             and row['previous_trade_date'] < row['trade_date']]
    regular = {bar['timestamp']: bar for bar in bars if bar['session_status'] == 'REGULAR'}
    missing = sorted({row['previous_end'] - PERIOD_SECONDS for row in pairs
                      if row['starts_at'] in regular and row['previous_end'] - PERIOD_SECONDS not in regular})
    if missing:
        previous = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS, instrument,
                                            missing[0], missing[-1] + PERIOD_SECONDS, minutes=missing,
                                            known_at=end), end)
        regular.update({bar['timestamp']: bar for bar in previous if bar['session_status'] == 'REGULAR'})
    for row in pairs:
        opening = regular.get(row['starts_at'])
        closing = regular.get(row['previous_end'] - PERIOD_SECONDS)
        if opening is None or closing is None:
            continue
        known = max(row['observed_at'], row['received_at'], row['previous_observed_at'], row['previous_received_at'],
                    _known_at(opening, 'observed_at', 'received_at'), _known_at(closing, 'observed_at', 'received_at'))
        add(OPEN_GAP, opening, (opening['open'] / closing['close'] - 1) * 100, known,
            previous_close_timestamp=closing['timestamp'], session_source=row['source'])


def _open_range_points(bars, sessions, add):
    bars_end = max(bars) + PERIOD_SECONDS
    for session in sessions:
        opening = session['starts_at']
        range_end = opening + 15 * PERIOD_SECONDS
        if range_end >= min(session['ends_at'], bars_end):
            continue
        opening_bars = [bars.get(at) for at in range(opening, range_end, PERIOD_SECONDS)]
        if any(row is None or row['session_status'] != 'REGULAR' for row in opening_bars):
            continue
        high = max(row['high'] for row in opening_bars)
        low = min(row['low'] for row in opening_bars)
        if not (_finite(high) and _finite(low) and high >= low > 0):
            continue
        range_known = max(range_end, session['observed_at'], session['received_at'],
                          *(_known_at(row, 'observed_at', 'received_at') for row in opening_bars))
        session_end = min(session['ends_at'], bars_end)
        for at in range(range_end, session_end, PERIOD_SECONDS):
            bar = bars.get(at)
            if bar is None or bar['session_status'] != 'REGULAR':
                continue
            close = bar['close']
            boundary = min(high, max(low, close))
            add(OPEN_RANGE, bar, (close / boundary - 1) * 100,
                max(range_known, _known_at(bar, 'observed_at', 'received_at')),
                range_start=opening, range_end=range_end, range_high=high, range_low=low,
                session_source=session['source'])


def _filing_points(connection, underlying, bar_by_time, start, end, add):
    from sqlalchemy import text

    filings = connection.execute(text("""
        SELECT accession, greatest(published_at, received_at) AS available_at
        FROM quant_equity_sec_evidence
        WHERE underlying_id=:underlying AND kind='filing'
          AND greatest(published_at, received_at)>=:start AND greatest(published_at, received_at)<:end
        ORDER BY available_at, accession
    """), {'underlying': underlying, 'start': start, 'end': end}).mappings()
    for bar, events in _event_groups(bar_by_time, filings):
        accessions = sorted({event['accession'] for event in events})
        available = max(_known_at(bar, 'observed_at', 'received_at'), *(event['available_at'] for event in events))
        add(SEC_FILING, bar, len(accessions), available, accessions=accessions)


def _event_groups(bar_by_time, events):
    starts = sorted(bar_by_time)
    by_bar = {}
    for event in events:
        index = bisect_left(starts, event['available_at'] // PERIOD_SECONDS * PERIOD_SECONDS)
        if index < len(starts):
            bar_start = starts[index]
            by_bar.setdefault(bar_start, []).append(event)
    return ((bar_by_time[timestamp], by_bar[timestamp]) for timestamp in sorted(by_bar))


def _fundamental_points(connection, underlying, bar_by_time, start, end, add):
    from sqlalchemy import text

    inputs = connection.execute(text("""
        SELECT filing.accession, filing.payload->>'period_end' AS period_end,
               filing.payload->>'source_url' AS source_url, filing.published_at,
               fact.payload->>'period_start' AS period_start, fact.payload->>'concept' AS concept,
               fact.payload->'value' AS value, fact.evidence_key,
               greatest(filing.published_at, filing.received_at, fact.published_at, fact.received_at) AS available_at
        FROM quant_equity_sec_evidence AS filing
        JOIN quant_equity_sec_evidence AS fact
          ON fact.underlying_id=filing.underlying_id AND fact.accession=filing.accession
         AND fact.payload->>'period_end'=filing.payload->>'period_end'
        WHERE filing.underlying_id=:underlying AND filing.kind='filing' AND fact.kind='fundamental'
          AND filing.payload->>'form' IN ('10-K','10-K/A') AND filing.payload->>'source_url' IS NOT NULL
          AND fact.payload->>'taxonomy'='us-gaap' AND fact.payload->>'unit'='USD'
          AND fact.payload->>'concept' IN (:income, :revenue) AND fact.payload->>'period_start' IS NOT NULL
          AND jsonb_typeof(fact.payload->'value')='number'
          AND greatest(filing.published_at, filing.received_at, fact.published_at, fact.received_at)<:end
        ORDER BY available_at, fact.evidence_key
    """), {'underlying': underlying, 'income': SEC_INCOME, 'revenue': SEC_REVENUE, 'end': end}).mappings()
    pairs = {}
    for row in inputs:
        length = (date.fromisoformat(row['period_end']) - date.fromisoformat(row['period_start'])).days
        if 350 <= length <= 380 and _finite(row['value']):
            key = row['accession'], row['period_start'], row['period_end']
            pairs.setdefault(key, {}).setdefault(row['concept'], {}).setdefault(row['value'], row)
    events = []
    for concepts in pairs.values():
        income, revenue = concepts.get(SEC_INCOME, {}), concepts.get(SEC_REVENUE, {})
        if not income or not revenue:
            continue
        income_value, income_row = min(income.items(), key=lambda item: item[1]['available_at'])
        revenue_value, revenue_row = min(revenue.items(), key=lambda item: item[1]['available_at'])
        available = max(income_row['available_at'], revenue_row['available_at'])
        ambiguous = any(row['available_at'] <= available
                        for values, selected in ((income, income_value), (revenue, revenue_value))
                        for value, row in values.items() if value != selected)
        if not ambiguous and revenue_value > 0 and start <= available < end:
            events.append({**income_row, 'value': income_value / revenue_value * 100, 'available_at': available,
                           'evidence_keys': [income_row['evidence_key'], revenue_row['evidence_key']]})
    for bar, observations in _event_groups(bar_by_time, events):
        latest = max(observations, key=lambda row: (row['period_end'], row['published_at'], row['available_at']))
        available = max(_known_at(bar, 'observed_at', 'received_at'), latest['available_at'])
        add(SEC_MARGIN, bar, latest['value'], available, accession=latest['accession'],
            period_start=latest['period_start'], period_end=latest['period_end'], unit='USD',
            source_url=latest['source_url'], evidence_keys=latest['evidence_keys'])


def _macro_actual_points(connection, owner, bar_by_time, start, end, add):
    from sqlalchemy import text

    facts = connection.execute(text("""
        WITH first_actual AS (
            SELECT DISTINCT ON (fact->>'id')
                   fact->>'id' AS fact_id, fact->>'url' AS source_url, publication.id AS digest_id,
                   CAST(fact->>'published_at' AS bigint) AS published_at,
                   GREATEST(publication.available_at, CAST(fact->>'available_at' AS bigint),
                            CAST(fact->>'published_at' AS bigint)) AS available_at
            FROM macro_digest_versions AS publication
            CROSS JOIN LATERAL jsonb_array_elements(CAST(publication.facts AS jsonb)) AS source(fact)
            WHERE publication.owner_id=:owner AND publication.available_at<:end
              AND fact->'symbols'='["_MACRO"]'::jsonb AND fact->>'upcoming'='false'
              AND fact->>'source'='finnhub.io' AND fact->>'id' IS NOT NULL
              AND fact->>'published_at' IS NOT NULL AND fact->>'available_at' IS NOT NULL
              AND fact->>'url' ~ '^https://finnhub[.]io/calendar/economic#event-[a-f0-9]{24}$'
              AND fact->>'summary' ~ '^Actual: [+-]?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?[KMBT%]?( [|] |$)'
            ORDER BY fact->>'id', available_at, publication.id
        )
        SELECT * FROM first_actual WHERE available_at>=:start AND available_at<:end
        ORDER BY available_at, fact_id
    """), {'owner': owner, 'start': start, 'end': end}).mappings()
    for bar, observations in _event_groups(bar_by_time, facts):
        available = max(_known_at(bar, 'observed_at', 'received_at'), *(row['available_at'] for row in observations))
        add(MACRO_ACTUAL, bar, len(observations), available, releases=[dict(row) for row in observations])
