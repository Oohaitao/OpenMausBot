"""Point-in-time factors built from canonical US equity market observations."""

from bisect import bisect_left
from collections import deque
from itertools import accumulate
from math import ceil, isfinite
from statistics import covariance, variance
from time import time

from services.canonical_market.repository import utc_seconds
from services.factor_registry import FACTOR_BY_NAME


MARKET = 'US_EQUITY'
PERIOD_SECONDS = 60
OPEN_SESSIONS = {'OVERNIGHT', 'PRE_MARKET', 'REGULAR', 'POST_MARKET'}
TECHNICAL = ('EMA20', 'EMA50', 'SMA20', 'MACD_HIST', 'MACD_SIGNAL', 'ATR14', 'BOLL_WIDTH',
             'BOLL_POSITION', 'ROC10', 'ROC20', 'VOLUME_SMA_RATIO', 'OBV')
FLOW = ('CVD_RATIO', 'TAKER_BUY_RATIO')
ORDERBOOK = ('DEPTH_RATIO',)
ASSET = ('FUNDING_RATE', 'OI_CHANGE_PCT')
SESSION = ('SESSION_REGULAR', 'SESSION_OVERNIGHT')
BASIS = ('BASIS_PCT',)
BENCHMARK = ('BENCHMARK_BETA20', 'BENCHMARK_RELATIVE_RETURN_PCT')
OPEN_GAP = 'REGULAR_OPEN_GAP_PCT'
SEC_FILING = 'SEC_FILING_EVENT'
BAR_COLUMNS = 'open, high, low, close, volume, is_closed, session_status, observed_at, received_at'
MAPPING = {
    'equity_market.market_klines_1m': TECHNICAL + SESSION + BENCHMARK,
    'equity_market.market_flow_1m': FLOW,
    'equity_market.market_orderbook_1m': ORDERBOOK,
    'equity_market.market_asset_metrics': ASSET,
    'equity_market.market_basis_1m': BASIS,
    'quant_market_sessions + equity_market.market_klines_1m': (OPEN_GAP,),
    'quant_equity_sec_evidence': (SEC_FILING,),
}


def equity_factor_catalog():
    extra = {
        'BASIS_PCT': {'category': 'basis', 'unit': '%', 'display_name_zh': '美股参考基差'},
        'SESSION_REGULAR': {'category': 'session', 'unit': 'flag', 'display_name_zh': '常规交易时段'},
        'SESSION_OVERNIGHT': {'category': 'session', 'unit': 'flag', 'display_name_zh': '夜间交易时段'},
        'BENCHMARK_BETA20': {'category': 'benchmark', 'unit': '', 'display_name_zh': '20 分钟基准贝塔'},
        'BENCHMARK_RELATIVE_RETURN_PCT': {'category': 'benchmark', 'unit': 'pp', 'display_name_zh': '相对基准收益'},
        OPEN_GAP: {'category': 'session', 'unit': '%', 'display_name_zh': '常规时段开盘跳空'},
        SEC_FILING: {'category': 'event', 'unit': 'count', 'display_name_zh': 'SEC 披露事件数'},
    }
    return {'market_type': MARKET, 'periods': ['1m'], 'items': [
        {'name': name, **FACTOR_BY_NAME.get(name, extra.get(name, {})), 'source': table}
        for table, names in MAPPING.items() for name in names
    ]}


def _market_rows(client, table, columns, instrument, start, end, reference=None, minutes=None):
    conditions = []
    params = {'instrument': instrument, 'start': start, 'end': end}
    if reference is not None:
        params['reference'] = reference
        conditions.append('AND reference_instrument_id={reference:String}')
    if minutes is not None:
        params['minutes'] = minutes
        conditions.append('AND toInt64(toUnixTimestamp(ts)) IN {minutes:Array(Int64)}')
    result = client.query(f"""
        SELECT toUnixTimestamp(ts) AS timestamp, {columns}
        FROM equity_market.{table} FINAL
        WHERE instrument_id={{instrument:String}}
          AND ts>=fromUnixTimestamp({{start:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})
          {' '.join(conditions)}
        ORDER BY ts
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
        indicator_keys = list(dict.fromkeys(FACTOR_BY_NAME[name]['indicator_key'] for name in selected
                                            if FACTOR_BY_NAME[name]['compute_type'] == 'technical'))
        if indicator_keys:
            from services.technical_indicators import calculate_indicators
        for segment in _segments(bars, require_volume):
            indicators = calculate_indicators(segment, indicator_keys) if indicator_keys else {}
            known = list(accumulate((_known_at(bar, 'observed_at', 'received_at') for bar in segment), max))
            for name in selected:
                definition = FACTOR_BY_NAME[name]
                if definition['compute_type'] == 'technical':
                    values = extract_technical_series(definition, indicators, segment, len(segment))
                else:
                    values = extract_derived_series(definition, segment, len(segment))
                warmup = warmup_bars(definition) - 1
                if values:
                    for bar, value, available in zip(segment[warmup:], values[warmup:], known[warmup:]):
                        add(name, bar, value, available)


def read_equity_factor_evidence(owner_id, account_id, instrument_id, names, start, end, *,
                                reference_instrument_id=None, benchmark_instrument_id=None):
    from clickhouse_connect.driver.exceptions import ClickHouseError
    from sqlalchemy.exc import ProgrammingError
    from database.clickhouse_connection import get_clickhouse_client
    from database.connection import read_engine
    from services.account_scope import require_owned_account
    from services.canonical_market.source import require_market_instrument

    sources = {name: table for table, factors in MAPPING.items() for name in factors}
    names = list(dict.fromkeys(names))
    if not names or any(name not in sources for name in names):
        raise ValueError('Unsupported equity factor')
    if not (0 < start < end <= int(time()) and start % PERIOD_SECONDS == end % PERIOD_SECONDS == 0
            and end - start <= 10_000 * PERIOD_SECONDS):
        raise ValueError('Invalid equity factor window')
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=MARKET)
        instrument = require_market_instrument(MARKET, instrument_id, connection=connection)
        if reference_instrument_id is not None:
            reference = require_market_instrument(MARKET, reference_instrument_id, connection=connection)
            if (reference['instrument_type'] != 'EQUITY_REFERENCE' or not instrument['underlying_id']
                    or reference['underlying_id'] != instrument['underlying_id']):
                raise ValueError('Reference instrument does not match the underlying equity')
        if benchmark_instrument_id is not None:
            benchmark = require_market_instrument(MARKET, benchmark_instrument_id, connection=connection)
            if benchmark['instrument_type'] != 'EQUITY_REFERENCE' or benchmark_instrument_id == instrument_id:
                raise ValueError('Benchmark must be a distinct equity reference instrument')

    series = {name: {'name': name, 'source': sources[name], 'status': 'unavailable',
                     'reason': 'no_eligible_observations', 'items': []} for name in names}
    result = {'market_type': MARKET, 'instrument_id': instrument_id, 'period': '1m', 'start': start,
              'end': end, 'known_at': end, 'series': list(series.values())}
    for name in ASSET:
        if name in series and instrument['instrument_type'] != 'PERPETUAL':
            series[name].update(status='not_applicable', reason='requires_perpetual')
    if 'BASIS_PCT' in series:
        if instrument['instrument_type'] == 'EQUITY_REFERENCE':
            series['BASIS_PCT'].update(status='not_applicable', reason='requires_tradeable_product')
        elif reference_instrument_id is None:
            series['BASIS_PCT']['reason'] = 'reference_instrument_required'
    benchmark_names = [name for name in BENCHMARK if name in series]
    for name in benchmark_names:
        if benchmark_instrument_id is None:
            series[name]['reason'] = 'benchmark_instrument_required'
        else:
            series[name]['benchmark_instrument_id'] = benchmark_instrument_id
    if SEC_FILING in series and not instrument['underlying_id']:
        series[SEC_FILING]['reason'] = 'underlying_instrument_required'

    def add(name, bar, value, available, **provenance):
        if start <= bar['timestamp'] < end and available <= end and _finite(value):
            factor = series[name]
            factor.update(status='available', reason=None)
            factor['items'].append({'timestamp': bar['timestamp'], 'value': float(value), 'available_at': available,
                                    'session_status': bar['session_status'], **provenance})

    try:
        client = get_clickhouse_client()
        warmup_start = max(0, start - 100 * PERIOD_SECONDS)
        bars = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS,
                                         instrument_id, warmup_start, end), end)
        bar_by_time = {bar['timestamp']: bar for bar in bars if bar['timestamp'] >= start}
    except ClickHouseError:
        for factor in series.values():
            if factor['reason'] == 'no_eligible_observations':
                factor['reason'] = 'storage_unavailable'
        return result

    _technical_points([name for name in names if name in TECHNICAL], bars, add)
    for bar in bar_by_time.values():
        for name in SESSION:
            if name in series:
                value = bar['session_status'] == name.removeprefix('SESSION_')
                add(name, bar, value, _known_at(bar, 'observed_at', 'received_at'))

    if benchmark_names and benchmark_instrument_id and bar_by_time:
        try:
            comparison = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS,
                                                    benchmark_instrument_id, warmup_start, end), end)
            _benchmark_points(benchmark_names, bars, comparison, add)
        except ClickHouseError:
            for name in benchmark_names:
                series[name]['reason'] = 'benchmark_storage_unavailable'

    if OPEN_GAP in series and bar_by_time:
        try:
            with read_engine().connect() as connection:
                pairs = _regular_session_pairs(connection, instrument_id, start, end)
            _gap_points(client, instrument_id, bars, pairs, end, add)
        except (ClickHouseError, ProgrammingError):
            series[OPEN_GAP]['reason'] = 'session_storage_unavailable'

    if SEC_FILING in series and instrument['underlying_id'] and bar_by_time:
        try:
            with read_engine().connect() as connection:
                _filing_points(connection, instrument['underlying_id'], bar_by_time, start, end, add)
        except ProgrammingError:
            series[SEC_FILING]['reason'] = 'sec_evidence_storage_unavailable'

    for table, selected, columns in (
        ('market_flow_1m', FLOW, 'taker_buy_volume, taker_sell_volume'),
        ('market_orderbook_1m', ORDERBOOK, 'bid_depth_avg, ask_depth_avg, sample_count'),
        ('market_asset_metrics', ASSET, 'funding_rate, open_interest'),
        ('market_basis_1m', BASIS, 'basis, status, product_observed_at, reference_observed_at, ratio_effective_at, fx_observed_at'),
    ):
        requested = [name for name in selected if name in series and series[name]['reason'] == 'no_eligible_observations']
        if not requested or not bar_by_time:
            continue
        is_basis = selected == BASIS
        timestamps = ('product_observed_at', 'reference_observed_at', 'fx_observed_at') if is_basis else ('observed_at',)
        try:
            rows = _market_rows(client, table, f'{columns}, received_at' + ('' if is_basis else ', observed_at'),
                                instrument_id, start - PERIOD_SECONDS if selected == ASSET else start, end,
                                reference=reference_instrument_id if is_basis else None)
        except ClickHouseError:
            for name in requested:
                series[name]['reason'] = 'storage_unavailable'
            continue
        previous = None
        for row in rows:
            bar = bar_by_time.get(row['timestamp'])
            if bar is not None and all(row[field] is not None for field in timestamps):
                fields = (*timestamps, 'ratio_effective_at') if is_basis else timestamps
                available = max(_known_at(bar, 'observed_at', 'received_at'), _known_at(row, *fields, 'received_at'))
                for name in requested:
                    value, first_known = _market_value(name, row, previous, available)
                    add(name, bar, value, first_known)
            previous = row
    return result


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


def _benchmark_points(names, bars, reference_bars, add):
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
            if BENCHMARK[0] in names and len(returns) == returns.maxlen:
                products, benchmarks, known_times = zip(*returns)
                benchmark_variance = variance(benchmarks)
                if benchmark_variance > 0:
                    add(BENCHMARK[0], bar, covariance(products, benchmarks) / benchmark_variance, max(known_times))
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
        SELECT * FROM paired WHERE starts_at>=:start AND previous_end<=starts_at AND previous_trade_date<trade_date
        ORDER BY starts_at
    """), {'instrument': instrument, 'start': start, 'end': end}).mappings().all()


def _gap_points(client, instrument, bars, pairs, end, add):
    regular = {bar['timestamp']: bar for bar in bars if bar['session_status'] == 'REGULAR'}
    missing = sorted({row['previous_end'] - PERIOD_SECONDS for row in pairs
                      if row['starts_at'] in regular and row['previous_end'] - PERIOD_SECONDS not in regular})
    if missing:
        previous = _closed_bars(_market_rows(client, 'market_klines_1m', BAR_COLUMNS, instrument,
                                            missing[0], missing[-1] + PERIOD_SECONDS, minutes=missing), end)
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


def _filing_points(connection, underlying, bar_by_time, start, end, add):
    from sqlalchemy import text

    filings = connection.execute(text("""
        SELECT accession, greatest(published_at, received_at) AS available_at
        FROM quant_equity_sec_evidence
        WHERE underlying_id=:underlying AND kind='filing'
          AND greatest(published_at, received_at)>=:start AND greatest(published_at, received_at)<:end
        ORDER BY available_at, accession
    """), {'underlying': underlying, 'start': start, 'end': end}).mappings()
    starts = sorted(bar_by_time)
    by_bar = {}
    for filing in filings:
        index = bisect_left(starts, filing['available_at'] // PERIOD_SECONDS * PERIOD_SECONDS)
        if index < len(starts):
            bar_start = starts[index]
            by_bar.setdefault(bar_start, []).append(filing)
    for bar_start, events in by_bar.items():
        bar = bar_by_time[bar_start]
        accessions = sorted({event['accession'] for event in events})
        available = max(_known_at(bar, 'observed_at', 'received_at'), *(event['available_at'] for event in events))
        add(SEC_FILING, bar, len(accessions), available, accessions=accessions)
