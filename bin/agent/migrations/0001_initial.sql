PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL
    CHECK (length(request_sha256) = 64 AND request_sha256 NOT GLOB '*[^a-f0-9]*'),
  protocol_version TEXT NOT NULL,
  operation_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'queued',
      'running',
      'awaiting_user',
      'completed',
      'failed',
      'cancelled',
      'expired'
    )
  ),
  stage TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  deadline_at INTEGER NOT NULL,
  last_progress_at INTEGER NOT NULL,
  provider_profile TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  provider_contract_version TEXT NOT NULL,
  engine_contract_version TEXT NOT NULL,
  result_ref TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (session_id, request_id)
);

CREATE INDEX operations_retention_idx ON operations(updated_at);
CREATE INDEX operations_status_idx ON operations(status, deadline_at);

CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('editor.apply', 'backtest.activate')),
  proposal_id TEXT NOT NULL,
  proposal_sha256 TEXT NOT NULL
    CHECK (length(proposal_sha256) = 64 AND proposal_sha256 NOT GLOB '*[^a-f0-9]*'),
  base_revision TEXT NOT NULL
    CHECK (length(base_revision) = 64 AND base_revision NOT GLOB '*[^a-f0-9]*'),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'recorded', 'rejected', 'expired', 'invalidated', 'consumed')
  ),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE INDEX approvals_expiration_idx ON approvals(status, expires_at);
CREATE INDEX approvals_operation_idx ON approvals(operation_id, created_at);

CREATE TABLE knowledge_documents (
  rowid INTEGER PRIMARY KEY,
  document_id TEXT NOT NULL UNIQUE,
  canonical_path TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_sha256 TEXT NOT NULL
    CHECK (length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^a-f0-9]*'),
  engine_revision TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  indexed_at INTEGER NOT NULL,
  UNIQUE (canonical_path, source_sha256)
);

CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  title,
  body,
  content='knowledge_documents',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER knowledge_documents_ai AFTER INSERT ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(rowid, title, body)
  VALUES (new.rowid, new.title, new.body);
END;

CREATE TRIGGER knowledge_documents_ad AFTER DELETE ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body)
  VALUES ('delete', old.rowid, old.title, old.body);
END;

CREATE TRIGGER knowledge_documents_au AFTER UPDATE ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body)
  VALUES ('delete', old.rowid, old.title, old.body);
  INSERT INTO knowledge_fts(rowid, title, body)
  VALUES (new.rowid, new.title, new.body);
END;

CREATE TABLE knowledge_edges (
  edge_id INTEGER PRIMARY KEY,
  from_document_id TEXT NOT NULL
    REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  to_document_id TEXT NOT NULL
    REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  UNIQUE (from_document_id, relation, to_document_id)
);

CREATE INDEX knowledge_edges_from_idx
  ON knowledge_edges(from_document_id, relation);
CREATE INDEX knowledge_edges_to_idx
  ON knowledge_edges(to_document_id, relation);

PRAGMA user_version = 1;
COMMIT;
