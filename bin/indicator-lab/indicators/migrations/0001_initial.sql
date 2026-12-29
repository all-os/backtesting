CREATE TABLE indicators.catalog (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
    description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2_000),
    contract_ts TEXT NOT NULL CHECK (char_length(contract_ts) BETWEEN 1 AND 200_000),
    source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    contract_schema_version SMALLINT NOT NULL DEFAULT 1 CHECK (contract_schema_version = 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX indicators_name_unique_ci
    ON indicators.catalog (lower(btrim(name)));

CREATE UNIQUE INDEX indicators_source_sha256_unique
    ON indicators.catalog (source_sha256);

CREATE INDEX indicators_catalog_created_at_idx
    ON indicators.catalog (created_at DESC, id);
