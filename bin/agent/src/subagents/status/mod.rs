use tokio::task::JoinSet;

use crate::{
    config::MasterConfig,
    tools::backtest_status::{self, CurrentBacktestState},
};

/// Read the current Master status and configured chart timeframes.
pub(crate) fn spawn_read(
    tasks: &mut JoinSet<anyhow::Result<CurrentBacktestState>>,
    config: MasterConfig,
    locale: String,
) {
    tasks.spawn(async move { backtest_status::read_current(&config, &locale).await });
}
