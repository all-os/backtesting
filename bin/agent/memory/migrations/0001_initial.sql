PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE agent_memories (
  rowid INTEGER PRIMARY KEY,
  memory_id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX agent_memories_owner_updated_idx
  ON agent_memories(owner_id, updated_at DESC);

CREATE VIRTUAL TABLE agent_memory_fts USING fts5(
  title,
  content,
  content='agent_memories',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER agent_memories_ai AFTER INSERT ON agent_memories BEGIN
  INSERT INTO agent_memory_fts(rowid, title, content)
  VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER agent_memories_ad AFTER DELETE ON agent_memories BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, content)
  VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER agent_memories_au AFTER UPDATE ON agent_memories BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, content)
  VALUES ('delete', old.rowid, old.title, old.content);
  INSERT INTO agent_memory_fts(rowid, title, content)
  VALUES (new.rowid, new.title, new.content);
END;

PRAGMA user_version = 1;
COMMIT;
