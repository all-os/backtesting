use std::time::Duration;

use crate::store::Store;

pub(crate) fn spawn_expired_cleanup(store: Store, metadata_retention_days: u64) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60 * 60));
        loop {
            interval.tick().await;
            let _ = store.cleanup_expired(metadata_retention_days);
        }
    });
}
