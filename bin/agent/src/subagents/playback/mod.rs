use tokio::task::JoinSet;

use crate::{
    config::MasterConfig,
    tools::playback::{self, PlaybackAction, PlaybackOutcome},
};

/// Execute a validated playback action in its own Tokio task.
pub(crate) fn spawn_execute(
    tasks: &mut JoinSet<anyhow::Result<PlaybackOutcome>>,
    config: MasterConfig,
    action: PlaybackAction,
    locale: String,
    max_transient_retries: u8,
) {
    tasks.spawn(async move {
        playback::execute(&config, &action, &locale, max_transient_retries).await
    });
}
