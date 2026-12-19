use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, backup::Backup, params};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_initial.sql");
const STATE_MIGRATION: &str = include_str!("../migrations/0002_agent_state.sql");

#[derive(Clone)]
pub struct Store {
    connection: Arc<Mutex<Connection>>,
    path: Arc<PathBuf>,
    max_bytes: u64,
    temporary_consents: Arc<Mutex<HashSet<(String, String, String)>>>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct OperationRow {
    pub operation_id: String,
    pub session_id: String,
    pub request_id: String,
    pub request_sha256: String,
    pub protocol_version: String,
    pub status: String,
    pub stage: String,
    pub progress: u8,
    pub deadline_at: i64,
    pub result: Option<Value>,
    pub error: Option<OperationErrorRow>,
}

#[derive(Clone, Debug)]
pub struct OperationErrorRow {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Clone, Debug)]
pub enum CreateOperation {
    New,
    Existing(OperationRow),
}

impl Store {
    pub fn open(path: &Path, cache_bytes: u64, max_bytes: u64) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        if !path.exists() {
            create_private_file(path)?;
        }
        let connection = Connection::open(path)
            .with_context(|| format!("could not open database {}", path.display()))?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
        let cache_kib = (cache_bytes / 1024).max(4096);
        connection.pragma_update(None, "cache_size", -(cache_kib as i64))?;
        connection.pragma_update(None, "secure_delete", "ON")?;

        migrate(connection, path)?;
        set_private_permissions(path)?;
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.pragma_update(None, "cache_size", -((cache_bytes / 1024).max(4096) as i64))?;
        connection.pragma_update(None, "secure_delete", "ON")?;
        let store = Self {
            connection: Arc::new(Mutex::new(connection)),
            path: Arc::new(path.to_path_buf()),
            max_bytes,
            temporary_consents: Arc::new(Mutex::new(HashSet::new())),
        };
        store.ensure_capacity(0)?;
        Ok(store)
    }

    pub fn create_operation(
        &self,
        operation_id: &str,
        session_id: &str,
        request_id: &str,
        request_hash: &str,
        deadline_at: i64,
        profile: &str,
        provider_id: &str,
        model_id: &str,
        provider_contract: &str,
        engine_contract: &str,
    ) -> Result<CreateOperation> {
        self.ensure_capacity(4096)?;
        let connection = self.lock()?;
        let existing = connection
            .query_row(
                "SELECT operation_id, session_id, request_id, request_sha256,
                        protocol_version, status, stage, progress, deadline_at,
                        error_code, error_message, error_retryable
                 FROM operations WHERE session_id=?1 AND request_id=?2",
                params![session_id, request_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, u8>(7)?,
                        row.get::<_, i64>(8)?,
                        row.get::<_, Option<String>>(9)?,
                        row.get::<_, Option<String>>(10)?,
                        row.get::<_, bool>(11)?,
                    ))
                },
            )
            .optional()?;
        if let Some((
            id,
            session,
            request,
            old_hash,
            version,
            status,
            stage,
            progress,
            deadline,
            code,
            message,
            retryable,
        )) = existing
        {
            if old_hash != request_hash {
                bail!("request_id has already been used with a different request body");
            }
            return Ok(CreateOperation::Existing(load_operation_by_id(
                &connection,
                &id,
                &session,
                &request,
                &old_hash,
                &version,
                &status,
                &stage,
                progress,
                deadline,
                code,
                message,
                retryable,
            )?));
        }
        let now = unix_now();
        connection.execute(
            "INSERT INTO operations (
                operation_id, session_id, request_id, request_sha256,
                protocol_version, operation_kind, status, stage, progress,
                deadline_at, last_progress_at, provider_profile, provider_id,
                model_id, provider_contract_version, engine_contract_version,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, '1', 'user_request', 'queued', 'queued', 0,
                       ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?6, ?6)",
            params![
                operation_id,
                session_id,
                request_id,
                request_hash,
                deadline_at,
                now,
                profile,
                provider_id,
                model_id,
                provider_contract,
                engine_contract
            ],
        )?;
        Ok(CreateOperation::New)
    }

    pub fn find_request(
        &self,
        session_id: &str,
        request_id: &str,
        request_hash: &str,
    ) -> Result<Option<OperationRow>> {
        let connection = self.lock()?;
        let existing = connection
            .query_row(
                "SELECT operation_id, request_sha256 FROM operations
                 WHERE session_id=?1 AND request_id=?2",
                params![session_id, request_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((operation_id, existing_hash)) = existing else {
            return Ok(None);
        };
        if existing_hash != request_hash {
            bail!("request_id has already been used with a different request body");
        }
        read_operation(&connection, session_id, &operation_id)
    }

    pub fn get_operation(
        &self,
        session_id: &str,
        operation_id: &str,
    ) -> Result<Option<OperationRow>> {
        let connection = self.lock()?;
        read_operation(&connection, session_id, operation_id)
    }

    pub fn update_stage(&self, operation_id: &str, stage: &str, progress: u8) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE operations SET stage=?2, progress=?3, last_progress_at=?4,
             updated_at=?4 WHERE operation_id=?1 AND status IN ('queued','running')",
            params![operation_id, stage, progress, unix_now()],
        )?;
        Ok(())
    }

    pub fn expire_operation(&self, session_id: &str, operation_id: &str) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let now = unix_now();
        transaction.execute(
            "UPDATE operations SET status='expired', stage='expired', progress=0,
             error_code='proposal_expired', error_message='Proposal has expired',
             error_retryable=0, updated_at=?3, last_progress_at=?3
             WHERE operation_id=?1 AND session_id=?2
               AND status IN ('awaiting_user','completed')",
            params![operation_id, session_id, now],
        )?;
        transaction.execute(
            "DELETE FROM operation_results WHERE operation_id=?1",
            [operation_id],
        )?;
        transaction.execute(
            "UPDATE approvals SET status='invalidated'
             WHERE operation_id=?1 AND status IN ('pending','recorded')",
            [operation_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn mark_running(&self, operation_id: &str) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE operations SET status='running', stage='interpret', progress=5,
             last_progress_at=?2, updated_at=?2
             WHERE operation_id=?1 AND status='queued'",
            params![operation_id, unix_now()],
        )?;
        Ok(())
    }

    pub fn finish(
        &self,
        operation_id: &str,
        status: &str,
        stage: &str,
        result: Option<&Value>,
        error: Option<&OperationErrorRow>,
        result_ttl_seconds: u64,
    ) -> Result<()> {
        let result_bytes = result
            .map(serde_json::to_vec)
            .transpose()?
            .map_or(0, |value| value.len().saturating_mul(2));
        self.ensure_capacity(result_bytes.saturating_add(4096) as u64)?;
        let connection = self.lock()?;
        let now = unix_now();
        let progress = if status == "completed" || status == "awaiting_user" {
            100
        } else {
            0
        };
        let result_expires_at = now.saturating_add(result_ttl_seconds as i64);
        let changed = connection.execute(
            "UPDATE operations SET status=?2, stage=?3, progress=?4,
             error_code=?5, error_message=?6, error_retryable=?7,
             deadline_at=CASE WHEN ?9 THEN ?10 ELSE deadline_at END,
             last_progress_at=?8, updated_at=?8
             WHERE operation_id=?1
               AND status IN ('queued','running','awaiting_user')",
            params![
                operation_id,
                status,
                stage,
                progress,
                error.map(|value| value.code.as_str()),
                error.map(|value| value.message.as_str()),
                error.map(|value| value.retryable).unwrap_or(false),
                now,
                result.is_some(),
                result_expires_at,
            ],
        )?;
        if changed != 0
            && let Some(value) = result
        {
            connection.execute(
                "INSERT INTO operation_results(operation_id, result_json, expires_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(operation_id) DO UPDATE SET
                   result_json=excluded.result_json, expires_at=excluded.expires_at",
                params![
                    operation_id,
                    serde_json::to_string(value)?,
                    result_expires_at
                ],
            )?;
        }
        Ok(())
    }

    pub fn cancel(
        &self,
        session_id: &str,
        operation_id: &str,
    ) -> Result<Option<(OperationRow, bool)>> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let now = unix_now();
        let changed = transaction.execute(
            "UPDATE operations SET status='cancelled', stage='cancelled', progress=0,
             error_code='cancelled', error_message='Operation cancelled by user',
             error_retryable=0,
             updated_at=?3, last_progress_at=?3
             WHERE operation_id=?1 AND session_id=?2
               AND status IN ('queued','running','awaiting_user')",
            params![operation_id, session_id, now],
        )?;
        if changed != 0 {
            transaction.execute(
                "DELETE FROM operation_results WHERE operation_id=?1",
                [operation_id],
            )?;
            transaction.execute(
                "UPDATE approvals SET status='invalidated'
                 WHERE operation_id=?1 AND status IN ('pending','recorded')",
                [operation_id],
            )?;
        }
        let operation = read_operation(&transaction, session_id, operation_id)?;
        transaction.commit()?;
        Ok(operation.map(|operation| (operation, changed != 0)))
    }

    pub fn count_active_operations(&self) -> Result<usize> {
        let connection = self.lock()?;
        Ok(connection.query_row(
            "SELECT count(*) FROM operations WHERE status IN ('queued','running')",
            [],
            |row| row.get::<_, usize>(0),
        )?)
    }

    pub fn set_consents(
        &self,
        workspace_id: &str,
        provider_id: &str,
        categories: &[String],
        enabled: bool,
        remember: bool,
    ) -> Result<()> {
        if remember && enabled {
            self.ensure_capacity(2048)?;
        }
        {
            let mut connection = self.lock()?;
            let transaction = connection.transaction()?;
            let now = unix_now();
            transaction.execute(
                "DELETE FROM remote_consents
                 WHERE workspace_id=?1 AND provider_id LIKE 'openrouter:%'
                   AND provider_id != ?2",
                params![workspace_id, provider_id],
            )?;
            for category in categories {
                if enabled && remember {
                    transaction.execute(
                        "INSERT INTO remote_consents(workspace_id, provider_id, category, enabled, updated_at)
                         VALUES (?1, ?2, ?3, 1, ?4)
                         ON CONFLICT(workspace_id, provider_id, category) DO UPDATE SET
                           enabled=1, updated_at=excluded.updated_at",
                        params![workspace_id, provider_id, category, now],
                    )?;
                } else {
                    transaction.execute(
                        "DELETE FROM remote_consents
                         WHERE workspace_id=?1 AND provider_id=?2 AND category=?3",
                        params![workspace_id, provider_id, category],
                    )?;
                }
            }
            transaction.commit()?;
        }
        let mut temporary = self
            .temporary_consents
            .lock()
            .map_err(|_| anyhow::anyhow!("temporary consent state unavailable"))?;
        temporary.retain(|(workspace, provider, category)| {
            workspace != workspace_id
                || (provider == provider_id
                    && !categories.iter().any(|candidate| candidate == category))
        });
        if enabled && !remember {
            for category in categories {
                temporary.insert((
                    workspace_id.to_owned(),
                    provider_id.to_owned(),
                    category.clone(),
                ));
            }
        }
        Ok(())
    }

    pub fn revoke_stale_model_consents(
        &self,
        workspace_id: &str,
        current_provider_scope: &str,
    ) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "DELETE FROM remote_consents
             WHERE workspace_id=?1 AND provider_id LIKE 'openrouter:%'
               AND provider_id != ?2",
            params![workspace_id, current_provider_scope],
        )?;
        drop(connection);
        let mut temporary = self
            .temporary_consents
            .lock()
            .map_err(|_| anyhow::anyhow!("temporary consent state unavailable"))?;
        temporary.retain(|(workspace, provider, _)| {
            workspace != workspace_id || provider == current_provider_scope
        });
        Ok(())
    }

    pub fn authorize_remote_consent(
        &self,
        workspace_id: &str,
        provider_id: &str,
        categories: &[&str],
    ) -> Result<bool> {
        let persisted = {
            let connection = self.lock()?;
            categories
                .iter()
                .map(|category| {
                    connection
                        .query_row(
                            "SELECT enabled FROM remote_consents
                             WHERE workspace_id=?1 AND provider_id=?2 AND category=?3",
                            params![workspace_id, provider_id, category],
                            |row| row.get::<_, bool>(0),
                        )
                        .optional()
                        .map(|value| value.unwrap_or(false))
                        .map_err(anyhow::Error::from)
                })
                .collect::<Result<Vec<_>>>()?
        };
        let mut temporary = self
            .temporary_consents
            .lock()
            .map_err(|_| anyhow::anyhow!("temporary consent state unavailable"))?;
        if categories.iter().enumerate().any(|(index, category)| {
            !persisted[index]
                && !temporary.contains(&(
                    workspace_id.to_owned(),
                    provider_id.to_owned(),
                    (*category).to_owned(),
                ))
        }) {
            return Ok(false);
        }
        for (index, category) in categories.iter().enumerate() {
            if !persisted[index] {
                temporary.remove(&(
                    workspace_id.to_owned(),
                    provider_id.to_owned(),
                    (*category).to_owned(),
                ));
            }
        }
        Ok(true)
    }

    pub fn record_approval(
        &self,
        session_id: &str,
        operation_id: &str,
        decision: &str,
        action: &str,
        proposal_id: &str,
        proposal_hash: &str,
        base_revision: &str,
        ttl_seconds: u64,
    ) -> Result<bool> {
        self.ensure_capacity(2048)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let operation = read_operation(&transaction, session_id, operation_id)?;
        let Some(operation) = operation else {
            return Ok(false);
        };
        if operation.status != "awaiting_user" {
            bail!("operation is not awaiting approval");
        }
        if operation.deadline_at <= unix_now() {
            bail!("approval has expired");
        }
        let Some(result) = operation.result else {
            bail!("operation proposal has expired");
        };
        let Some(proposal) = result.get("proposal") else {
            bail!("operation does not contain a proposal");
        };
        if proposal.get("proposal_id").and_then(Value::as_str) != Some(proposal_id)
            || proposal.get("proposal_sha256").and_then(Value::as_str) != Some(proposal_hash)
            || proposal.get("base_revision").and_then(Value::as_str) != Some(base_revision)
        {
            bail!("approval does not match the proposal currently awaiting review");
        }
        let already_used: bool = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM approvals WHERE operation_id=?1 AND action=?2
             )",
            params![operation_id, action],
            |row| row.get(0),
        )?;
        if already_used {
            bail!("approval for this action has already been recorded");
        }
        let now = unix_now();
        transaction.execute(
            "INSERT INTO approvals(
                approval_id, operation_id, action, proposal_id, proposal_sha256,
                base_revision, decision, status, expires_at, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                uuid::Uuid::new_v4().to_string(),
                operation_id,
                action,
                proposal_id,
                proposal_hash,
                base_revision,
                decision,
                if decision == "approve" {
                    "recorded"
                } else {
                    "rejected"
                },
                now.saturating_add(ttl_seconds as i64),
                now
            ],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn interrupted_operations(&self) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE approvals SET status='invalidated'
             WHERE status IN ('pending','recorded')",
            [],
        )?;
        connection.execute(
            "UPDATE operations SET status='failed', stage='interrupted',
             error_code='agent_restarted',
             error_message='Operation interrupted by agent restart',
             updated_at=?1, last_progress_at=?1
             WHERE status IN ('queued','running','awaiting_user')",
            [unix_now()],
        )?;
        Ok(())
    }

    pub fn cleanup_expired(&self, metadata_retention_days: u64) -> Result<()> {
        let connection = self.lock()?;
        let now = unix_now();
        connection.execute(
            "UPDATE operations SET status='expired', stage='expired', progress=0,
             error_code='result_expired', error_message='Operation result has expired',
             error_retryable=0, updated_at=?1, last_progress_at=?1
             WHERE status IN ('awaiting_user','completed')
               AND (
                 deadline_at < ?1 OR
                 NOT EXISTS (
                   SELECT 1 FROM operation_results r
                   WHERE r.operation_id=operations.operation_id AND r.expires_at >= ?1
                 )
               )",
            [now],
        )?;
        connection.execute("DELETE FROM operation_results WHERE expires_at < ?1", [now])?;
        connection.execute(
            "DELETE FROM operations WHERE updated_at < ?1",
            [now.saturating_sub(metadata_retention_days.min(30) as i64 * 24 * 60 * 60)],
        )?;
        connection.execute(
            "UPDATE approvals SET status='expired'
             WHERE status IN ('pending','recorded') AND expires_at < ?1",
            [now],
        )?;
        Ok(())
    }

    pub fn delete_user_data(&self) -> Result<()> {
        if self.count_active_operations()? > 0 {
            bail!("active operations must finish or be cancelled before deleting agent data");
        }
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        transaction.execute("DELETE FROM operations", [])?;
        transaction.execute("DELETE FROM remote_consents", [])?;
        transaction.execute("DELETE FROM knowledge_documents", [])?;
        transaction.commit()?;
        self.temporary_consents
            .lock()
            .map_err(|_| anyhow::anyhow!("temporary consent state unavailable"))?
            .clear();
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        Ok(())
    }

    pub fn index_knowledge(
        &self,
        path: &str,
        source_kind: &str,
        title: &str,
        body: &str,
        engine_revision: Option<&str>,
    ) -> Result<()> {
        self.ensure_capacity(body.len().saturating_mul(3).saturating_add(4096) as u64)?;
        let digest = crate::provider::sha256_hex(body.as_bytes());
        let id = crate::provider::sha256_hex(format!("{path}:{digest}").as_bytes());
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let previous_hash: Option<String> = transaction
            .query_row(
                "SELECT source_sha256 FROM knowledge_documents WHERE canonical_path=?1
                 ORDER BY indexed_at DESC LIMIT 1",
                [path],
                |row| row.get(0),
            )
            .optional()?;
        if previous_hash
            .as_deref()
            .is_some_and(|previous| previous != digest)
        {
            transaction.execute(
                "DELETE FROM knowledge_documents WHERE canonical_path=?1",
                [path],
            )?;
        }
        transaction.execute(
            "INSERT INTO knowledge_documents(
              document_id, canonical_path, source_kind, source_sha256, engine_revision,
              title, body, indexed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(canonical_path, source_sha256) DO UPDATE SET
               title=excluded.title, body=excluded.body,
               engine_revision=excluded.engine_revision, indexed_at=excluded.indexed_at",
            params![
                id,
                path,
                source_kind,
                digest,
                engine_revision,
                title,
                body,
                unix_now()
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn prune_knowledge_paths(&self, canonical_paths: &[String]) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        transaction.execute(
            "CREATE TEMP TABLE IF NOT EXISTS indexed_paths(path TEXT PRIMARY KEY)",
            [],
        )?;
        transaction.execute("DELETE FROM indexed_paths", [])?;
        {
            let mut statement =
                transaction.prepare("INSERT INTO indexed_paths(path) VALUES (?1)")?;
            for path in canonical_paths {
                statement.execute([path])?;
            }
        }
        transaction.execute(
            "DELETE FROM knowledge_documents
             WHERE canonical_path NOT IN (SELECT path FROM indexed_paths)",
            [],
        )?;
        transaction.execute("DROP TABLE indexed_paths", [])?;
        transaction.commit()?;
        Ok(())
    }

    pub fn search_knowledge(
        &self,
        query: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<Vec<String>> {
        let terms: Vec<String> = query
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|term| term.chars().count() > 1)
            .take(12)
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let expression = terms.join(" OR ");
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT d.title, snippet(knowledge_fts, 1, '', '', ' … ', 24)
             FROM knowledge_fts
             JOIN knowledge_documents d ON d.rowid=knowledge_fts.rowid
             WHERE knowledge_fts MATCH ?1
             ORDER BY CASE
               WHEN d.canonical_path LIKE 'bin/agent/library/talib/%' THEN 0
               ELSE 1
             END, bm25(knowledge_fts)
             LIMIT ?2",
        )?;
        let mut rows = statement.query(params![expression, limit as i64])?;
        let mut fragments = Vec::new();
        let mut bytes = 0usize;
        while let Some(row) = rows.next()? {
            let title: String = row.get(0)?;
            let excerpt: String = row.get(1)?;
            let fragment = format!("{title}\n{excerpt}");
            let fragment = truncate_utf8(&fragment, max_bytes);
            if bytes.saturating_add(fragment.len()) > max_bytes.saturating_mul(limit) {
                break;
            }
            bytes += fragment.len();
            fragments.push(fragment);
        }
        Ok(fragments)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| anyhow::anyhow!("database mutex poisoned"))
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
        if database_bytes.saturating_add(additional_bytes) > self.max_bytes {
            bail!("knowledge database would exceed its configured size limit");
        }
        Ok(())
    }
}

fn migrate(connection: Connection, path: &Path) -> Result<()> {
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 2 {
        bail!("database schema version {version} is newer than this binary; refusing downgrade");
    }
    let backup_path = if version > 0 && version < 2 {
        Some(backup_path(path))
    } else {
        None
    };
    if let Some(backup_path) = &backup_path {
        create_private_file(backup_path)?;
        let mut backup_db = Connection::open(backup_path)?;
        set_private_permissions(backup_path)?;
        {
            let backup = Backup::new(&connection, &mut backup_db)?;
            backup.run_to_completion(100, Duration::from_millis(10), None)?;
        }
    }
    if version == 0 {
        connection.execute_batch(INITIAL_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 1 {
        connection.execute_batch(STATE_MIGRATION)?;
    }
    if let Some(backup_path) = backup_path {
        drop(connection);
        fs::remove_file(backup_path)?;
    }
    Ok(())
}

fn backup_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".migration-backup-{}", uuid::Uuid::new_v4()));
    PathBuf::from(name)
}

fn set_private_permissions(path: &Path) -> Result<()> {
    if !path.exists() {
        OpenOptions::new().write(true).create_new(true).open(path)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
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

fn read_operation(
    connection: &Connection,
    session_id: &str,
    operation_id: &str,
) -> Result<Option<OperationRow>> {
    let row = connection
        .query_row(
            "SELECT operation_id, session_id, request_id, request_sha256,
                protocol_version, status, stage, progress, deadline_at,
                error_code, error_message, error_retryable
         FROM operations WHERE operation_id=?1 AND session_id=?2",
            params![operation_id, session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, u8>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<String>>(10)?,
                    row.get::<_, bool>(11)?,
                ))
            },
        )
        .optional()?;
    let Some((
        id,
        session,
        request,
        hash,
        version,
        status,
        stage,
        progress,
        deadline,
        code,
        message,
        retryable,
    )) = row
    else {
        return Ok(None);
    };
    Ok(Some(load_operation_by_id(
        connection, &id, &session, &request, &hash, &version, &status, &stage, progress, deadline,
        code, message, retryable,
    )?))
}

#[allow(clippy::too_many_arguments)]
fn load_operation_by_id(
    connection: &Connection,
    operation_id: &str,
    session_id: &str,
    request_id: &str,
    request_sha256: &str,
    protocol_version: &str,
    status: &str,
    stage: &str,
    progress: u8,
    deadline_at: i64,
    error_code: Option<String>,
    error_message: Option<String>,
    error_retryable: bool,
) -> Result<OperationRow> {
    let result_json: Option<String> = connection
        .query_row(
            "SELECT result_json FROM operation_results
         WHERE operation_id=?1 AND expires_at >= ?2",
            params![operation_id, unix_now()],
            |row| row.get(0),
        )
        .optional()?;
    let result = result_json
        .map(|json| serde_json::from_str(&json))
        .transpose()?;
    let error = error_code
        .zip(error_message)
        .map(|(code, message)| OperationErrorRow {
            retryable: error_retryable,
            code,
            message,
        });
    Ok(OperationRow {
        operation_id: operation_id.to_owned(),
        session_id: session_id.to_owned(),
        request_id: request_id.to_owned(),
        request_sha256: request_sha256.to_owned(),
        protocol_version: protocol_version.to_owned(),
        status: status.to_owned(),
        stage: stage.to_owned(),
        progress,
        deadline_at,
        result,
        error,
    })
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes.min(value.len());
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remove_database_files(path: &Path) {
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(PathBuf::from(format!("{}-wal", path.display())));
        let _ = fs::remove_file(PathBuf::from(format!("{}-shm", path.display())));
    }

    #[test]
    fn new_store_applies_both_migrations() {
        let temp =
            std::env::temp_dir().join(format!("agent-test-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let conn = store.lock().unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2);
        drop(conn);
        let _ = fs::remove_file(&temp);
        let mut wal = temp.as_os_str().to_os_string();
        wal.push("-wal");
        let _ = fs::remove_file(PathBuf::from(wal));
        let mut shm = temp.as_os_str().to_os_string();
        shm.push("-shm");
        let _ = fs::remove_file(PathBuf::from(shm));
    }

    #[test]
    fn pending_proposal_can_be_cancelled_once_and_clears_its_result() {
        let temp =
            std::env::temp_dir().join(format!("agent-cancel-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"a".repeat(64),
                unix_now() + 120,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
            )
            .unwrap();
        store
            .finish(
                &operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&serde_json::json!({"kind": "proposal"})),
                None,
                600,
            )
            .unwrap();

        let (cancelled, changed) = store.cancel(&session_id, &operation_id).unwrap().unwrap();
        assert!(changed);
        assert_eq!(cancelled.status, "cancelled");
        assert!(cancelled.result.is_none());

        let (already_cancelled, changed) =
            store.cancel(&session_id, &operation_id).unwrap().unwrap();
        assert!(!changed);
        assert_eq!(already_cancelled.status, "cancelled");
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn proposal_expiration_uses_approval_ttl_not_operation_timeout() {
        let temp = std::env::temp_dir().join(format!("agent-ttl-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"b".repeat(64),
                unix_now() + 30,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
            )
            .unwrap();
        store
            .finish(
                &operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&serde_json::json!({"kind": "proposal"})),
                None,
                600,
            )
            .unwrap();
        let operation = store
            .get_operation(&session_id, &operation_id)
            .unwrap()
            .unwrap();
        assert!(operation.deadline_at >= unix_now() + 590);
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn model_change_removes_previous_remote_consent() {
        let temp =
            std::env::temp_dir().join(format!("agent-consent-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let workspace_id = uuid::Uuid::new_v4().to_string();
        let previous_scope = "openrouter:model-a".to_owned();
        let categories = vec!["user_message".to_owned(), "source_code".to_owned()];
        store
            .set_consents(&workspace_id, &previous_scope, &categories, true, true)
            .unwrap();
        assert!(
            store
                .authorize_remote_consent(
                    &workspace_id,
                    &previous_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );

        store
            .revoke_stale_model_consents(&workspace_id, "openrouter:model-b")
            .unwrap();
        assert!(
            !store
                .authorize_remote_consent(
                    &workspace_id,
                    &previous_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn one_time_consent_is_in_memory_and_consumed_once() {
        let temp =
            std::env::temp_dir().join(format!("agent-once-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let workspace_id = uuid::Uuid::new_v4().to_string();
        let provider_scope = "openrouter:model-once";
        let categories = vec!["user_message".to_owned(), "source_code".to_owned()];
        store
            .set_consents(&workspace_id, provider_scope, &categories, true, false)
            .unwrap();
        assert!(
            store
                .authorize_remote_consent(
                    &workspace_id,
                    provider_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );
        assert!(
            !store
                .authorize_remote_consent(
                    &workspace_id,
                    provider_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );
        drop(store);
        remove_database_files(&temp);
    }
}
