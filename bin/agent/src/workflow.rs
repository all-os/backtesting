use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, task::JoinSet};
use uuid::Uuid;

use crate::{
    config::Config,
    provider::ProviderError,
    store::{OperationErrorRow, Store},
    subagents,
    subagents::intent::IntentAnalysis,
    tools::playback::PlaybackAction,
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
        let mut intent_tasks = JoinSet::new();
        subagents::intent::spawn_analysis(
            &mut intent_tasks,
            config.clone(),
            request.locale.clone(),
            request.message.clone(),
        );
        let analysis = tokio::select! {
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            result = intent_tasks.join_next() => {
                match result {
                    Some(Ok(analysis)) => analysis,
                    Some(Err(_)) | None => {
                        return Ok(WorkflowOutcome::failed(
                            "intent_subagent_failed",
                            localize(&request.locale, "Could not interpret the request."),
                            true,
                        ));
                    }
                }
            }
        };
        store.update_stage(&operation_id, "plan", 20)?;

        match analysis {
            IntentAnalysis::BacktestStatus => {
                run_backtest_status(&config, &store, &operation_id, &request, &mut cancellation)
                    .await
            }
            IntentAnalysis::Playback(action) => {
                run_playback(
                    &config,
                    &store,
                    &operation_id,
                    &request,
                    action,
                    &mut cancellation,
                )
                .await
            }
            IntentAnalysis::IndicatorAssistant => {
                run_generation(&config, &store, &operation_id, &request, &mut cancellation).await
            }
            IntentAnalysis::Clarification => Ok(playback_clarification(&request.locale)),
        }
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
    store.update_stage(operation_id, "status", 35)?;
    let mut tasks = JoinSet::new();
    subagents::status::spawn_read(&mut tasks, config.master.clone(), request.locale.clone());
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed(
                "cancelled",
                localize(&request.locale, "Operation cancelled."),
                false,
            ))
        }
        result = tasks.join_next() => {
            let result = match result {
                Some(Ok(result)) => result,
                Some(Err(_)) | None => Err(anyhow::anyhow!("status subagent task failed")),
            };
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
    store: &Store,
    operation_id: &str,
    request: &OperationRequest,
    action: PlaybackAction,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    store.update_stage(operation_id, "playback", 35)?;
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
    // The subagent performs only the validated action and returns success only
    // after Master has accepted it.
    let mut tasks = JoinSet::new();
    subagents::playback::spawn_execute(
        &mut tasks,
        config.master.clone(),
        action,
        request.locale.clone(),
        config.agent.max_transient_retries,
    );
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed("cancelled", localize(&request.locale, "Operation cancelled."), false))
        }
        result = tasks.join_next() => {
            let result = match result {
                Some(Ok(result)) => result,
                Some(Err(_)) | None => Err(anyhow::anyhow!("playback subagent task failed")),
            };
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
    // Read the credential only after the fixed development profile, request,
    // source snapshot, and secret checks have passed.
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
    store.update_stage(operation_id, "provider", 50)?;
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
    let mut tasks = JoinSet::new();
    subagents::indicators::spawn_generate(
        &mut tasks,
        config_provider,
        api_key,
        request_id,
        locale,
        message,
        workspace_revision,
        content,
        content_hash,
        monaco_version,
        fragments,
        max_response_bytes,
        max_context_tokens,
    );
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed("cancelled", localize(&request.locale, "Operation cancelled."), false))
        }
        generated = tasks.join_next() => {
            let generated = match generated {
                Some(Ok(Ok(generated))) => generated,
                Some(Ok(Err(error))) => return Ok(provider_failure(&request.locale, error)),
                Some(Err(_)) | None => {
                    return Ok(WorkflowOutcome::failed(
                        "indicator_subagent_failed",
                        localize(&request.locale, "The indicator assistant could not complete the request."),
                        true,
                    ));
                }
            };
            match generated {
                generated => {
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
