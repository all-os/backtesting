use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::watch;
use uuid::Uuid;

use crate::{
    config::Config,
    provider::{self, ProviderError},
    store::{OperationErrorRow, Store},
    subagents,
    tools::{
        backtest_status,
        playback::{self, PlaybackAction},
    },
    utils::{contains_secret_material, sha256_hex, validate_sha256},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperationRequest {
    pub protocol_version: String,
    pub session_id: String,
    pub request_id: String,
    pub locale: String,
    pub message: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub editor_snapshot: Option<EditorSnapshot>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditorSnapshot {
    pub workspace_revision: String,
    pub files: Vec<EditorFile>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditorFile {
    pub path: String,
    pub content: String,
    pub sha256: String,
    pub monaco_version: u64,
    pub dirty: bool,
}

pub struct WorkflowOutcome {
    pub status: &'static str,
    pub stage: &'static str,
    pub result: Option<Value>,
    pub error: Option<OperationErrorRow>,
}

pub async fn run(
    config: Arc<Config>,
    store: Store,
    operation_id: String,
    request: OperationRequest,
    mut cancellation: watch::Receiver<bool>,
) -> WorkflowOutcome {
    let task = async {
        store.mark_running(&operation_id)?;
        store.update_stage(&operation_id, "interpret", 10)?;
        if backtest_status::is_status_request(&request.message) {
            return run_backtest_status(
                &config,
                &store,
                &operation_id,
                &request,
                &mut cancellation,
            )
            .await;
        }
        match playback::resolve_playback_intent(&request.message) {
            playback::PlaybackIntentResolution::Action(action) => {
                return run_playback(&config, &operation_id, &request, action, &mut cancellation)
                    .await;
            }
            playback::PlaybackIntentResolution::Clarification => {
                if playback::should_try_model_intent(&request.message) {
                    return run_playback_intent_fallback(
                        &config,
                        &store,
                        &operation_id,
                        &request,
                        &mut cancellation,
                    )
                    .await;
                }
                return Ok(playback_clarification(&request.locale));
            }
            playback::PlaybackIntentResolution::NotPlayback => {}
        }
        run_generation(&config, &store, &operation_id, &request, &mut cancellation).await
    };

    match tokio::time::timeout(
        Duration::from_secs(config.agent.operation_timeout_seconds),
        task,
    )
    .await
    {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => WorkflowOutcome::failed(
            "workflow_failed",
            localize(&request.locale, &format!("Operation failed: {error:#}")),
            false,
        ),
        Err(_) => WorkflowOutcome::failed(
            "operation_timeout",
            localize(
                &request.locale,
                "The operation exceeded its time limit and was cancelled.",
            ),
            true,
        ),
    }
}

async fn run_backtest_status(
    config: &Config,
    store: &Store,
    operation_id: &str,
    request: &OperationRequest,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    store.update_stage(operation_id, "status", 30)?;
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed(
                "cancelled",
                localize(&request.locale, "Operation cancelled."),
                false,
            ))
        }
        result = backtest_status::execute(&config.master, &request.locale) => {
            match result {
                Ok(message) => Ok(WorkflowOutcome {
                    status: "completed",
                    stage: "completed",
                    result: Some(json!({"kind": "message", "message": message})),
                    error: None,
                }),
                Err(_) => Ok(WorkflowOutcome::failed(
                    "master_unavailable",
                    if request.locale.to_lowercase().starts_with("es") {
                        "No pude consultar el estado actual del backtest en Master.".to_owned()
                    } else {
                        "Could not read the current backtest status from Master.".to_owned()
                    },
                    true,
                )),
            }
        }
    }
}

async fn run_playback(
    config: &Config,
    operation_id: &str,
    request: &OperationRequest,
    action: PlaybackAction,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    let action = match action.resolve_batch_percent() {
        Ok(action) => action,
        Err(message) => {
            return Ok(WorkflowOutcome::failed(
                "invalid_batch_percentage",
                localize(&request.locale, message),
                false,
            ));
        }
    };
    if let PlaybackAction::Speed(speed) = &action
        && !(1..=100).contains(speed)
    {
        return Ok(WorkflowOutcome::failed(
            "invalid_speed",
            localize(&request.locale, "Speed must be between 1 and 100."),
            false,
        ));
    }
    if let PlaybackAction::Batch(batch) = &action
        && !(1..=100_000).contains(batch)
    {
        return Ok(WorkflowOutcome::failed(
            "invalid_batch_size",
            localize(&request.locale, "Batch size must be between 1 and 100000."),
            false,
        ));
    }
    // `execute` performs only the specific operation the parser recognized and
    // returns success only after Master has accepted it.
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed("cancelled", localize(&request.locale, "Operation cancelled."), false))
        }
        result = playback::execute(
            &config.master,
            &action,
            &request.locale,
            config.agent.max_transient_retries,
        ) => {
            match result {
                Ok(outcome) => {
                    let mut playback = json!({
                        "action": outcome.action,
                        "success": outcome.success,
                        "message": outcome.message,
                    });
                    if let Some(speed) = outcome.speed {
                        playback["speed"] = json!(speed);
                    }
                    if let Some(batch_size) = outcome.batch_size {
                        playback["batch_size"] = json!(batch_size);
                    }
                    let message = playback["message"].as_str().unwrap_or_default().to_owned();
                    let result = json!({"kind": "playback", "message": message, "playback": playback});
                    let _ = operation_id;
                    Ok(WorkflowOutcome {
                        status: "completed",
                        stage: "completed",
                        result: Some(result),
                        error: None,
                    })
                }
                Err(error) => Ok(WorkflowOutcome::failed(
                    "master_rejected",
                    localize(&request.locale, &format!("Master did not confirm the requested action: {error}")),
                    true,
                )),
            }
        }
    }
}

async fn run_playback_intent_fallback(
    config: &Config,
    store: &Store,
    operation_id: &str,
    request: &OperationRequest,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    if config.active_profile != "development"
        || !config.profiles.development.remote_generation_enabled
        || contains_secret_material(&request.message)
    {
        return Ok(playback_clarification(&request.locale));
    }

    let workspace_id = request
        .workspace_id
        .as_deref()
        .unwrap_or(&request.session_id);
    let provider_config = &config.profiles.development.openrouter;
    let provider_scope = format!("openrouter:{}", provider_config.model);
    store.revoke_stale_model_consents(workspace_id, &provider_scope)?;
    if !store.authorize_remote_consent(workspace_id, &provider_scope, &["user_message"])? {
        return Ok(WorkflowOutcome::failed(
            "remote_consent_required",
            localized_intent_consent_message(&request.locale),
            false,
        ));
    }

    let api_key = match std::env::var(&provider_config.api_key_env) {
        Ok(key) if !key.trim().is_empty() => key,
        _ => return Ok(playback_clarification(&request.locale)),
    };
    store.update_stage(operation_id, "intent", 15)?;
    let classification = subagents::interpret_playback_intent(
        provider_config,
        &api_key,
        &request.locale,
        &request.message,
        config.agent.max_provider_response_bytes,
        provider_config.max_context_tokens,
    );
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed(
                "cancelled",
                localize(&request.locale, "Operation cancelled."),
                false,
            ))
        }
        result = classification => {
            match result {
                Ok(Some(action)) => {
                    run_playback(config, operation_id, request, action, cancellation).await
                }
                Ok(None) | Err(_) => Ok(playback_clarification(&request.locale)),
            }
        }
    }
}

fn playback_clarification(locale: &str) -> WorkflowOutcome {
    let message = if locale.to_lowercase().starts_with("es") {
        "Detecté una solicitud de reproducción, pero no pude interpretar el control o su valor. Aclara la acción y el valor; por ejemplo, «batch 1000» o «velocidad 20»."
    } else {
        "I detected a playback request, but could not interpret its control or value. Please clarify the action and value, for example “batch 1000” or “speed 20”."
    };
    WorkflowOutcome {
        status: "completed",
        stage: "completed",
        result: Some(json!({"kind": "message", "message": message})),
        error: None,
    }
}

fn localized_intent_consent_message(locale: &str) -> String {
    if locale.to_lowercase().starts_with("es") {
        "Para interpretar este control de reproducción con el modelo, habilita el envío del texto de tu solicitud a OpenRouter. No se enviarán código, datos de mercado ni resultados."
            .to_owned()
    } else {
        "To interpret this playback control with the model, enable sending your request text to OpenRouter. No code, market data, or results will be sent."
            .to_owned()
    }
}

async fn run_generation(
    config: &Config,
    store: &Store,
    operation_id: &str,
    request: &OperationRequest,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    if config.active_profile == "production_mock" {
        return Ok(WorkflowOutcome::failed(
            "real_generation_not_configured",
            localize(
                &request.locale,
                "Real generation is not configured in the production mock profile.",
            ),
            false,
        ));
    }
    if !config.profiles.development.remote_generation_enabled {
        return Ok(WorkflowOutcome::failed(
            "generation_disabled",
            localize(
                &request.locale,
                "Remote generation is disabled by deployment configuration.",
            ),
            false,
        ));
    }
    if contains_secret_material(&request.message) {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_request",
            localize(
                &request.locale,
                "A likely credential was detected; the request was not sent to a remote provider.",
            ),
            false,
        ));
    }
    let workspace_id = request
        .workspace_id
        .as_deref()
        .unwrap_or(&request.session_id);
    let provider_scope = format!(
        "openrouter:{}",
        config.profiles.development.openrouter.model
    );
    store.revoke_stale_model_consents(workspace_id, &provider_scope)?;
    let Some(snapshot) = request.editor_snapshot.as_ref() else {
        return Ok(WorkflowOutcome::failed(
            "editor_snapshot_required",
            localize(
                &request.locale,
                "Open indicators.ts in the editor and provide its current snapshot before requesting a proposal.",
            ),
            false,
        ));
    };
    if !validate_sha256(&snapshot.workspace_revision) {
        return Ok(WorkflowOutcome::failed(
            "invalid_editor_snapshot",
            localize(&request.locale, "The editor workspace revision is invalid."),
            false,
        ));
    }
    let Some(file) = snapshot
        .files
        .iter()
        .find(|file| file.path == "indicators.ts")
    else {
        return Ok(WorkflowOutcome::failed(
            "indicator_file_required",
            localize(
                &request.locale,
                "The editor snapshot must include indicators.ts.",
            ),
            false,
        ));
    };
    if file.content.len() > config.knowledge.max_source_bytes_per_file
        || !validate_sha256(&file.sha256)
        || sha256_hex(file.content.as_bytes()) != file.sha256
        || file.monaco_version == 0
    {
        return Ok(WorkflowOutcome::failed(
            "invalid_editor_snapshot",
            localize(
                &request.locale,
                "The indicators.ts editor snapshot failed its integrity checks.",
            ),
            false,
        ));
    }
    if contains_secret_material(&file.content) {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_source",
            localize(
                &request.locale,
                "A likely credential was detected in indicators.ts; the source was not sent.",
            ),
            false,
        ));
    }
    store.update_stage(operation_id, "knowledge", 25)?;
    let fragments = store.search_knowledge(
        &request.message,
        config.knowledge.max_retrieved_fragments,
        config.knowledge.max_fragment_bytes,
    )?;
    let fragments: Vec<String> = fragments
        .into_iter()
        .filter(|fragment| !contains_secret_material(fragment))
        .collect();
    if !store.authorize_remote_consent(
        workspace_id,
        &provider_scope,
        &["user_message", "source_code"],
    )? {
        return Ok(WorkflowOutcome::failed(
            "remote_consent_required",
            localized_consent_message(&request.locale, "user_message and source_code"),
            false,
        ));
    }
    // Read the credential only after the fixed development profile and explicit
    // workspace/provider/data-category consent have been checked.
    let api_key = match std::env::var(&config.profiles.development.openrouter.api_key_env) {
        Ok(key) if !key.trim().is_empty() => key,
        _ => {
            return Ok(WorkflowOutcome::failed(
                "provider_not_configured",
                localize(
                    &request.locale,
                    "OpenRouter generation is unavailable because its credential is not configured.",
                ),
                false,
            ));
        }
    };
    store.update_stage(operation_id, "provider", 45)?;
    let config_provider = config.profiles.development.openrouter.clone();
    let request_id = request.request_id.clone();
    let locale = request.locale.clone();
    let message = request.message.clone();
    let workspace_revision = snapshot.workspace_revision.clone();
    let content = file.content.clone();
    let content_hash = file.sha256.clone();
    let monaco_version = file.monaco_version;
    let max_response_bytes = config.agent.max_provider_response_bytes;
    let max_context_tokens = config.profiles.development.openrouter.max_context_tokens;
    let provider_future = provider::generate_indicator(
        &config_provider,
        &api_key,
        &request_id,
        &locale,
        &message,
        &workspace_revision,
        &content,
        &content_hash,
        monaco_version,
        &fragments,
        max_response_bytes,
        max_context_tokens,
    );
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed("cancelled", localize(&request.locale, "Operation cancelled."), false))
        }
        generated = provider_future => {
            match generated {
                Ok(generated) => {
                    if let Some(proposal) = generated.proposal {
                        if request.locale.to_lowercase().starts_with("es") {
                            // Required exact Spanish approval wording in the MVP.
                            let message = format!("{}\n¿Quieres que lo aplique?", proposal.summary);
                            let value = json!({"kind": "proposal", "message": message, "proposal": proposal});
                            return Ok(WorkflowOutcome {
                                status: "awaiting_user",
                                stage: "awaiting_user",
                                result: Some(value),
                                error: None,
                            });
                        }
                        let value = json!({
                            "kind": "proposal",
                            "message": generated.message,
                            "proposal": proposal,
                        });
                        Ok(WorkflowOutcome {
                            status: "awaiting_user",
                            stage: "awaiting_user",
                            result: Some(value),
                            error: None,
                        })
                    } else {
                        Ok(WorkflowOutcome {
                            status: "completed",
                            stage: "completed",
                            result: Some(json!({
                                "kind": "message",
                                "message": generated.message,
                            })),
                            error: None,
                        })
                    }
                }
                Err(error) => Ok(provider_failure(&request.locale, error)),
            }
        }
    }
}

fn provider_failure(locale: &str, error: ProviderError) -> WorkflowOutcome {
    WorkflowOutcome::failed(
        error.code,
        localize(locale, &error.message),
        error.retryable,
    )
}

fn localized_consent_message(locale: &str, category: &str) -> String {
    if locale.to_lowercase().starts_with("es") {
        format!(
            "La generación remota está deshabilitada. Antes de enviar tu mensaje, el código de indicators.ts y fragmentos de referencias técnicas locales a OpenRouter, habilita explícitamente el consentimiento para los datos «{category}» en este workspace."
        )
    } else {
        format!(
            "Remote generation is disabled. Explicitly enable OpenRouter consent for the {category} data category in this workspace before this request, indicators.ts source and relevant local technical-reference excerpts can be sent."
        )
    }
}

fn localize(locale: &str, english: &str) -> String {
    if locale.to_lowercase().starts_with("es") {
        match english {
            "Operation cancelled." => "Operación cancelada.".to_owned(),
            "Speed must be between 1 and 100." => {
                "La velocidad debe estar entre 1 y 100.".to_owned()
            }
            "Batch size must be between 1 and 100000." => {
                "El tamaño del lote debe estar entre 1 y 100000.".to_owned()
            }
            "Batch percentage must be between 1 and 100." => {
                "El porcentaje del batch debe estar entre 1 y 100.".to_owned()
            }
            _ => english.to_owned(),
        }
    } else {
        english.to_owned()
    }
}

impl WorkflowOutcome {
    pub(crate) fn failed(code: &str, message: String, retryable: bool) -> Self {
        Self {
            status: if code == "cancelled" {
                "cancelled"
            } else {
                "failed"
            },
            stage: if code == "cancelled" {
                "cancelled"
            } else {
                "failed"
            },
            result: None,
            error: Some(OperationErrorRow {
                code: code.to_owned(),
                message,
                retryable,
            }),
        }
    }
}

pub fn validate_request(request: &OperationRequest, max_message_bytes: usize) -> Result<()> {
    if request.protocol_version != "1" {
        anyhow::bail!("unsupported protocol_version");
    }
    Uuid::parse_str(&request.session_id)
        .map_err(|_| anyhow::anyhow!("session_id must be a UUID"))?;
    Uuid::parse_str(&request.request_id)
        .map_err(|_| anyhow::anyhow!("request_id must be a UUID"))?;
    if request.locale.len() < 2 || request.locale.len() > 64 {
        anyhow::bail!("locale length is outside the supported range");
    }
    if request.message.trim().is_empty() || request.message.len() > max_message_bytes {
        anyhow::bail!("message is empty or exceeds the configured byte limit");
    }
    if let Some(workspace_id) = &request.workspace_id {
        if workspace_id.len() < 2 || workspace_id.len() > 128 {
            anyhow::bail!("workspace_id length is outside the supported range");
        }
    }
    if let Some(snapshot) = &request.editor_snapshot {
        if snapshot.files.is_empty() || snapshot.files.len() > 2 {
            anyhow::bail!("editor_snapshot must contain one or two files");
        }
        let mut paths = std::collections::HashSet::new();
        for file in &snapshot.files {
            if file.path != "indicators.ts" && file.path != "strategy.ts" {
                anyhow::bail!("editor_snapshot contains a path outside the edit allowlist");
            }
            if !paths.insert(file.path.as_str()) {
                anyhow::bail!("editor_snapshot contains a duplicate path");
            }
            if file.content.len() > 262_144
                || !validate_sha256(&file.sha256)
                || sha256_hex(file.content.as_bytes()) != file.sha256
                || file.monaco_version == 0
            {
                anyhow::bail!("editor_snapshot contains invalid file metadata");
            }
        }
    }
    Ok(())
}
