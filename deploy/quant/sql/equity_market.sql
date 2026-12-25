-- Apply to the existing PostgreSQL database before releasing multi-market readers.
BEGIN;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS market_type text NOT NULL DEFAULT 'CRYPTO'
    CHECK (market_type IN ('CRYPTO', 'US_EQUITY'));

CREATE TABLE IF NOT EXISTS quant_market_instruments (
    instrument_id text PRIMARY KEY,
    market_type text NOT NULL CHECK (market_type IN ('CRYPTO', 'US_EQUITY')),
    venue text NOT NULL,
    instrument_type text NOT NULL CHECK (instrument_type IN ('SPOT', 'TOKENIZED_EQUITY', 'PERPETUAL', 'EQUITY_REFERENCE')),
    venue_symbol text NOT NULL,
    venue_asset_id text,
    dex text,
    underlying_id text,
    quote_currency text,
    contract_multiplier numeric CHECK (contract_multiplier > 0),
    token_ratio numeric CHECK (token_ratio > 0),
    effective_at bigint,
    observed_at bigint NOT NULL,
    received_at bigint NOT NULL,
    data_status text NOT NULL DEFAULT 'unavailable' CHECK (data_status IN ('available', 'unavailable')),
    execution_status text NOT NULL DEFAULT 'not_configured' CHECK (execution_status IN ('unavailable', 'not_configured', 'available')),
    venue_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (market_type, venue, instrument_type, venue_symbol),
    CHECK (instrument_type <> 'EQUITY_REFERENCE' OR execution_status = 'unavailable')
);

-- UTC intervals are imported from a verified venue calendar or status feed.
-- Each underlying reference, token and perpetual has its own instrument timeline.
CREATE TABLE IF NOT EXISTS quant_market_sessions (
    instrument_id text NOT NULL REFERENCES quant_market_instruments(instrument_id),
    starts_at bigint NOT NULL,
    ends_at bigint,
    trade_date date NOT NULL,
    session_status text NOT NULL CHECK (session_status IN
        ('OVERNIGHT','PRE_MARKET','REGULAR','POST_MARKET','MAINTENANCE','WEEKEND','HOLIDAY','HALTED','NO_TRADING')),
    source text NOT NULL,
    observed_at bigint NOT NULL,
    received_at bigint NOT NULL,
    PRIMARY KEY (instrument_id, starts_at, session_status, received_at),
    CHECK ((ends_at IS NULL AND session_status = 'HALTED') OR
           (ends_at IS NOT NULL AND ends_at > starts_at))
);
ALTER TABLE quant_market_sessions DROP CONSTRAINT IF EXISTS quant_market_sessions_session_status_check;
ALTER TABLE quant_market_sessions ADD CONSTRAINT quant_market_sessions_session_status_check CHECK
    (session_status IN ('OVERNIGHT','PRE_MARKET','REGULAR','POST_MARKET','MAINTENANCE','WEEKEND','HOLIDAY','HALTED','NO_TRADING','CONTINUOUS'));
CREATE INDEX IF NOT EXISTS quant_market_sessions_lookup
    ON quant_market_sessions(instrument_id, starts_at DESC, ends_at);

CREATE TABLE IF NOT EXISTS quant_equity_token_ratios (
    instrument_id text NOT NULL REFERENCES quant_market_instruments(instrument_id),
    effective_at bigint NOT NULL,
    token_ratio numeric NOT NULL CHECK (token_ratio > 0),
    observed_at bigint NOT NULL,
    received_at bigint NOT NULL,
    source text NOT NULL,
    PRIMARY KEY (instrument_id, effective_at, received_at)
);
CREATE TABLE IF NOT EXISTS quant_equity_quote_fx (
    currency text NOT NULL,
    observed_at bigint NOT NULL,
    received_at bigint NOT NULL,
    quote_to_usd numeric NOT NULL CHECK (quote_to_usd > 0),
    source text NOT NULL,
    PRIMARY KEY (currency, observed_at, received_at, source)
);
-- New market rows share the existing account ledger; legacy Crypto rows stay untouched.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS ledger_currency text;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS instrument_id text REFERENCES quant_market_instruments(instrument_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS instrument_id text REFERENCES quant_market_instruments(instrument_id);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS instrument_id text REFERENCES quant_market_instruments(instrument_id);

-- Market-specific jobs use the same collection writer and worker, without
-- reusing legacy Crypto symbol-only queues or adding another process.
CREATE TABLE IF NOT EXISTS quant_equity_backfill_tasks (
    id bigserial PRIMARY KEY,
    instrument_id text NOT NULL REFERENCES quant_market_instruments(instrument_id),
    start_at bigint NOT NULL,
    end_at bigint NOT NULL CHECK (end_at > start_at),
    next_at bigint NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','partial','failed')),
    bars_observed integer NOT NULL DEFAULT 0,
    error_message text,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS quant_equity_backfill_active
    ON quant_equity_backfill_tasks(instrument_id) WHERE status IN ('pending','running');
-- The legacy plan has mandatory Crypto thesis/match references. An owner-requested
-- equity simulation has a real approval reference instead, never fabricated matches.
ALTER TABLE adaptive_trading_plans ADD COLUMN IF NOT EXISTS market_type text NOT NULL DEFAULT 'CRYPTO';
ALTER TABLE adaptive_trading_plans ADD COLUMN IF NOT EXISTS instrument_id text REFERENCES quant_market_instruments(instrument_id);
ALTER TABLE adaptive_trading_plans ADD COLUMN IF NOT EXISTS approval_review_id varchar(36);
ALTER TABLE adaptive_trading_plans ALTER COLUMN match_run_id DROP NOT NULL;
ALTER TABLE adaptive_trading_plans ALTER COLUMN thesis_id DROP NOT NULL;
ALTER TABLE adaptive_trading_plans DROP CONSTRAINT IF EXISTS adaptive_plan_market_scope;
ALTER TABLE adaptive_trading_plans ADD CONSTRAINT adaptive_plan_market_scope CHECK (
    (market_type='CRYPTO' AND match_run_id IS NOT NULL AND thesis_id IS NOT NULL)
    OR (market_type='US_EQUITY' AND execution_mode='SHADOW' AND instrument_id IS NOT NULL AND approval_review_id IS NOT NULL)
);
COMMIT;
