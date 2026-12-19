PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE agent_memory_embeddings (
  memory_id TEXT NOT NULL REFERENCES agent_memories(memory_id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  model_revision TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, model_id, model_revision)
);

CREATE INDEX agent_memory_embeddings_model_idx
  ON agent_memory_embeddings(model_id, model_revision, memory_id);

PRAGMA user_version = 2;
COMMIT;
