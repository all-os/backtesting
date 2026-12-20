PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE engine_architecture_summary (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  source_sha256 TEXT NOT NULL,
  summary TEXT NOT NULL,
  analyzed_at INTEGER NOT NULL
);

PRAGMA user_version = 6;
COMMIT;
