-- Canonical market history. Apply explicitly; no legacy tables are dropped.
CREATE TABLE IF NOT EXISTS decision_context_snapshots (
 snapshot_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (snapshot_id, ts) TTL ts + INTERVAL 90 DAY;

CREATE TABLE IF NOT EXISTS agent_llm_traces (
 run_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 snapshot_id String DEFAULT '', payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (run_id, ts) TTL ts + INTERVAL 60 DAY;

CREATE TABLE IF NOT EXISTS market_klines_1m
(
    source LowCardinality(String) DEFAULT 'hyperliquid',
    symbol LowCardinality(String),

    ts DateTime64(3, 'UTC'),

    open Float64,
    high Float64,
    low Float64,
    close Float64,

    volume Float64,
    quote_volume Float64 DEFAULT 0,

    trade_count UInt64 DEFAULT 0,

    is_closed UInt8 DEFAULT 1,

    version UInt64,
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (source, symbol, ts);

CREATE TABLE IF NOT EXISTS market_flow_1m
(
    source LowCardinality(String) DEFAULT 'hyperliquid',
    symbol LowCardinality(String),
    ts DateTime64(3, 'UTC'),

    taker_buy_volume Float64,
    taker_sell_volume Float64,

    taker_buy_notional Float64,
    taker_sell_notional Float64,

    cvd_delta Float64,

    buy_trade_count Nullable(UInt64),
    sell_trade_count Nullable(UInt64),

    version UInt64,
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (source, symbol, ts);

CREATE TABLE IF NOT EXISTS market_asset_metrics
(
    source LowCardinality(String) DEFAULT 'hyperliquid',
    symbol LowCardinality(String),
    ts DateTime64(3, 'UTC'),

    open_interest Nullable(Float64),
    funding_rate Nullable(Float64),
    mark_price Nullable(Float64),
    oracle_price Nullable(Float64),

    version UInt64,
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (source, symbol, ts);

CREATE TABLE IF NOT EXISTS market_orderbook_1m
(
    source LowCardinality(String) DEFAULT 'hyperliquid',
    symbol LowCardinality(String),
    ts DateTime64(3, 'UTC'),

    best_bid_avg Float64,
    best_ask_avg Float64,
    spread_avg Float64,
    spread_max Float64,

    bid_depth_avg Float64,
    ask_depth_avg Float64,

    imbalance_avg Float64,
    imbalance_max Float64,
    imbalance_min Float64,

    sample_count UInt32,
    last_observed_at DateTime64(3, 'UTC') DEFAULT ts,

    version UInt64,
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(ts)
ORDER BY (source, symbol, ts);

CREATE TABLE IF NOT EXISTS market_news (
 news_id String, event_time DateTime64(3, 'UTC'), published_at DateTime64(3, 'UTC'),
 source LowCardinality(String), url String, url_hash String, title String, content String,
 symbols Array(String), categories Array(String), sentiment_score Nullable(Float64), impact_level String,
 ai_summary String DEFAULT '', sentiment_source String DEFAULT '',
 version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)), ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(published_at) ORDER BY url_hash;

CREATE TABLE IF NOT EXISTS agent_run_traces (
 run_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 snapshot_id String DEFAULT '', payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (run_id, ts) TTL ts + INTERVAL 60 DAY;

CREATE TABLE IF NOT EXISTS market_snapshots (
 snapshot_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
  payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (snapshot_id, ts) TTL ts + INTERVAL 90 DAY;

CREATE TABLE IF NOT EXISTS analysis_results (
 run_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 snapshot_id String DEFAULT '', payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (run_id, ts);

CREATE TABLE IF NOT EXISTS trade_decisions (
 run_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 snapshot_id String DEFAULT '', payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (run_id, ts);

CREATE TABLE IF NOT EXISTS trade_reflections (
 run_id String, account_id UInt64, symbol LowCardinality(String), ts DateTime64(3, 'UTC'),
 snapshot_id String DEFAULT '', payload String, version UInt64 DEFAULT toUnixTimestamp64Milli(now64(3)),
 ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(ts) ORDER BY (run_id, ts);

-- Idempotent upgrades for deployments initialized before these optional fields.
ALTER TABLE market_orderbook_1m ADD COLUMN IF NOT EXISTS last_observed_at DateTime64(3, 'UTC') DEFAULT ts;
ALTER TABLE market_news ADD COLUMN IF NOT EXISTS ai_summary String DEFAULT '';
ALTER TABLE market_news ADD COLUMN IF NOT EXISTS sentiment_source String DEFAULT '';
ALTER TABLE market_asset_metrics MODIFY COLUMN open_interest Nullable(Float64);
ALTER TABLE market_asset_metrics MODIFY COLUMN funding_rate Nullable(Float64);
ALTER TABLE market_asset_metrics MODIFY COLUMN mark_price Nullable(Float64);
ALTER TABLE market_asset_metrics MODIFY COLUMN oracle_price Nullable(Float64);
ALTER TABLE agent_llm_traces MODIFY TTL ts + INTERVAL 60 DAY;
ALTER TABLE agent_run_traces MODIFY TTL ts + INTERVAL 60 DAY;
ALTER TABLE decision_context_snapshots MODIFY TTL ts + INTERVAL 90 DAY;
ALTER TABLE market_snapshots MODIFY TTL ts + INTERVAL 90 DAY;
