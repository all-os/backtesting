use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_initial.sql");
const EMBEDDINGS_MIGRATION: &str = include_str!("../migrations/0002_memory_embeddings.sql");
const SESSION_ANALYSIS_MIGRATION: &str = include_str!("../migrations/0003_session_analysis.sql");
const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SEARCH_TERMS: usize = 12;
const MAX_HYBRID_CANDIDATES: usize = 16;
const RRF_K: f64 = 60.0;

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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReviewProgress {
    pub transcript_hash: String,
    pub next_message_index: usize,
}

#[derive(Clone, Debug)]
pub struct EmbeddingVector {
    pub model_id: String,
    pub model_revision: String,
    pub values: Vec<f32>,
}

impl EmbeddingVector {
    pub fn dimensions(&self) -> usize {
        self.values.len()
    }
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
        self.create_with_embedding(owner_id, title, content, None)
    }

    pub fn create_with_embedding(
        &self,
        owner_id: &str,
        title: &str,
        content: &str,
        embedding: Option<&EmbeddingVector>,
    ) -> Result<MemoryRecord> {
        let title = normalize_field(title, MAX_TITLE_BYTES, "title")?;
        let content = normalize_field(content, MAX_CONTENT_BYTES, "content")?;
        if let Some(embedding) = embedding {
            validate_embedding(embedding)?;
        }
        let additional_bytes = (title.len() + content.len())
            .saturating_mul(3)
            .saturating_add(4096)
            .saturating_add(embedding.map_or(0, |value| value.values.len() * 4))
            as u64;
        let mut connection = self.lock()?;
        self.ensure_capacity(additional_bytes)?;

        let transaction = connection.transaction()?;
        let count: usize = transaction.query_row(
            "SELECT count(*) FROM agent_memories WHERE owner_id=?1",
            [owner_id],
            |row| row.get(0),
        )?;
        if count >= MAX_MEMORIES_PER_OWNER {
            bail!("memory limit reached for this owner");
        }

        let id = Uuid::new_v4().to_string();
        let now = unix_now();
        transaction.execute(
            "INSERT INTO agent_memories(memory_id, owner_id, title, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, owner_id, title, content, now],
        )?;
        if let Some(embedding) = embedding {
            insert_embedding(&transaction, &id, &title, &content, embedding, now)?;
        }
        transaction.commit()?;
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

    pub fn session_review_progress(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionReviewProgress>> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT transcript_hash, next_message_index
                 FROM agent_memory_session_reviews WHERE session_id=?1",
                [session_id],
                |row| {
                    Ok(SessionReviewProgress {
                        transcript_hash: row.get(0)?,
                        next_message_index: row.get(1)?,
                    })
                },
            )
            .optional()
            .context("could not read memory session review status")
    }

    pub fn record_session_review(
        &self,
        session_id: &str,
        transcript_hash: &str,
        next_message_index: usize,
    ) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "INSERT INTO agent_memory_session_reviews(
               session_id, transcript_hash, next_message_index, reviewed_at
             ) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_id) DO UPDATE SET
               transcript_hash=excluded.transcript_hash,
               next_message_index=excluded.next_message_index,
               reviewed_at=excluded.reviewed_at",
            params![session_id, transcript_hash, next_message_index, unix_now()],
        )?;
        connection.execute(
            "DELETE FROM agent_memory_session_reviews
             WHERE session_id NOT IN (
               SELECT session_id FROM agent_memory_session_reviews
               ORDER BY reviewed_at DESC LIMIT 100
             )",
            [],
        )?;
        Ok(())
    }

    pub fn update(
        &self,
        owner_id: &str,
        memory_id: &str,
        title: &str,
        content: &str,
    ) -> Result<Option<MemoryRecord>> {
        self.update_with_embedding(owner_id, memory_id, title, content, None)
    }

    pub fn update_with_embedding(
        &self,
        owner_id: &str,
        memory_id: &str,
        title: &str,
        content: &str,
        embedding: Option<&EmbeddingVector>,
    ) -> Result<Option<MemoryRecord>> {
        let title = normalize_field(title, MAX_TITLE_BYTES, "title")?;
        let content = normalize_field(content, MAX_CONTENT_BYTES, "content")?;
        if let Some(embedding) = embedding {
            validate_embedding(embedding)?;
        }
        let additional_bytes = (title.len() + content.len())
            .saturating_mul(3)
            .saturating_add(4096)
            .saturating_add(embedding.map_or(0, |value| value.values.len() * 4))
            as u64;
        let mut connection = self.lock()?;
        self.ensure_capacity(additional_bytes)?;
        let now = unix_now();
        let transaction = connection.transaction()?;
        let changed = transaction.execute(
            "UPDATE agent_memories
             SET title=?1, content=?2, updated_at=?3
             WHERE memory_id=?4 AND owner_id=?5",
            params![title, content, now, memory_id, owner_id],
        )?;
        if changed == 0 {
            transaction.rollback()?;
            return Ok(None);
        }
        transaction.execute(
            "DELETE FROM agent_memory_embeddings WHERE memory_id=?1",
            [memory_id],
        )?;
        if let Some(embedding) = embedding {
            insert_embedding(&transaction, memory_id, &title, &content, embedding, now)?;
        }
        transaction.execute(
            "INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('optimize')",
            [],
        )?;
        transaction.commit()?;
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
        self.search_hybrid(owner_id, query, None, 0.0, limit, max_bytes)
    }

    pub fn search_hybrid(
        &self,
        owner_id: &str,
        query: &str,
        query_embedding: Option<&EmbeddingVector>,
        minimum_similarity: f32,
        limit: usize,
        max_bytes: usize,
    ) -> Result<Vec<MemoryRecord>> {
        if let Some(embedding) = query_embedding {
            validate_embedding(embedding)?;
        }
        if !minimum_similarity.is_finite() || !(-1.0..=1.0).contains(&minimum_similarity) {
            bail!("minimum embedding similarity is outside the supported range");
        }
        if limit == 0 || max_bytes == 0 {
            return Ok(Vec::new());
        }

        let terms: Vec<String> = query
            .split(|character: char| !character.is_alphanumeric() && character != '_')
            .filter(|term| term.chars().count() > 1)
            .take(MAX_SEARCH_TERMS)
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect();
        let connection = self.lock()?;
        let mut candidates: HashMap<String, (MemoryRecord, f64)> = HashMap::new();
        if !terms.is_empty() {
            let expression = terms.join(" OR ");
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
                    MAX_HYBRID_CANDIDATES.min(MAX_MEMORIES_PER_OWNER) as i64
                ],
                read_memory,
            )?;
            for (rank, row) in rows.enumerate() {
                let memory = row?;
                if contains_secret_marker(&memory.title) || contains_secret_marker(&memory.content)
                {
                    continue;
                }
                let score = 1.0 / (RRF_K + rank as f64 + 1.0);
                candidates
                    .entry(memory.id.clone())
                    .and_modify(|candidate| candidate.1 += score)
                    .or_insert((memory, score));
            }
        }

        if let Some(query_embedding) = query_embedding {
            let mut statement = connection.prepare(
                "SELECT m.memory_id, m.title, m.content, m.created_at, m.updated_at,
                        e.dimensions, e.content_hash, e.vector
                 FROM agent_memory_embeddings e
                 JOIN agent_memories m ON m.memory_id=e.memory_id
                 WHERE m.owner_id=?1 AND e.model_id=?2 AND e.model_revision=?3",
            )?;
            let rows = statement.query_map(
                params![
                    owner_id,
                    query_embedding.model_id,
                    query_embedding.model_revision
                ],
                |row| {
                    Ok((
                        read_memory(row)?,
                        row.get::<_, usize>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, Vec<u8>>(7)?,
                    ))
                },
            )?;
            let mut semantic = Vec::new();
            for row in rows {
                let (memory, dimensions, content_hash, vector_bytes) = row?;
                if dimensions != query_embedding.dimensions()
                    || content_hash != memory_content_hash(&memory.title, &memory.content)
                    || contains_secret_marker(&memory.title)
                    || contains_secret_marker(&memory.content)
                {
                    continue;
                }
                let Some(values) = decode_vector(&vector_bytes, dimensions) else {
                    continue;
                };
                let similarity = dot_product(&query_embedding.values, &values);
                if similarity >= minimum_similarity {
                    semantic.push((memory, similarity));
                }
            }
            semantic.sort_by(|left, right| {
                right
                    .1
                    .total_cmp(&left.1)
                    .then_with(|| right.0.updated_at.cmp(&left.0.updated_at))
                    .then_with(|| left.0.id.cmp(&right.0.id))
            });
            for (rank, (memory, _)) in semantic.into_iter().take(MAX_HYBRID_CANDIDATES).enumerate()
            {
                let score = 1.0 / (RRF_K + rank as f64 + 1.0);
                candidates
                    .entry(memory.id.clone())
                    .and_modify(|candidate| candidate.1 += score)
                    .or_insert((memory, score));
            }
        }

        let mut ranked: Vec<_> = candidates.into_values().collect();
        ranked.sort_by(|left, right| {
            right
                .1
                .total_cmp(&left.1)
                .then_with(|| right.0.updated_at.cmp(&left.0.updated_at))
                .then_with(|| left.0.id.cmp(&right.0.id))
        });

        let mut memories = Vec::new();
        let mut used_bytes = 0usize;
        for (mut memory, _) in ranked.into_iter().take(limit.min(MAX_MEMORIES_PER_OWNER)) {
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

    pub fn missing_embeddings(
        &self,
        owner_id: &str,
        model_id: &str,
        model_revision: &str,
    ) -> Result<Vec<MemoryRecord>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT m.memory_id, m.title, m.content, m.created_at, m.updated_at
             FROM agent_memories m
             WHERE m.owner_id=?1
             ORDER BY m.updated_at DESC, m.memory_id
             LIMIT ?2",
        )?;
        let rows = statement.query_map(
            params![owner_id, MAX_MEMORIES_PER_OWNER as i64],
            read_memory,
        )?;
        let all = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        // Compare hashes in Rust so the SQL does not need a custom SQLite function.
        let mut missing = Vec::new();
        for memory in all {
            let has_current: bool = connection.query_row(
                "SELECT EXISTS (
                   SELECT 1 FROM agent_memory_embeddings
                   WHERE memory_id=?1 AND model_id=?2 AND model_revision=?3 AND content_hash=?4
                 )",
                params![
                    memory.id,
                    model_id,
                    model_revision,
                    memory_content_hash(&memory.title, &memory.content)
                ],
                |row| row.get(0),
            )?;
            if !has_current {
                missing.push(memory);
            }
        }
        Ok(missing)
    }

    pub fn save_embedding(
        &self,
        owner_id: &str,
        memory_id: &str,
        embedding: &EmbeddingVector,
    ) -> Result<bool> {
        validate_embedding(embedding)?;
        let connection = self.lock()?;
        let Some(memory) = read_by_id(&connection, owner_id, memory_id)? else {
            return Ok(false);
        };
        self.ensure_capacity((embedding.values.len() * 4 + 1024) as u64)?;
        let now = unix_now();
        insert_embedding(
            &connection,
            memory_id,
            &memory.title,
            &memory.content,
            embedding,
            now,
        )?;
        Ok(true)
    }

    pub fn clear_all(&self) -> Result<()> {
        let connection = self.lock()?;
        connection.execute("DELETE FROM agent_memory_session_reviews", [])?;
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
    let mut version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 3 {
        bail!("memory database schema version {version} is newer than this binary");
    }
    if version == 0 {
        connection.execute_batch(INITIAL_MIGRATION)?;
        version = 1;
    }
    if version == 1 {
        connection.execute_batch(EMBEDDINGS_MIGRATION)?;
        version = 2;
    }
    if version == 2 {
        connection.execute_batch(SESSION_ANALYSIS_MIGRATION)?;
    }
    Ok(())
}

fn validate_embedding(embedding: &EmbeddingVector) -> Result<()> {
    if embedding.model_id.trim().is_empty()
        || embedding.model_id.len() > 256
        || embedding.model_revision.trim().is_empty()
        || embedding.model_revision.len() > 256
        || embedding.values.is_empty()
        || embedding.values.len() > 4096
        || embedding.values.iter().any(|value| !value.is_finite())
    {
        bail!("embedding metadata or vector is invalid");
    }
    let norm_squared: f64 = embedding
        .values
        .iter()
        .map(|value| f64::from(*value) * f64::from(*value))
        .sum();
    if !(0.98..=1.02).contains(&norm_squared.sqrt()) {
        bail!("embedding vector must be normalized");
    }
    Ok(())
}

fn insert_embedding(
    connection: &Connection,
    memory_id: &str,
    title: &str,
    content: &str,
    embedding: &EmbeddingVector,
    now: i64,
) -> Result<()> {
    let mut bytes = Vec::with_capacity(embedding.values.len() * 4);
    for value in &embedding.values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    connection.execute(
        "INSERT INTO agent_memory_embeddings(
           memory_id, model_id, model_revision, dimensions, content_hash, vector, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(memory_id, model_id, model_revision) DO UPDATE SET
           dimensions=excluded.dimensions,
           content_hash=excluded.content_hash,
           vector=excluded.vector,
           updated_at=excluded.updated_at",
        params![
            memory_id,
            embedding.model_id,
            embedding.model_revision,
            embedding.dimensions() as i64,
            memory_content_hash(title, content),
            bytes,
            now
        ],
    )?;
    Ok(())
}

fn decode_vector(bytes: &[u8], dimensions: usize) -> Option<Vec<f32>> {
    if dimensions == 0 || bytes.len() != dimensions.checked_mul(4)? {
        return None;
    }
    let (chunks, remainder) = bytes.as_chunks::<4>();
    if !remainder.is_empty() {
        return None;
    }
    let values: Vec<f32> = chunks
        .iter()
        .map(|chunk| f32::from_le_bytes(*chunk))
        .collect();
    values
        .iter()
        .all(|value| value.is_finite())
        .then_some(values)
}

fn dot_product(left: &[f32], right: &[f32]) -> f32 {
    left.iter()
        .zip(right)
        .map(|(left, right)| left * right)
        .sum()
}

fn memory_content_hash(title: &str, content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.as_bytes());
    hasher.update([0]);
    hasher.update(content.as_bytes());
    format!("{:x}", hasher.finalize())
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
        store
            .record_session_review("session-id", "transcript-hash", 4)
            .unwrap();
        assert_eq!(
            store.session_review_progress("session-id").unwrap(),
            Some(SessionReviewProgress {
                transcript_hash: "transcript-hash".to_owned(),
                next_message_index: 4,
            })
        );
        store.clear_all().unwrap();
        assert!(store.list("owner").unwrap().is_empty());
        assert!(
            store
                .session_review_progress("session-id")
                .unwrap()
                .is_none()
        );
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

    #[test]
    fn version_one_database_migrates_without_losing_memories() {
        let path = std::env::temp_dir().join(format!("agent-memory-v1-{}.db", Uuid::new_v4()));
        {
            let connection = Connection::open(&path).unwrap();
            connection.execute_batch(INITIAL_MIGRATION).unwrap();
            connection
                .execute(
                    "INSERT INTO agent_memories(
                       memory_id, owner_id, title, content, created_at, updated_at
                     ) VALUES ('legacy-id', 'global', 'Legacy', 'Keep this memory', 1, 1)",
                    [],
                )
                .unwrap();
        }

        let store = MemoryStore::open(&path).unwrap();
        let memories = store.list(GLOBAL_MEMORY_OWNER_ID).unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].id, "legacy-id");
        let schema_version: u32 = store
            .connection
            .lock()
            .unwrap()
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(schema_version, 3);
        assert_eq!(
            store
                .missing_embeddings(GLOBAL_MEMORY_OWNER_ID, "model-a", "revision-1")
                .unwrap()
                .len(),
            1
        );
        store
            .save_embedding(
                GLOBAL_MEMORY_OWNER_ID,
                "legacy-id",
                &embedding("model-a", vec![1.0, 0.0]),
            )
            .unwrap();
        assert!(
            store
                .missing_embeddings(GLOBAL_MEMORY_OWNER_ID, "model-a", "revision-1")
                .unwrap()
                .is_empty()
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    fn embedding(model_id: &str, values: Vec<f32>) -> EmbeddingVector {
        EmbeddingVector {
            model_id: model_id.to_owned(),
            model_revision: "revision-1".to_owned(),
            values,
        }
    }

    #[test]
    fn semantic_search_finds_paraphrases_without_matching_terms() {
        let (store, path) = test_store();
        let relevant = embedding("model-a", vec![1.0, 0.0, 0.0]);
        store
            .create_with_embedding(
                GLOBAL_MEMORY_OWNER_ID,
                "Indicator convention",
                "Use a 14 period RSI and avoid lookahead.",
                Some(&relevant),
            )
            .unwrap();
        store
            .create_with_embedding(
                GLOBAL_MEMORY_OWNER_ID,
                "Unrelated preference",
                "Prefer concise explanations.",
                Some(&embedding("model-a", vec![0.0, 1.0, 0.0])),
            )
            .unwrap();

        let results = store
            .search_hybrid(
                GLOBAL_MEMORY_OWNER_ID,
                "What is my usual technical analysis approach?",
                Some(&embedding("model-a", vec![1.0, 0.0, 0.0])),
                0.35,
                4,
                8192,
            )
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Indicator convention");

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn lexical_search_remains_available_for_unindexed_memories() {
        let (store, path) = test_store();
        store
            .create(
                GLOBAL_MEMORY_OWNER_ID,
                "Indicator convention",
                "Use Wilder smoothing for RSI.",
            )
            .unwrap();

        let results = store
            .search_hybrid(GLOBAL_MEMORY_OWNER_ID, "Wilder RSI", None, 0.35, 4, 8192)
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Indicator convention");

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn updates_invalidate_vectors_and_model_revisions_are_isolated() {
        let (store, path) = test_store();
        let memory = store
            .create_with_embedding(
                GLOBAL_MEMORY_OWNER_ID,
                "Old title",
                "Use RSI.",
                Some(&embedding("model-a", vec![1.0, 0.0])),
            )
            .unwrap();
        assert!(
            store
                .missing_embeddings(GLOBAL_MEMORY_OWNER_ID, "model-a", "revision-1")
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .search_hybrid(
                    GLOBAL_MEMORY_OWNER_ID,
                    "paraphrased question",
                    Some(&embedding("model-a", vec![1.0, 0.0])),
                    0.35,
                    4,
                    8192,
                )
                .unwrap()
                .len(),
            1
        );
        assert!(
            store
                .search_hybrid(
                    GLOBAL_MEMORY_OWNER_ID,
                    "paraphrased question",
                    Some(&embedding("model-b", vec![1.0, 0.0])),
                    0.35,
                    4,
                    8192,
                )
                .unwrap()
                .is_empty()
        );

        store
            .update(
                GLOBAL_MEMORY_OWNER_ID,
                &memory.id,
                "New title",
                "Use Wilder smoothing.",
            )
            .unwrap();
        assert_eq!(
            store
                .missing_embeddings(GLOBAL_MEMORY_OWNER_ID, "model-a", "revision-1")
                .unwrap()
                .len(),
            1
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }
}
