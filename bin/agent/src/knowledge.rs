use anyhow::Result;
use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::store::Store;

const MAX_INDEXED_FILES: usize = 2048;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 262_144;

pub fn index_local_sources(store: &Store) -> Result<usize> {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let engine_root = repo_root.join("bin/engine/src");
    let agent_root = repo_root.join("bin/agent");
    let talib_root = agent_root.join("library/talib");
    let mut engine_files = Vec::new();
    collect_files(&engine_root, &mut engine_files)?;
    let mut talib_files = Vec::new();
    collect_files(&talib_root, &mut talib_files)?;
    let mut agent_files = Vec::new();
    collect_files(&agent_root, &mut agent_files)?;
    let mut files = engine_files.clone();
    files.extend(talib_files);
    files.extend(agent_files);
    files.sort_by_key(|path| {
        let priority = if path.starts_with(&engine_root) {
            0
        } else if path.starts_with(&talib_root) {
            1
        } else {
            2
        };
        (priority, path.clone())
    });
    files.dedup();
    let mut engine_manifest = Vec::new();
    for path in &engine_files {
        if let Ok(body) = fs::read(path) {
            if let Ok(relative) = path.strip_prefix(&repo_root) {
                engine_manifest.extend_from_slice(relative.to_string_lossy().as_bytes());
                engine_manifest.extend_from_slice(&crate::provider::sha256_hex(&body).into_bytes());
            }
        }
    }
    let engine_revision = crate::provider::sha256_hex(&engine_manifest);
    let mut indexed = 0usize;
    let mut total_bytes = 0usize;
    let mut indexed_paths = Vec::new();
    for path in files.into_iter().take(MAX_INDEXED_FILES) {
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_FILE_BYTES => metadata,
            _ => continue,
        };
        let length = metadata.len() as usize;
        if total_bytes.saturating_add(length) > MAX_TOTAL_BYTES {
            break;
        }
        let body = match fs::read_to_string(&path) {
            Ok(body) => body,
            Err(_) => continue,
        };
        let canonical = match path.strip_prefix(&repo_root) {
            Ok(path) => path.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        let title = path.file_name().unwrap_or_default().to_string_lossy();
        let source_kind = match path.extension().and_then(|ext| ext.to_str()) {
            Some("ts") => "typescript",
            Some("c" | "h") => "native_reference",
            Some("md" | "xml" | "txt") => "specification",
            Some("json") => "contract",
            Some("ac" | "in") => "build_metadata",
            _ if matches!(
                path.file_name().and_then(|name| name.to_str()),
                Some("VERSION" | "LICENSE")
            ) =>
            {
                "library_metadata"
            }
            _ => continue,
        };
        let engine_version = path
            .starts_with(&engine_root)
            .then_some(engine_revision.as_str());
        store.index_knowledge(&canonical, source_kind, &title, &body, engine_version)?;
        indexed_paths.push(canonical);
        total_bytes += length;
        indexed += 1;
    }
    store.prune_knowledge_paths(&indexed_paths)?;
    Ok(indexed)
}

fn collect_files(root: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    if files.len() >= MAX_INDEXED_FILES || !root.exists() {
        return Ok(());
    }
    let metadata = fs::symlink_metadata(root)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Ok(());
    }
    let mut entries = fs::read_dir(root)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if files.len() >= MAX_INDEXED_FILES {
            break;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.')
            || matches!(
                name.as_ref(),
                "target" | "node_modules" | "dist" | ".venv" | ".git" | "library"
            )
        {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            collect_files(&path, files)?;
        } else if metadata.is_file()
            && metadata.len() <= MAX_FILE_BYTES
            && matches!(
                path.extension().and_then(|extension| extension.to_str()),
                Some("ts" | "md" | "json" | "c" | "h" | "xml" | "txt" | "ac" | "in")
            )
            || matches!(name.as_ref(), "VERSION" | "LICENSE")
        {
            files.push(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn indexes_and_recovers_contract_knowledge() {
        let path =
            std::env::temp_dir().join(format!("agent-knowledge-{}.db", uuid::Uuid::new_v4()));
        let store = Store::open(&path, 4_194_304, 64 * 1024 * 1024).unwrap();
        store
            .index_knowledge(
                "fixture.md",
                "specification",
                "Indicator contract",
                "OhlcvIndicatorCalculator update receives candles and must avoid lookahead.",
                None,
            )
            .unwrap();
        let results = store
            .search_knowledge("OhlcvIndicatorCalculator lookahead", 4, 1024)
            .unwrap();
        assert!(!results.is_empty());
        drop(store);
        let _ = fs::remove_file(path);
    }
}
