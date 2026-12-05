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

COMMIT;
