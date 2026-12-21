"""Freeze the selected account's causal historical research inputs."""
import math
import time
from datetime import datetime, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from sqlalchemy import text

from database.clickhouse_connection import get_clickhouse_client
from services.canonical_market.equity_market import EquityRepository, OPEN_SESSIONS
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.source import equity_baseline, require_market_instrument
from services.evidence_hash import digest
from services.news.equity_corporate_actions import read_corporate_action_coverage, read_corporate_actions
from services.research_artifacts import ArtifactStore, freeze_dataset
from services.research_backtest import _funding
from services.research_budget import check_budget
from services.research_period_data import freeze_periods
from services.research_request import TIMEFRAMES
from services.strategy_backtester import verify_minutes


EQUITY_LOCAL_TIME = ZoneInfo('America/New_York')


def equity_corporate_action_evidence(connection, instrument, start, end, as_of):
    underlying_id = instrument['underlying_id']
    if underlying_id is None:
        return {'status': 'UNAVAILABLE', 'reason': 'UNDERLYING_INSTRUMENT_REQUIRED'}
    start_date = datetime.fromtimestamp(start, EQUITY_LOCAL_TIME).date()
    end_date = datetime.fromtimestamp(end - 1, EQUITY_LOCAL_TIME).date()
    action_tables = connection.execute(text("""
        SELECT to_regclass('quant_equity_corporate_actions') IS NOT NULL AS actions,
               to_regclass('quant_equity_corporate_action_collections') IS NOT NULL AS receipts
    """)).mappings().one()
    actions = []
    if action_tables['actions']:
        actions, _ = read_corporate_actions(connection, underlying_id, start_date, end_date, as_of, limit=1)
    transitions = connection.execute(text("""
        SELECT effective_at, source, received_at
        FROM quant_equity_token_ratios
        WHERE instrument_id = :instrument AND effective_at >= :start AND effective_at < :end
          AND received_at <= :as_of AND observed_at <= :as_of
        ORDER BY effective_at LIMIT 1
    """), {'instrument': instrument['instrument_id'], 'start': start, 'end': end, 'as_of': as_of}).mappings().one_or_none()
    if actions or transitions is not None:
        return {'status': 'ADJUSTMENT_REQUIRED', 'action': actions[0] if actions else None,
                'token_ratio_observation': dict(transitions) if transitions is not None else None}
    if not action_tables['actions'] or not action_tables['receipts']:
        return {'status': 'UNVERIFIED', 'reason': 'ISSUER_ACTION_STORAGE_UNAVAILABLE'}
    coverage = read_corporate_action_coverage(connection, underlying_id, start_date, end_date, as_of)
    if coverage is None:
        return {'status': 'UNVERIFIED', 'reason': 'NO_OBSERVED_ACTION_AND_NO_COVERAGE_RECEIPT'}
    return {'status': 'UNVERIFIED', 'reason': 'CORPORATE_ACTION_EFFECTIVE_DATE_COVERAGE_UNVERIFIED',
            'request_coverage': [{**row, 'start_date': row['start_date'].isoformat(),
                                  'end_date': row['end_date'].isoformat(),
                                  'closed_through': row['closed_through'].isoformat()} for row in coverage]}


def _replay_quote_conversion(connection, bars, baseline_currency, execution_currency):
    currencies = (baseline_currency, execution_currency)
    rows = connection.execute(text("""
        SELECT times.at, currencies.currency, fx.quote_to_usd, fx.observed_at, fx.received_at, fx.source
        FROM unnest(CAST(:minutes AS bigint[])) AS times(at)
        CROSS JOIN unnest(CAST(:currencies AS text[])) AS currencies(currency)
        CROSS JOIN LATERAL (
            SELECT quote_to_usd, observed_at, received_at, source
            FROM quant_equity_quote_fx
            WHERE currency = currencies.currency AND observed_at BETWEEN times.at - 120 AND times.at
              AND received_at <= times.at
            ORDER BY observed_at DESC, received_at DESC, source
            LIMIT 1
        ) fx
    """), {'minutes': [bar['timestamp'] for bar in bars],
           'currencies': [currency for currency in currencies if currency != 'USD']}).mappings()
    quotes = {}
    for row in rows:
        rate = Decimal(str(row['quote_to_usd']))
        if rate.is_finite() and rate > 0:
            quotes[row['at'], row['currency']] = {
                'quote_to_usd': str(rate), 'observed_at': row['observed_at'],
                'received_at': row['received_at'], 'source': row['source'],
            }

    converted, observations = [], []
    for bar in bars:
        at = bar['timestamp']
        usd = {'quote_to_usd': '1', 'observed_at': at, 'received_at': at, 'source': 'USD'}
        baseline_fx, execution_fx = (
            usd if currency == 'USD' else quotes.get((at, currency)) for currency in currencies
        )
        if baseline_fx is None or execution_fx is None:
            return None, at
        rate = Decimal(baseline_fx['quote_to_usd']) / Decimal(execution_fx['quote_to_usd'])
        prices = {field: float(Decimal(str(bar[field])) * rate) for field in ('open', 'high', 'low', 'close')}
        if not all(math.isfinite(price) and price > 0 for price in prices.values()):
            return None, at
        converted.append({**bar, **prices})
        observations.append({'timestamp': at, 'baseline_fx': baseline_fx, 'execution_fx': execution_fx})
    return converted, {'baseline_currency': baseline_currency, 'execution_currency': execution_currency,
                       'method': 'BAR_OPEN_POINT_IN_TIME', 'observations': observations}


def prepare_equity_replay(connection, instrument, start, end, *, as_of, expected_baseline=None):
    """Read a bounded replay window from the equity candle, order-book and session records."""
    result = {'market_type': 'US_EQUITY', 'instrument_id': instrument['instrument_id'],
              'start': start, 'end': end, 'as_of': as_of, 'out_of_sample': False}
    if instrument['market_type'] != 'US_EQUITY' or instrument['instrument_type'] not in {'TOKENIZED_EQUITY', 'PERPETUAL'}:
        raise ValueError('EQUITY_REPLAY_PRODUCT_REQUIRED')
    if start <= 0 or end <= start or start % 60 or end % 60 or end > as_of or as_of > int(time.time()):
        raise ValueError('EQUITY_REPLAY_WINDOW_INVALID')
    if end - start > 180 * 86400:
        raise ValueError('RESEARCH_WINDOW_BUDGET_EXCEEDED_180_DAYS')
    baseline = equity_baseline(instrument, connection=connection)
    if baseline is None or (expected_baseline is not None and baseline != expected_baseline):
        reason = 'EQUITY_BASELINE_MAPPING_UNAVAILABLE' if baseline is None else 'EQUITY_BASELINE_MAPPING_CHANGED'
        return {**result, 'status': 'unavailable', 'reason': reason}
    result['baseline'] = baseline
    if baseline['instrument_id'] != instrument['instrument_id']:
        source = require_market_instrument('US_EQUITY', baseline['instrument_id'], connection=connection)
        if (not baseline['quote_currency'] or not instrument['quote_currency']
                or source['instrument_type'] != 'PERPETUAL' or instrument['instrument_type'] != 'PERPETUAL'
                or source['contract_multiplier'] != 1 or instrument['contract_multiplier'] != 1):
            return {**result, 'status': 'unavailable', 'reason': 'EQUITY_REPLAY_CROSS_VENUE_UNITS_UNVERIFIED'}
    corporate_actions = equity_corporate_action_evidence(connection, instrument, start, end, as_of)
    result['corporate_action_evidence'] = corporate_actions
    if corporate_actions['status'] == 'ADJUSTMENT_REQUIRED':
        return {**result, 'status': 'unavailable', 'reason': 'CORPORATE_ACTION_ADJUSTMENT_REQUIRED'}

    params = {'instrument': instrument['instrument_id'], 'start': start, 'end': end, 'as_of': as_of}
    sessions = connection.execute(text("""
        SELECT DISTINCT ON (starts_at, session_status)
               starts_at, ends_at, session_status, source, observed_at, received_at
        FROM quant_market_sessions
        WHERE instrument_id = :instrument AND starts_at < :end
          AND (ends_at IS NULL OR ends_at > :start)
          AND received_at <= :as_of AND observed_at <= :as_of
        ORDER BY starts_at, session_status, received_at DESC
    """), params).mappings().all()
    minute_status = {}
    # HALTED wins over overlapping venue sessions; otherwise take the latest received record.
    for session in sorted(sessions, key=lambda row: (row['session_status'] in ('HALTED','MAINTENANCE'), row['received_at'], row['starts_at'])):
        check_budget()
        first = max(start, session['starts_at'] // 60 * 60)
        session_end = session['ends_at'] if session['ends_at'] is not None else end
        last = min(end, (session_end + 59) // 60 * 60)
        state = session['session_status']
        for minute in range(first, last, 60):
            if state in OPEN_SESSIONS and (minute < session['starts_at'] or minute + 60 > session_end):
                continue
            minute_status[minute] = state
    unknown = (end - start) // 60 - len(minute_status)
    if unknown:
        return {**result, 'status': 'unavailable', 'reason': 'SESSION_HISTORY_INCOMPLETE',
                'unknown_minutes': unknown}
    expected = {at for at, session in minute_status.items() if session in OPEN_SESSIONS}
    if not expected:
        return {**result, 'status': 'unavailable', 'reason': 'NO_EXECUTABLE_SESSION'}
    client = get_clickhouse_client()
    bars = list(client.query("""
        SELECT toUnixTimestamp(ts) AS timestamp, open, high, low, close, volume, trade_count,
               toUnixTimestamp64Milli(observed_at) AS observed_at_ms,
               toUnixTimestamp64Milli(received_at) AS received_at_ms, version
        FROM equity_market.market_klines_1m
        WHERE instrument_id = {baseline:String} AND is_closed = 1
          AND toUnixTimestamp(ts) >= {start:Int64} AND toUnixTimestamp(ts)+60 <= {end:Int64}
          AND toUnixTimestamp64Milli(received_at) <= {as_of:Int64}*1000
          AND toUnixTimestamp64Milli(observed_at) <= {as_of:Int64}*1000
        ORDER BY ts, version DESC LIMIT 1 BY ts
    """, parameters={**params, 'baseline': baseline['instrument_id']}).named_results())
    bars = [dict(row, session_status=minute_status[row['timestamp']]) for row in bars if row['timestamp'] in expected]
    missing = expected - {row['timestamp'] for row in bars}
    if missing:
        return {**result, 'status': 'unavailable', 'reason': 'CLOSED_MINUTE_HISTORY_INCOMPLETE',
                'expected_minutes': len(expected), 'missing_minutes': len(missing)}
    verify_minutes(bars, allow_session_gaps=True)
    if baseline['quote_currency'] != instrument['quote_currency']:
        converted, quote_conversion = _replay_quote_conversion(
            connection, bars, baseline['quote_currency'], instrument['quote_currency'])
        if converted is None:
            return {**result, 'status': 'unavailable', 'reason': 'EQUITY_REPLAY_QUOTE_FX_UNAVAILABLE',
                    'timestamp': quote_conversion}
        result.update(baseline_bars=bars, quote_conversion=quote_conversion)
        bars = converted
    quotes = client.query("""
        SELECT best_bid_avg AS bid, best_ask_avg AS ask, sample_count,
               toUnixTimestamp64Milli(observed_at) AS observed_at_ms,
               greatest(toUnixTimestamp64Milli(ts), toUnixTimestamp64Milli(observed_at),
                        toUnixTimestamp64Milli(received_at)) AS available_ms
        FROM equity_market.market_orderbook_1m
        WHERE instrument_id = {instrument:String}
          AND toUnixTimestamp(ts) >= {start:Int64}-60 AND toUnixTimestamp(ts) <= {end:Int64}
          AND sample_count > 0 AND isFinite(best_bid_avg) AND isFinite(best_ask_avg)
          AND best_bid_avg > 0 AND best_ask_avg >= best_bid_avg
        ORDER BY available_ms, version
    """, parameters=params).named_results()
    boundaries = sorted({bar['timestamp'] + offset for bar in bars for offset in (0, 60)})
    quote_rows = iter(quotes)
    next_quote = next(quote_rows, None)
    last_quote = None
    half_spreads = {}
    spread_observations = {}
    for at in boundaries:
        while next_quote is not None and next_quote['available_ms'] <= at * 1000:
            if last_quote is None or next_quote['observed_at_ms'] >= last_quote['observed_at_ms']:
                last_quote = next_quote
            next_quote = next(quote_rows, None)
        if last_quote is not None and (at - 60) * 1000 < last_quote['observed_at_ms']:
            spread = (last_quote['ask'] - last_quote['bid']) / 2
            if math.isfinite(spread):
                half_spreads[at] = spread
                spread_observations[at] = dict(last_quote)
    settlements, funding = {}, {'status': 'NOT_APPLICABLE'}
    if instrument['instrument_type'] == 'PERPETUAL':
        same_product = baseline['instrument_id'] == instrument['instrument_id']
        try:
            settlements, funding = observed_equity_settlements(
                instrument, start, end, as_of, bars, same_product=same_product)
        except ValueError as error:
            return {**result, 'status': 'unavailable', 'reason': str(error)}
        needs_complete_history = not settlements or (not same_product and instrument['venue'] == 'binance')
        if needs_complete_history and funding['status'] != 'OFFICIAL_SETTLEMENT_HISTORY':
            return {**result, 'status': 'unavailable', 'reason': 'OFFICIAL_SETTLEMENT_COVERAGE_UNAVAILABLE',
                    'funding_coverage': funding}
    return {**result, 'status': 'available', 'bars': bars, 'expected_minutes': len(expected),
            'settlements': settlements, 'funding_coverage': funding,
            'nontrading_minutes': len(minute_status) - len(expected), 'half_spreads': half_spreads,
            'spread_missing_boundaries': len(boundaries) - len(half_spreads),
            'spread_observations': spread_observations,
            'session_evidence_hash': digest([dict(row) for row in sessions])}


def observed_equity_settlements(instrument, start, end, as_of, bars, *, same_product=True):
    from services.trading_plans.equity_shadow import funding_window_keys

    prices = {row['timestamp']: row['open'] for row in bars}
    params = {'instrument': instrument['instrument_id'], 'start': start, 'end': end, 'as_of': as_of}
    client = get_clickhouse_client()
    rows = list(client.query("""
        SELECT toUnixTimestamp(ts) AS settlement_at, toUnixTimestamp64Milli(ts) AS settlement_at_ms,
               funding_rate AS rate, rate_type, settlement_mark_price,
               toUnixTimestamp64Milli(received_at) AS received_at_ms, version
        FROM equity_market.market_funding_history
        WHERE instrument_id = {instrument:String}
          AND ts > fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64})
          AND toUnixTimestamp64Milli(received_at) <= {as_of:Int64}*1000
        ORDER BY ts, rate_type, received_at DESC, version DESC LIMIT 1 BY ts, rate_type
    """, parameters=params).named_results())
    windows = []
    expected = None
    if instrument['venue'] == 'binance':
        windows = list(client.query("""
            SELECT toUnixTimestamp64Milli(starts_at) AS start_ms,
                   toUnixTimestamp64Milli(ends_at) AS end_ms, event_keys, response_hash,
                   toUnixTimestamp64Milli(received_at) AS received_at_ms
            FROM equity_market.market_funding_windows
            WHERE instrument_id = {instrument:String}
              AND starts_at < fromUnixTimestamp({end:Int64}) AND ends_at > fromUnixTimestamp({start:Int64})
              AND received_at >= ends_at AND toUnixTimestamp64Milli(received_at) <= {as_of:Int64}*1000
            ORDER BY starts_at, ends_at, received_at DESC, response_hash DESC LIMIT 1 BY starts_at, ends_at
        """, parameters=params).named_results())
        # The Shadow helper covers its final millisecond inclusively. Replay ends just before end.
        expected = funding_window_keys(windows, start, Decimal(end) - Decimal('0.001'))
    by_timestamp = {}
    native = EquityRepository() if not same_product else None
    for row in rows:
        at = row['settlement_at']
        rate = row['rate']
        if at not in prices or row['settlement_at_ms'] != at * 1000 or not math.isfinite(rate):
            raise ValueError('SETTLEMENT_EXECUTABLE_MARK_UNAVAILABLE')
        mark = row['settlement_mark_price']
        official = row['rate_type'] in ('Regular', 'Special') and mark is not None and math.isfinite(mark) and mark > 0
        if not official:
            if native is None:
                mark = prices[at]
            else:
                observation = native.latest('market_asset_metrics', instrument['instrument_id'], at)
                mark = observation.get('mark_price') if observation and 0 <= at - observation['observed_at'] <= 60 else None
            if mark is None or not math.isfinite(mark) or mark <= 0:
                raise ValueError('SETTLEMENT_EXECUTABLE_MARK_UNAVAILABLE')
        event = {**row, 'reference_price': mark, 'official_mark': official}
        by_timestamp.setdefault(at, []).append(event)
    actual = {(row['settlement_at_ms'], row['rate_type']) for row in rows}
    confirmed = expected is not None and actual == expected and all(
        event['official_mark'] for events in by_timestamp.values() for event in events)
    settlements = {}
    proxy = 'minute_open_proxy' if same_product else 'observed_native_mark'
    for at, events in by_timestamp.items():
        reference = Decimal(str(events[0]['reference_price']))
        rate = sum(Decimal(str(event['reference_price'])) * Decimal(str(event['rate'])) for event in events) / reference
        settlements[at] = {'reference_price': str(reference), 'rate': str(rate), 'events': events,
                           'source': (f"{instrument['venue']}:official_funding_mark" if all(
                               event['official_mark'] for event in events)
                               else f"{instrument['venue']}:settlement_history_with_{proxy}")}
    coverage = {'status': 'OFFICIAL_SETTLEMENT_HISTORY' if confirmed else 'OBSERVED_RATES_COVERAGE_UNVERIFIED',
                'start': start, 'end': end, 'as_of': as_of, 'quote_currency': instrument['quote_currency'],
                'windows': windows, 'expected_events': len(expected) if expected is not None else None,
                'observed_events': len(rows)}
    return settlements, coverage


def _factor_rows(connection, request):
    rows = []
    for combo in request.factor_combinations:
        width = TIMEFRAMES[combo.period]
        source_rows = connection.execute(text("""
            SELECT DISTINCT ON (factor_name,timestamp) id,exchange,symbol,period,factor_name,factor_category,timestamp,
                   value,historical_value,available_at,availability_basis,created_at
            FROM factor_values WHERE exchange IN ('binance','hyperliquid') AND symbol=:symbol AND period=:period
              AND factor_name=ANY(:names) AND timestamp>=:start AND timestamp<:end
            AND (value IS NOT NULL OR historical_value IS NOT NULL)
            ORDER BY factor_name,timestamp, CASE WHEN historical_value IS NOT NULL AND available_at IS NOT NULL
                THEN available_at ELSE EXTRACT(EPOCH FROM created_at AT TIME ZONE 'UTC') END, id DESC
        """), {'source': request.market_source, 'symbol': request.symbol, 'period': combo.period,
               'names': combo.factors, 'start': (request.start // width - 1) * width,
               'end': request.end}).mappings()
        for index, row in enumerate(source_rows):
            if index % 1000 == 0:
                check_budget()
            reconstructed = row['historical_value'] is not None and row['available_at'] is not None
            value = row['historical_value'] if reconstructed else row['value']
            recorded = row['created_at']
            if reconstructed:
                available = int(row['available_at'])
            elif recorded is not None:
                available = int(recorded.replace(tzinfo=recorded.tzinfo or timezone.utc).timestamp())
            else:
                continue
            opened = int(row['timestamp'])
            available = max(opened + width, available)
            if available > request.end:
                continue
            rows.append({'id': row['id'], 'exchange': row['exchange'], 'symbol': row['symbol'],
                         'period': row['period'], 'factor_name': row['factor_name'],
                         'factor_category': row['factor_category'], 'timestamp': opened,
                         'value': float(value) if value is not None and math.isfinite(float(value)) else None,
                         'observed_value': float(row['value']) if row['value'] is not None and math.isfinite(float(row['value'])) else None,
                         'available_at': available,
                         'availability_basis': row['availability_basis'] or ('RECONSTRUCTED_CLOSED_BAR' if reconstructed else 'OBSERVED_DATABASE_WRITE'),
                         'created_at': recorded.isoformat() if recorded else None})
    return sorted(rows, key=lambda row: (row['period'],row['factor_name'],row['timestamp'],row['id']))


def factor_coverage(request, rows, maximum_missing_rate):
    known = {(row['period'],row['factor_name'],row['timestamp']): row for row in rows if row['value'] is not None}
    execution = TIMEFRAMES[request.matching_timeframe]
    first = (request.start + execution - 1) // execution * execution
    groups = []
    for combo in request.factor_combinations:
        width = TIMEFRAMES[combo.period]
        expected = {at // width * width - width for at in range(first, request.end, execution)}
        for name in combo.factors:
            if name.startswith('NEWS_'):
                continue
            missing = 0
            for opened in expected:
                row = known.get((combo.period,name,opened))
                first_use = max(first, (opened + width + execution - 1) // execution * execution)
                missing += row is None or row['available_at'] > first_use
            count = len(expected)
            rate = missing / count if count else 1.
            groups.append({'period':combo.period,'factor_name':name,'expected_buckets':count,
                           'missing_buckets':missing,'missing_rate':rate,
                           'accepted':bool(count and missing < count and rate <= maximum_missing_rate)})
    return {'status': 'INCOMPLETE' if any(not group['accepted'] for group in groups) else
            'PARTIAL' if any(group['missing_buckets'] for group in groups) else 'COMPLETE',
            'groups':groups,'maximum_missing_rate':maximum_missing_rate,
            'threshold_source':'FROZEN_ACCOUNT_CONFIGURATION'}


def freeze_research_dataset(connection, request, snapshot, store=None):
    store = store or ArtifactStore()
    repository = MarketDataRepository(source=request.market_source)
    warmup = min(60 * 86400, max(TIMEFRAMES[period] for period in request.factor_periods) * 60)
    bars = repository.read_1m(request.symbol, max(0, request.start - warmup), request.end)
    verify_minutes(bars)
    if int(bars[0]['timestamp']) > request.start or int(bars[-1]['timestamp']) + 60 != request.end:
        raise ValueError('INCOMPLETE_MINUTE_HISTORY')
    bars = freeze_periods(repository, request, bars)
    rows = _factor_rows(connection, request)
    coverage = factor_coverage(request, rows, snapshot['effective_budget']['maximum_factor_missing_rate'])
    if coverage['status'] == 'INCOMPLETE' or not rows:
        raise ValueError('FACTOR_SNAPSHOT_INCOMPLETE')
    factors = {'source':'postgresql.factor_values','rows':rows,
               'factor_names':sorted({row['factor_name'] for row in rows}),
               'snapshot_hash':digest(rows),'coverage':coverage}
    funding, funding_status = _funding(connection, request)
    return freeze_dataset(store, request, bars, funding, factor_catalog=snapshot['factor_definitions'],
                          factor_snapshot=factors, funding_coverage={'status':funding_status},
                          configuration_snapshot={**snapshot,'factor_snapshot_hash':factors['snapshot_hash'],
                                                  'risk_policy_version':digest(snapshot['trader_risk_constraints'])})
