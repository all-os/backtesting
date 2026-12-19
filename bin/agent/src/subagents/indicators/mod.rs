use tokio::task::JoinSet;

use crate::{
    config::OpenRouterConfig,
    provider::{self, GeneratedResponse, ProviderError},
};

/// Generate a response/proposal in an isolated Tokio subagent task.
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_generate(
    tasks: &mut JoinSet<std::result::Result<GeneratedResponse, ProviderError>>,
    config: OpenRouterConfig,
    api_key: String,
    request_id: String,
    locale: String,
    user_message: String,
    base_revision: String,
    content: String,
    content_hash: String,
    monaco_version: u64,
    knowledge: Vec<String>,
    max_response_bytes: usize,
    max_context_tokens: u32,
) {
    tasks.spawn(async move {
        provider::generate_indicator(
            &config,
            &api_key,
            &request_id,
            &locale,
            &user_message,
            &base_revision,
            &content,
            &content_hash,
            monaco_version,
            &knowledge,
            max_response_bytes,
            max_context_tokens,
        )
        .await
    });
}
