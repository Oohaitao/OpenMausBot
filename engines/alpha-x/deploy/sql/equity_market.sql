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
    UNIQUE (market_type, venue, instrument_type, venue_symbol),
    CHECK (instrument_type <> 'EQUITY_REFERENCE' OR execution_status = 'unavailable')
);
COMMIT;
