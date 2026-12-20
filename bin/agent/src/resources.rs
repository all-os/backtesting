use crate::config::ResourceConfig;
use std::{fs, path::PathBuf};

#[derive(Debug)]
pub struct MemoryLimitStatus {
    pub hard_limit_bytes: Option<u64>,
    pub high_limit_bytes: Option<u64>,
    pub guaranteed: bool,
}

pub fn memory_limit_status(config: &ResourceConfig) -> MemoryLimitStatus {
    #[cfg(target_os = "linux")]
    {
        let cgroup = current_cgroup_v2_path();
        let hard = cgroup
            .as_ref()
            .and_then(|path| read_cgroup_limit(&path.join("memory.max")));
        let high = cgroup
            .as_ref()
            .and_then(|path| read_cgroup_limit(&path.join("memory.high")));
        let guaranteed = hard.is_some_and(|limit| limit <= config.memory_max_bytes)
            && high.is_some_and(|limit| limit <= config.memory_high_bytes);
        MemoryLimitStatus {
            hard_limit_bytes: hard,
            high_limit_bytes: high,
            guaranteed,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = config;
        MemoryLimitStatus {
            hard_limit_bytes: None,
            high_limit_bytes: None,
            guaranteed: false,
        }
    }
}

#[cfg(target_os = "linux")]
fn current_cgroup_v2_path() -> Option<PathBuf> {
    let cgroups = fs::read_to_string("/proc/self/cgroup").ok()?;
    let cgroup_line = cgroups.lines().find(|line| line.starts_with("0::"))?;
    let relative = cgroup_line.strip_prefix("0::")?.trim_start_matches('/');
    let path = PathBuf::from("/sys/fs/cgroup").join(relative);
    path.canonicalize()
        .ok()
        .filter(|resolved| resolved.starts_with("/sys/fs/cgroup"))
}

#[cfg(target_os = "linux")]
fn read_cgroup_limit(path: &std::path::Path) -> Option<u64> {
    let value = fs::read_to_string(path).ok()?;
    let value = value.trim();
    if value == "max" {
        return None;
    }
    value.parse().ok()
}
