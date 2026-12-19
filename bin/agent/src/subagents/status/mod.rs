use tokio::task::JoinSet;

use crate::{config::MasterConfig, tools::backtest_status};

/// Read and format local Master status in its own Tokio task.
pub(crate) fn spawn_read(
    tasks: &mut JoinSet<anyhow::Result<String>>,
    config: MasterConfig,
    locale: String,
) {
    tasks.spawn(async move { backtest_status::execute(&config, &locale).await });
}
