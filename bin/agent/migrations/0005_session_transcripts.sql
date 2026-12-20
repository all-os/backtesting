PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

ALTER TABLE agent_sessions
  ADD COLUMN transcript_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_sessions
  ADD COLUMN closed_at INTEGER;

UPDATE agent_sessions
SET closed_at = updated_at
WHERE session_order <> (
  SELECT MAX(session_order) FROM agent_sessions
);

PRAGMA user_version = 5;
COMMIT;
