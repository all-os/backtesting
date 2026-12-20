PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE operation_results (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE,
  result_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

ALTER TABLE operations
  ADD COLUMN error_retryable INTEGER NOT NULL DEFAULT 0
    CHECK (error_retryable IN (0, 1));

CREATE TABLE remote_consents (
  workspace_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN ('user_message', 'source_code', 'market_data', 'results')
  ),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, provider_id, category)
);

CREATE INDEX operation_results_expiration_idx ON operation_results(expires_at);
CREATE UNIQUE INDEX approvals_operation_action_uq
  ON approvals(operation_id, action);
CREATE INDEX remote_consents_lookup_idx
  ON remote_consents(workspace_id, provider_id, enabled);

PRAGMA user_version = 2;
COMMIT;
