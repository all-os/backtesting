PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE agent_sessions (
  session_order INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO agent_sessions (session_id, created_at, updated_at)
SELECT session_id, MIN(created_at), MAX(updated_at)
FROM operations
GROUP BY session_id
ORDER BY MIN(created_at), session_id;

DELETE FROM operations
WHERE session_id IN (
  SELECT session_id
  FROM agent_sessions
  ORDER BY session_order DESC
  LIMIT -1 OFFSET 100
);

DELETE FROM agent_sessions
WHERE session_order NOT IN (
  SELECT session_order
  FROM agent_sessions
  ORDER BY session_order DESC
  LIMIT 100
);

PRAGMA user_version = 4;
COMMIT;
