PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

DROP INDEX IF EXISTS remote_consents_lookup_idx;
DROP TABLE IF EXISTS remote_consents;

PRAGMA user_version = 3;
COMMIT;
