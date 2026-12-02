"""Freeze the selected account's causal historical research inputs."""
import math
from datetime import timezone

from sqlalchemy import text

from services.canonical_market.repository import MarketDataRepository
from services.evidence_hash import digest
from services.research_artifacts import ArtifactStore, freeze_dataset
from services.research_backtest import _funding
from services.research_budget import check_budget
from services.research_period_data import freeze_periods
from services.research_request import TIMEFRAMES
from services.strategy_backtester import verify_minutes


def _factor_rows(connection, request):
    rows = []
    for combo in request.factor_combinations:
        width = TIMEFRAMES[combo.period]
        source_rows = connection.execute(text("""
            SELECT id,exchange,symbol,period,factor_name,factor_category,timestamp,
                   value,historical_value,available_at,availability_basis,created_at
            FROM factor_values WHERE exchange=:source AND symbol=:symbol AND period=:period
              AND factor_name=ANY(:names) AND timestamp>=:start AND timestamp<:end
            ORDER BY factor_name,timestamp,id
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
