use tokio::task::JoinSet;

use crate::{
    config::OpenRouterConfig,
    provider::{self, GeneratedResponse, ProviderError},
    workflow::ConversationMessage,
};

/// Generate a response/proposal in an isolated Tokio subagent task.
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_generate(
    tasks: &mut JoinSet<std::result::Result<GeneratedResponse, ProviderError>>,
    config: OpenRouterConfig,
    api_key: String,
    request_id: String,
    locale: String,
    current_backtest: String,
    user_message: String,
    conversation_history: Vec<ConversationMessage>,
    base_revision: String,
    base_content: String,
    base_content_hash: String,
    monaco_version: u64,
    candidate_content: String,
    validation_errors: Vec<String>,
    knowledge: Vec<String>,
    memories: Vec<String>,
    max_response_bytes: usize,
    max_context_tokens: u32,
) {
    tasks.spawn(async move {
        provider::generate_indicator(
            &config,
            &api_key,
            &request_id,
            &locale,
            &current_backtest,
            &user_message,
            &conversation_history,
            &base_revision,
            &base_content,
            &base_content_hash,
            monaco_version,
            &candidate_content,
            &validation_errors,
            &knowledge,
            &memories,
            max_response_bytes,
            max_context_tokens,
        )
        .await
    });
}
