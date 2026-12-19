PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE agent_memory_session_reviews (
  session_id TEXT PRIMARY KEY,
  transcript_hash TEXT NOT NULL,
  next_message_index INTEGER NOT NULL DEFAULT 0 CHECK (next_message_index >= 0),
  reviewed_at INTEGER NOT NULL
);

CREATE INDEX agent_memory_session_reviews_reviewed_idx
  ON agent_memory_session_reviews(reviewed_at DESC);

PRAGMA user_version = 3;
COMMIT;
