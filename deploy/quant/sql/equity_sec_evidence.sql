BEGIN;

CREATE TABLE IF NOT EXISTS quant_equity_sec_evidence (
    underlying_id text NOT NULL,
    evidence_key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('filing', 'fundamental')),
    accession text NOT NULL,
    published_at bigint NOT NULL,
    received_at bigint NOT NULL DEFAULT CEIL(EXTRACT(EPOCH FROM clock_timestamp()))::bigint,
    payload jsonb NOT NULL,
    PRIMARY KEY (underlying_id, evidence_key)
);

CREATE INDEX IF NOT EXISTS quant_equity_sec_evidence_time
    ON quant_equity_sec_evidence (underlying_id, published_at DESC, evidence_key);

CREATE TABLE IF NOT EXISTS quant_equity_issuer_classifications (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    underlying_id text NOT NULL,
    system text NOT NULL CHECK (system = 'SEC_SIC'),
    code text CHECK (code ~ '^[0-9]{4}$'),
    description text,
    cik text NOT NULL CHECK (cik ~ '^[0-9]{10}$'),
    source text NOT NULL,
    source_url text NOT NULL,
    received_at bigint NOT NULL DEFAULT CEIL(EXTRACT(EPOCH FROM clock_timestamp()))::bigint
);

CREATE INDEX IF NOT EXISTS quant_equity_issuer_classifications_time
    ON quant_equity_issuer_classifications (underlying_id, system, received_at DESC, observation_id DESC);

CREATE TABLE IF NOT EXISTS quant_equity_corporate_actions (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    underlying_id text NOT NULL,
    action_id text NOT NULL,
    evidence_key text NOT NULL,
    action_date date NOT NULL,
    received_at bigint NOT NULL DEFAULT CEIL(EXTRACT(EPOCH FROM clock_timestamp()))::bigint,
    payload jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS quant_equity_corporate_actions_time
    ON quant_equity_corporate_actions (underlying_id, action_id, received_at DESC, observation_id DESC);

CREATE TABLE IF NOT EXISTS quant_equity_corporate_action_collections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    underlying_id text NOT NULL,
    source text NOT NULL,
    source_url text NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    closed_through date,
    received_at bigint NOT NULL,
    action_count integer NOT NULL CHECK (action_count >= 0),
    CHECK (start_date <= end_date),
    CHECK (closed_through BETWEEN start_date AND end_date)
);

CREATE INDEX IF NOT EXISTS quant_equity_corporate_action_coverage
    ON quant_equity_corporate_action_collections (underlying_id, source, start_date, closed_through);

COMMIT;
