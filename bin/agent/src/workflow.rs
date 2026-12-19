use anyhow::Result;
use backtesting_memory::{EmbeddingVector, GLOBAL_MEMORY_OWNER_ID, MemoryStore};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, task::JoinSet};
use uuid::Uuid;

use crate::{
    config::Config,
    embeddings::EmbeddingClient,
    engine_validation,
    provider::ProviderError,
    store::{OperationErrorRow, Store},
    subagents,
    subagents::intent::IntentAnalysis,
    tools::playback::PlaybackAction,
    utils::{contains_secret_material, sha256_hex, validate_sha256},
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConversationRole {
    User,
    Assistant,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ConversationMessage {
    pub id: String,
    pub role: ConversationRole,
    pub text: String,
}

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
    /// Loaded by the API from the persisted session transcript, never trusted from the client.
    #[serde(skip)]
    pub conversation_history: Vec<ConversationMessage>,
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
    memory_store: MemoryStore,
    embedding_client: Option<EmbeddingClient>,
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
            request.conversation_history.clone(),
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
                run_generation(
                    &config,
                    &store,
                    &memory_store,
                    embedding_client.as_ref(),
                    &operation_id,
                    &request,
                    &mut cancellation,
                )
                .await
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
    memory_store: &MemoryStore,
    embedding_client: Option<&EmbeddingClient>,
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
    if request
        .conversation_history
        .iter()
        .any(|message| contains_secret_material(&message.text))
    {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_conversation",
            localize(
                &request.locale,
                "A likely credential was detected in the conversation history; it was not sent to a remote provider.",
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
    let memories = retrieve_memories(
        memory_store,
        embedding_client,
        &config.memory,
        &request.message,
    )
    .await;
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
    let config_provider = config.profiles.development.openrouter.clone();
    let request_id = request.request_id.clone();
    let locale = request.locale.clone();
    let message = request.message.clone();
    let workspace_revision = snapshot.workspace_revision.clone();
    let base_content = file.content.clone();
    let base_content_hash = file.sha256.clone();
    let monaco_version = file.monaco_version;
    let max_response_bytes = config.agent.max_provider_response_bytes;
    let max_context_tokens = config.profiles.development.openrouter.max_context_tokens;
    let mut candidate_content = base_content.clone();
    let mut validation_errors = Vec::new();
    let mut validation_attempt = 0usize;

    loop {
        if contains_secret_material(&candidate_content) {
            return Ok(WorkflowOutcome::failed(
                "possible_secret_in_candidate",
                localize(
                    &request.locale,
                    "A likely credential was detected in the generated candidate; it was not validated or sent for another repair.",
                ),
                false,
            ));
        }
        store.update_stage(
            operation_id,
            if validation_errors.is_empty() {
                "provider"
            } else {
                "repairing"
            },
            (50 + validation_attempt.saturating_mul(15).min(45)) as u8,
        )?;
        let mut tasks = JoinSet::new();
        subagents::indicators::spawn_generate(
            &mut tasks,
            config_provider.clone(),
            api_key.clone(),
            request_id.clone(),
            locale.clone(),
            message.clone(),
            request.conversation_history.clone(),
            workspace_revision.clone(),
            base_content.clone(),
            base_content_hash.clone(),
            monaco_version,
            candidate_content.clone(),
            validation_errors.clone(),
            fragments.clone(),
            memories.clone(),
            max_response_bytes,
            max_context_tokens,
        );
        let generated = tokio::select! {
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            generated = tasks.join_next() => {
                match generated {
                    Some(Ok(Ok(generated))) => generated,
                    Some(Ok(Err(error))) => return Ok(provider_failure(&request.locale, error)),
                    Some(Err(_)) | None => {
                        return Ok(WorkflowOutcome::failed(
                            "indicator_subagent_failed",
                            localize(&request.locale, "The indicator assistant could not complete the request."),
                            true,
                        ));
                    }
                }
            }
        };

        let Some(proposal) = generated.proposal else {
            return Ok(WorkflowOutcome {
                status: "completed",
                stage: "completed",
                result: Some(json!({
                    "kind": "message",
                    "message": generated.message,
                })),
                error: None,
            });
        };
        let Some(next_candidate) = generated.candidate_content else {
            return Ok(WorkflowOutcome::failed(
                "provider_output_invalid",
                localize(
                    &request.locale,
                    "The indicator assistant returned a proposal without candidate source.",
                ),
                false,
            ));
        };
        if next_candidate.len() > config.knowledge.max_source_bytes_per_file {
            return Ok(WorkflowOutcome::failed(
                "provider_output_invalid",
                localize(
                    &request.locale,
                    "The generated indicator exceeds the configured source size limit.",
                ),
                false,
            ));
        }
        if contains_secret_material(&next_candidate) {
            return Ok(WorkflowOutcome::failed(
                "possible_secret_in_candidate",
                localize(
                    &request.locale,
                    "A likely credential was detected in the generated candidate; it was not validated or sent for another repair.",
                ),
                false,
            ));
        }

        store.update_stage(
            operation_id,
            "engine_validation",
            (60 + validation_attempt.saturating_mul(15).min(38)) as u8,
        )?;
        let validation = tokio::select! {
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            validation = engine_validation::validate_indicator_candidate(
                &config.engine,
                &workspace_revision,
                &next_candidate,
            ) => validation,
        };
        let validation = match validation {
            Ok(validation) => validation,
            Err(error) => {
                let message = if request.locale.to_lowercase().starts_with("es") {
                    format!("No se pudo completar la validación del Engine: {error:#}")
                } else {
                    format!("Engine validation could not be completed: {error:#}")
                };
                return Ok(WorkflowOutcome::failed(
                    "engine_validation_unavailable",
                    message,
                    true,
                ));
            }
        };
        if validation.valid {
            let message = if request.locale.to_lowercase().starts_with("es") {
                format!(
                    "{}\nEl indicador pasó la validación del motor. ¿Quieres que lo aplique?",
                    proposal.summary
                )
            } else {
                format!(
                    "{}\nThe indicator passed Engine validation. Do you want me to apply it?",
                    proposal.summary
                )
            };
            let value = json!({
                "kind": "proposal",
                "message": message,
                "proposal": proposal,
            });
            return Ok(WorkflowOutcome {
                status: "awaiting_user",
                stage: "awaiting_user",
                result: Some(value),
                error: None,
            });
        }

        if validation.errors.is_empty()
            || validation
                .errors
                .iter()
                .any(|error| contains_secret_material(error))
        {
            return Ok(WorkflowOutcome::failed(
                "engine_validation_failed",
                localize(
                    &request.locale,
                    "Engine rejected the indicator but returned diagnostics that cannot be safely used for an automatic repair.",
                ),
                false,
            ));
        }
        if validation
            .errors
            .iter()
            .any(|error| error.contains("strategy.ts") || error.starts_with("Aggregator:"))
        {
            return Ok(WorkflowOutcome::failed(
                "workspace_validation_failed",
                localize(
                    &request.locale,
                    "Engine found validation errors outside indicators.ts; fix the strategy or timeframe configuration before requesting this indicator again.",
                ),
                false,
            ));
        }
        candidate_content = next_candidate;
        validation_errors = validation.errors;
        validation_attempt = validation_attempt.saturating_add(1);
    }
}

async fn retrieve_memories(
    memory_store: &MemoryStore,
    embedding_client: Option<&EmbeddingClient>,
    memory_config: &crate::config::MemoryConfig,
    query: &str,
) -> Vec<String> {
    let mut query_embedding: Option<EmbeddingVector> = None;
    if let Some(client) = embedding_client {
        match client.embed(&[query.to_owned()]).await {
            Ok(mut embeddings) => query_embedding = embeddings.pop(),
            Err(_) => {
                eprintln!("local query embedding failed; falling back to FTS5 memory search");
            }
        }

        if query_embedding.is_some() {
            match memory_store.missing_embeddings(
                GLOBAL_MEMORY_OWNER_ID,
                client.model_id(),
                client.model_revision(),
            ) {
                Ok(missing) => {
                    for batch in missing.chunks(32) {
                        let inputs: Vec<String> = batch
                            .iter()
                            .map(|memory| format!("{}\n{}", memory.title, memory.content))
                            .collect();
                        let vectors = match client.embed(&inputs).await {
                            Ok(vectors) if vectors.len() == batch.len() => vectors,
                            _ => {
                                eprintln!(
                                    "local memory reindex failed; continuing with available vectors"
                                );
                                break;
                            }
                        };
                        for (memory, embedding) in batch.iter().zip(vectors.iter()) {
                            if memory_store
                                .save_embedding(GLOBAL_MEMORY_OWNER_ID, &memory.id, embedding)
                                .is_err()
                            {
                                eprintln!("could not persist a local memory embedding");
                            }
                        }
                    }
                }
                Err(_) => eprintln!("could not check local memory embedding status"),
            }
        }
    }

    match memory_store.search_hybrid(
        GLOBAL_MEMORY_OWNER_ID,
        query,
        query_embedding.as_ref(),
        memory_config.minimum_similarity,
        4,
        8192,
    ) {
        Ok(memories) => memories
            .into_iter()
            .filter(|memory| {
                !contains_secret_material(&memory.title)
                    && !contains_secret_material(&memory.content)
            })
            .map(|memory| format!("{}\n{}", memory.title, memory.content))
            .collect(),
        Err(_) => {
            eprintln!("local memory retrieval failed; generation will continue without memories");
            Vec::new()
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
            "A likely credential was detected in the generated candidate; it was not validated or sent for another repair." => {
                "Se detectó una posible credencial en el código generado; no se validó ni se envió para otra corrección.".to_owned()
            }
            "The indicator assistant returned a proposal without candidate source." => {
                "El asistente de indicadores devolvió una propuesta sin código candidato.".to_owned()
            }
            "The generated indicator exceeds the configured source size limit." => {
                "El indicador generado supera el límite de tamaño configurado.".to_owned()
            }
            "Engine rejected the indicator but returned diagnostics that cannot be safely used for an automatic repair." => {
                "El Engine rechazó el indicador, pero devolvió diagnósticos que no se pueden usar de forma segura para corregirlo automáticamente.".to_owned()
            }
            "Engine found validation errors outside indicators.ts; fix the strategy or timeframe configuration before requesting this indicator again." => {
                "El Engine encontró errores de validación fuera de indicators.ts; corrige la estrategia o la configuración de timeframes antes de volver a pedir este indicador.".to_owned()
            }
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
