use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_initial.sql");
const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SEARCH_TERMS: usize = 12;

pub const MAX_TITLE_BYTES: usize = 256;
pub const MAX_CONTENT_BYTES: usize = 4096;
pub const MAX_MEMORIES_PER_OWNER: usize = 256;
pub const GLOBAL_MEMORY_OWNER_ID: &str = "global";

#[derive(Clone, Debug, Serialize)]
pub struct MemoryRecord {
    pub id: String,
    pub title: String,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone)]
pub struct MemoryStore {
    connection: Arc<Mutex<Connection>>,
    path: Arc<PathBuf>,
}

impl MemoryStore {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            let create_private_parent = !parent.exists();
            fs::create_dir_all(parent)?;
            if create_private_parent {
                set_private_directory_permissions(parent)?;
            }
        }
        if !path.exists() {
            create_private_file(path)?;
        }
        let connection = Connection::open(path)
            .with_context(|| format!("could not open memory database {}", path.display()))?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA foreign_keys=ON;
             PRAGMA secure_delete=ON;
             PRAGMA cache_size=-4096;",
        )?;
        migrate(&connection)?;
        connection.execute(
            "UPDATE agent_memories SET owner_id=?1 WHERE owner_id<>?1",
            [GLOBAL_MEMORY_OWNER_ID],
        )?;
        set_private_permissions(path)?;

        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
            path: Arc::new(path.to_path_buf()),
        })
    }

    pub fn create(&self, owner_id: &str, title: &str, content: &str) -> Result<MemoryRecord> {
        let title = normalize_field(title, MAX_TITLE_BYTES, "title")?;
        let content = normalize_field(content, MAX_CONTENT_BYTES, "content")?;
        let additional_bytes = (title.len() + content.len())
            .saturating_mul(3)
            .saturating_add(4096) as u64;
        let connection = self.lock()?;
        self.ensure_capacity(additional_bytes)?;

        let count: usize = connection.query_row(
            "SELECT count(*) FROM agent_memories WHERE owner_id=?1",
            [owner_id],
            |row| row.get(0),
        )?;
        if count >= MAX_MEMORIES_PER_OWNER {
            bail!("memory limit reached for this owner");
        }

        let id = Uuid::new_v4().to_string();
        let now = unix_now();
        connection.execute(
            "INSERT INTO agent_memories(memory_id, owner_id, title, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, owner_id, title, content, now],
        )?;
        Ok(MemoryRecord {
            id,
            title,
            content,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn list(&self, owner_id: &str) -> Result<Vec<MemoryRecord>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT memory_id, title, content, created_at, updated_at
             FROM agent_memories
             WHERE owner_id=?1
             ORDER BY updated_at DESC, memory_id
             LIMIT ?2",
        )?;
        let rows = statement.query_map(
            params![owner_id, MAX_MEMORIES_PER_OWNER as i64],
            read_memory,
        )?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .context("could not list memories")
    }

    pub fn update(
        &self,
        owner_id: &str,
        memory_id: &str,
        title: &str,
        content: &str,
    ) -> Result<Option<MemoryRecord>> {
        let title = normalize_field(title, MAX_TITLE_BYTES, "title")?;
        let content = normalize_field(content, MAX_CONTENT_BYTES, "content")?;
        let additional_bytes = (title.len() + content.len())
            .saturating_mul(3)
            .saturating_add(4096) as u64;
        let connection = self.lock()?;
        self.ensure_capacity(additional_bytes)?;
        let now = unix_now();
        let changed = connection.execute(
            "UPDATE agent_memories
             SET title=?1, content=?2, updated_at=?3
             WHERE memory_id=?4 AND owner_id=?5",
            params![title, content, now, memory_id, owner_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        connection.execute(
            "INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('optimize')",
            [],
        )?;
        read_by_id(&connection, owner_id, memory_id)
    }

    pub fn delete(&self, owner_id: &str, memory_id: &str) -> Result<bool> {
        let connection = self.lock()?;
        let deleted = connection.execute(
            "DELETE FROM agent_memories WHERE memory_id=?1 AND owner_id=?2",
            params![memory_id, owner_id],
        )? > 0;
        if deleted {
            connection.execute(
                "INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('optimize')",
                [],
            )?;
        }
        Ok(deleted)
    }

    pub fn search(
        &self,
        owner_id: &str,
        query: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<Vec<MemoryRecord>> {
        let terms: Vec<String> = query
            .split(|character: char| !character.is_alphanumeric() && character != '_')
            .filter(|term| term.chars().count() > 1)
            .take(MAX_SEARCH_TERMS)
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect();
        if terms.is_empty() || limit == 0 || max_bytes == 0 {
            return Ok(Vec::new());
        }

        let expression = terms.join(" OR ");
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT m.memory_id, m.title, m.content, m.created_at, m.updated_at
             FROM agent_memory_fts
             JOIN agent_memories m ON m.rowid=agent_memory_fts.rowid
             WHERE agent_memory_fts MATCH ?1 AND m.owner_id=?2
             ORDER BY bm25(agent_memory_fts), m.updated_at DESC
             LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![
                expression,
                owner_id,
                limit.min(MAX_MEMORIES_PER_OWNER) as i64
            ],
            read_memory,
        )?;

        let mut memories = Vec::new();
        let mut used_bytes = 0usize;
        for row in rows {
            let mut memory = row?;
            if contains_secret_marker(&memory.title) || contains_secret_marker(&memory.content) {
                continue;
            }
            let remaining = max_bytes.saturating_sub(used_bytes);
            if remaining == 0 {
                break;
            }
            memory.title = truncate_utf8(&memory.title, remaining);
            let remaining = remaining.saturating_sub(memory.title.len());
            memory.content = truncate_utf8(&memory.content, remaining);
            let size = memory.title.len().saturating_add(memory.content.len());
            if size == 0 {
                continue;
            }
            used_bytes = used_bytes.saturating_add(size);
            memories.push(memory);
        }
        Ok(memories)
    }

    pub fn clear_all(&self) -> Result<()> {
        let connection = self.lock()?;
        connection.execute("DELETE FROM agent_memories", [])?;
        connection.execute(
            "INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('optimize')",
            [],
        )?;
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| anyhow::anyhow!("memory database mutex poisoned"))
    }

    fn ensure_capacity(&self, additional_bytes: u64) -> Result<()> {
        let database_bytes = [
            self.path.as_ref().clone(),
            PathBuf::from(format!("{}-wal", self.path.display())),
            PathBuf::from(format!("{}-shm", self.path.display())),
        ]
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .sum::<u64>();
        if database_bytes.saturating_add(additional_bytes) > MAX_DATABASE_BYTES {
            bail!("memory database has reached its configured size limit");
        }
        Ok(())
    }
}

fn migrate(connection: &Connection) -> Result<()> {
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 1 {
        bail!("memory database schema version {version} is newer than this binary");
    }
    if version == 0 {
        connection.execute_batch(INITIAL_MIGRATION)?;
    }
    Ok(())
}

fn read_memory(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryRecord> {
    Ok(MemoryRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

fn read_by_id(
    connection: &Connection,
    owner_id: &str,
    memory_id: &str,
) -> Result<Option<MemoryRecord>> {
    connection
        .query_row(
            "SELECT memory_id, title, content, created_at, updated_at
             FROM agent_memories WHERE owner_id=?1 AND memory_id=?2",
            params![owner_id, memory_id],
            read_memory,
        )
        .optional()
        .context("could not read memory")
}

fn normalize_field(value: &str, max_bytes: usize, name: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        bail!("memory {name} cannot be empty");
    }
    if value.len() > max_bytes {
        bail!("memory {name} exceeds {max_bytes} bytes");
    }
    Ok(value.to_owned())
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    let mut end = value.len().min(max_bytes);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

fn contains_secret_marker(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        "sk-or-v1-",
        "sk_live_",
        "ghp_",
        "github_pat_",
        "xoxb-",
        "-----begin private key-----",
        "bearer ",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn create_private_file(path: &Path) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?;
    Ok(())
}

fn set_private_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn set_private_directory_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_store() -> (MemoryStore, PathBuf) {
        let path = std::env::temp_dir().join(format!("agent-memory-{}.db", Uuid::new_v4()));
        (MemoryStore::open(&path).unwrap(), path)
    }

    #[test]
    fn searches_memories_and_scopes_results_to_owner() {
        let (store, path) = test_store();
        store
            .create(
                "owner-a",
                "Indicator convention",
                "Use a 14 period RSI and avoid lookahead.",
            )
            .unwrap();
        store
            .create(
                "owner-b",
                "Unrelated",
                "Use an EMA for this separate project.",
            )
            .unwrap();

        let results = store.search("owner-a", "RSI lookahead", 4, 4096).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Indicator convention");
        assert!(
            store
                .search("owner-b", "RSI lookahead", 4, 4096)
                .unwrap()
                .is_empty()
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn update_and_delete_keep_the_fts_index_in_sync() {
        let (store, path) = test_store();
        let memory = store
            .create("owner", "Old title", "Remember the old vocabulary.")
            .unwrap();
        store
            .update(
                "owner",
                &memory.id,
                "New title",
                "Use Wilder smoothing for RSI.",
            )
            .unwrap();
        assert!(
            store
                .search("owner", "Wilder smoothing", 4, 4096)
                .unwrap()
                .len()
                == 1
        );
        assert!(
            store
                .search("owner", "old vocabulary", 4, 4096)
                .unwrap()
                .is_empty()
        );
        assert!(store.delete("owner", &memory.id).unwrap());
        assert!(
            store
                .search("owner", "Wilder smoothing", 4, 4096)
                .unwrap()
                .is_empty()
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn reopening_consolidates_legacy_memory_owners_globally() {
        let (store, path) = test_store();
        store
            .create("old-session-a", "Preference A", "Use a 14 period RSI.")
            .unwrap();
        store
            .create("old-session-b", "Preference B", "Prefer Wilder smoothing.")
            .unwrap();
        drop(store);

        let store = MemoryStore::open(&path).unwrap();
        let memories = store.list(GLOBAL_MEMORY_OWNER_ID).unwrap();
        assert_eq!(memories.len(), 2);
        assert!(store.list("old-session-a").unwrap().is_empty());

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn clear_all_removes_memories_from_the_database() {
        let (store, path) = test_store();
        store
            .create("owner", "Title", "A stored preference.")
            .unwrap();
        store.clear_all().unwrap();
        assert!(store.list("owner").unwrap().is_empty());
        assert!(
            store
                .search("owner", "stored preference", 4, 4096)
                .unwrap()
                .is_empty()
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }
}
