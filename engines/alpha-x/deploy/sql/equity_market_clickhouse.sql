-- US_EQUITY is an additional logical database on the same server.
-- No existing Crypto table is copied, renamed, or rewritten.
CREATE DATABASE IF NOT EXISTS equity_market;

CREATE TABLE IF NOT EXISTS equity_market.market_klines_1m
(
    instrument_id String,
    ts DateTime64(3, 'UTC'),
    open Float64, high Float64, low Float64, close Float64,
    volume Nullable(Float64),
    quote_volume Nullable(Float64),
    trade_count Nullable(UInt64),
    is_closed UInt8,
    session_status LowCardinality(Nullable(String)),
    observed_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, ts, received_at);

CREATE TABLE IF NOT EXISTS equity_market.market_flow_1m
(
    instrument_id String,
    ts DateTime64(3, 'UTC'),
    taker_buy_volume Nullable(Float64),
    taker_sell_volume Nullable(Float64),
    taker_buy_notional Nullable(Float64),
    taker_sell_notional Nullable(Float64),
    cvd_delta Nullable(Float64),
    buy_trade_count Nullable(UInt64),
    sell_trade_count Nullable(UInt64),
    observed_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, ts);

CREATE TABLE IF NOT EXISTS equity_market.market_orderbook_1m
(
    instrument_id String,
    ts DateTime64(3, 'UTC'),
    best_bid_avg Nullable(Float64), best_ask_avg Nullable(Float64),
    spread_avg Nullable(Float64), spread_max Nullable(Float64),
    bid_depth_avg Nullable(Float64), ask_depth_avg Nullable(Float64),
    imbalance_avg Nullable(Float64), imbalance_max Nullable(Float64),
    imbalance_min Nullable(Float64),
    sample_count UInt32,
    observed_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, ts);

CREATE TABLE IF NOT EXISTS equity_market.market_asset_metrics
(
    instrument_id String,
    ts DateTime64(3, 'UTC'),
    open_interest Nullable(Float64),
    funding_rate Nullable(Float64),
    mark_price Nullable(Float64),
    oracle_price Nullable(Float64),
    observed_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, ts);

CREATE TABLE IF NOT EXISTS equity_market.market_basis_1m
(
    instrument_id String,
    reference_instrument_id String,
    reference_kind LowCardinality(String) DEFAULT 'LEGACY_STOCK',
    reference_price Nullable(Float64),
    reference_quote_currency Nullable(String),
    reference_quote_to_usd Nullable(Float64),
    ts DateTime64(3, 'UTC'),
    product_price Nullable(Float64),
    stock_price_usd Nullable(Float64),
    quote_to_usd Nullable(Float64),
    token_ratio Nullable(Float64),
    contract_multiplier Nullable(Float64),
    basis Nullable(Float64),
    product_observed_at Nullable(DateTime64(3, 'UTC')),
    reference_observed_at Nullable(DateTime64(3, 'UTC')),
    ratio_effective_at Nullable(DateTime64(3, 'UTC')),
    fx_observed_at Nullable(DateTime64(3, 'UTC')),
    reference_session LowCardinality(Nullable(String)),
    status LowCardinality(String),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, reference_instrument_id, ts);

ALTER TABLE equity_market.market_basis_1m ADD COLUMN IF NOT EXISTS reference_kind LowCardinality(String) DEFAULT 'LEGACY_STOCK';
ALTER TABLE equity_market.market_basis_1m ADD COLUMN IF NOT EXISTS reference_price Nullable(Float64);
ALTER TABLE equity_market.market_basis_1m ADD COLUMN IF NOT EXISTS reference_quote_currency Nullable(String);
ALTER TABLE equity_market.market_basis_1m ADD COLUMN IF NOT EXISTS reference_quote_to_usd Nullable(Float64);

CREATE TABLE IF NOT EXISTS equity_market.market_funding_history
(
    instrument_id String,
    ts DateTime64(3, 'UTC'),
    funding_rate Float64,
    rate_type LowCardinality(String),
    premium Nullable(Float64),
    settlement_mark_price Nullable(Float64),
    received_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (instrument_id, ts, rate_type, received_at);

ALTER TABLE equity_market.market_funding_history ADD COLUMN IF NOT EXISTS settlement_mark_price Nullable(Float64) AFTER premium;


-- A successful, non-truncated official history response is evidence of the
-- queried range, not proof that later corrections or other venues are covered.
CREATE TABLE IF NOT EXISTS equity_market.market_funding_windows
(
    instrument_id String,
    starts_at DateTime64(3, 'UTC'),
    ends_at DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    event_keys Array(String),
    response_hash String
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(received_at)
ORDER BY (instrument_id, starts_at, ends_at, received_at);
