"""OpenMausBot Quant canonical market-state classification over closed 15-minute buckets."""
import math
import time

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import aggregate_minutes
from services.market_regime_classifier import classify_regime, default_regime_config
from services.market_snapshot_factors import REQUIRED_INDICATORS, finite, observed_seconds, snapshot_factors, valid_bar
from services.technical_indicators import calculate_indicators


def _classification_config(historical):
    config = default_regime_config()
    if historical:
        return config, {'config_source': 'schema_defaults'}
    fields = ', '.join(vars(config))
    with read_engine().connect() as connection:
        row = connection.execute(text(f'''
            SELECT id, {fields} FROM market_regime_configs WHERE is_default IS TRUE ORDER BY id LIMIT 1
        ''')).mappings().one_or_none()
    if row is None:
        return config, {'config_source': 'schema_defaults'}
    for field in vars(config):
        if row[field] is not None:
            setattr(config, field, row[field])
    return config, {'config_source': 'persisted_default', 'config_id': row['id']}


def market_regime(symbol, source, end_time=None, *, current_config=False):
    repository = MarketDataRepository(source=source)
    now = int(time.time())
    cutoff = min(end_time, now) if end_time is not None else now
    width = 900
    bucket = cutoff // width * width - width
    metadata = {'symbol': symbol, 'market': source, 'environment': 'mainnet',
                'timeframe': '15m', 'cutoff': cutoff, 'bucket_start': bucket}
    raw = repository.read_1m(symbol, bucket - 99 * width, bucket + width)
    bars = aggregate_minutes(raw, '15m', cutoff)
    timestamps = {bar['timestamp'] for bar in bars}
    if not all(bucket - i * width in timestamps for i in range(50)) or not all(valid_bar(bar) for bar in bars):
        return {**metadata, 'status': 'unavailable', 'reason': 'Incomplete closed-bucket OHLC history'}

    factors = snapshot_factors(bars, calculate_indicators(bars, list(REQUIRED_INDICATORS)))
    if not factors:
        return {**metadata, 'status': 'unavailable', 'reason': 'Invalid closed-bucket indicators'}

    rows = repository.recent_records('market_flow_1m', symbol, bucket, bucket + width, limit=60)
    incomplete = {**metadata, 'status': 'unavailable', 'reason': 'Incomplete closed-bucket flow or historical OI observations'}
    if len({int(observed_seconds(row['ts'])) // 60 for row in rows}) != 15 or not all(
        finite(row.get(key), nonnegative=True) for row in rows for key in ('taker_buy_notional', 'taker_sell_notional')
    ):
        return incomplete
    buy = sum(float(row['taker_buy_notional']) for row in rows)
    sell = sum(float(row['taker_sell_notional']) for row in rows)
    metrics = repository.recent_records('market_asset_metrics', symbol, cutoff - 3600, cutoff, limit=3600)
    before = [row for row in metrics if bucket - 180 <= observed_seconds(row['ts']) <= bucket]
    after = [row for row in metrics if bucket + width - 180 <= observed_seconds(row['ts']) <= bucket + width]
    if len({r.get('source') for r in before + after}) > 1:
        return {**incomplete, 'reason': 'Open interest switched venue across the observation window'}
    previous_oi = max(before, key=lambda row: observed_seconds(row['ts']), default={}).get('open_interest')
    current_oi = max(after, key=lambda row: observed_seconds(row['ts']), default={}).get('open_interest')
    if not (buy > 0 and sell > 0 and finite(previous_oi, positive=True) and finite(current_oi, nonnegative=True)):
        return incomplete

    inputs = {'cvd_ratio': (buy - sell) / (buy + sell), 'taker_log_ratio': math.log(buy / sell),
              'oi_delta': (float(current_oi) - float(previous_oi)) / float(previous_oi) * 100,
              'price_atr': factors['price_atr'], 'rsi': factors['rsi14'], 'price_range_atr': factors['price_range_atr']}
    if not all(finite(value) for value in inputs.values()):
        return {**metadata, 'status': 'unavailable', 'reason': 'Invalid market state inputs'}
    config, provenance = _classification_config(end_time is not None and not current_config)
    label, reason = classify_regime(**inputs, config=config)
    return {**metadata, **provenance, 'status': 'available', 'regime': label, 'reason': reason, 'inputs': inputs}
