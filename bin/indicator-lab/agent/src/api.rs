use crate::config::Config;
use crate::session_view::{self, SessionSnapshot, SessionUpdate};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use futures_util::{future::join_all, stream};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap, convert::Infallible, io::Write, path::PathBuf, process::Stdio, sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::Command,
    sync::{Mutex, mpsc, oneshot, watch},
    time::timeout,
};

const API_ADDRESS: &str = "127.0.0.1:3001";
const INTERNAL_CHAT_MODE: &str = "__run_chat";
const MAX_PROMPT_CHARACTERS: usize = 12_000;
const MAX_CONVERSATION_CHARACTERS: usize = 60_000;
const MAX_CONVERSATION_MESSAGES: usize = 100;
const MAX_RETAINED_SESSIONS: usize = 100;
const STOP_DELIVERY_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_COMPLETION_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const MAX_QUICK_EDIT_SOURCE_CHARACTERS: usize = 100_000;

type StopAcknowledgement = oneshot::Sender<std::result::Result<(), String>>;

#[derive(Clone)]
struct ActiveRequestControl {
    stop_sender: mpsc::UnboundedSender<StopAcknowledgement>,
    completion: watch::Receiver<bool>,
}

#[derive(Clone)]
struct ApiState {
    sessions_dir: PathBuf,
    active_requests: Arc<Mutex<HashMap<String, ActiveRequestControl>>>,
    sessions: Arc<Mutex<HashMap<String, watch::Sender<SessionSnapshot>>>>,
}

#[derive(Clone, Copy, Deserialize, JsonSchema, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MessageRole {
    User,
    Assistant,
}

impl MessageRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }
}

impl RequestMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Prototype => "prototype",
            Self::QuickEdit => "quick_edit",
        }
    }
}

#[derive(Clone, Deserialize, JsonSchema, Serialize)]
pub(crate) struct ConversationMessage {
    pub(crate) role: MessageRole,
    pub(crate) content: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct GenerateRequest {
    pub(crate) request_id: String,
    pub(crate) messages: Vec<ConversationMessage>,
    #[serde(default)]
    pub(crate) mode: RequestMode,
    #[serde(default)]
    pub(crate) inputs: HashMap<String, String>,
    #[serde(default)]
    pub(crate) contract_source: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RequestMode {
    #[default]
    Prototype,
    QuickEdit,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum InternalAgentCommand {
    Run { request: GenerateRequest },
    Stop,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateResponse {
    message: String,
    session_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum UiEvent {
    Progress {
        stage: UiProgressStage,
        status: UiProgressStatus,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        attempt: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_attempts: Option<usize>,
    },
    Completed {
        message: String,
        session_id: String,
        operation: RequestMode,
        source: Option<String>,
        original_source: Option<String>,
        contract_path: String,
    },
    SpecificationCreated {
        message: String,
        session_id: String,
        path: String,
        specification: String,
    },
    Blocked {
        message: String,
        session_id: String,
    },
    Rejected {
        message: String,
        session_id: String,
    },
    Cancelled {
        message: String,
        session_id: String,
    },
    Error {
        message: String,
        session_id: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UiProgressStage {
    Preparing,
    RequestReview,
    SourceTranslation,
    Specification,
    MemoryLookup,
    Implementation,
    ContractComposition,
    ContractValidation,
    MemoryStorage,
    QuickEdit,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UiProgressStatus {
    Started,
    Updated,
    Completed,
    Failed,
}

impl UiEvent {
    fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed { .. }
                | Self::Blocked { .. }
                | Self::Rejected { .. }
                | Self::Cancelled { .. }
                | Self::Error { .. }
        )
    }
}

pub(crate) fn emit_ui_event(event: &UiEvent) -> Result<()> {
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, event)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

pub(crate) fn report_ui_progress(
    enabled: bool,
    stage: UiProgressStage,
    status: UiProgressStatus,
    message: impl Into<String>,
    attempt: Option<usize>,
    max_attempts: Option<usize>,
) {
    if enabled
        && let Err(error) = emit_ui_event(&UiEvent::Progress {
            stage,
            status,
            message: message.into(),
            attempt,
            max_attempts,
        })
    {
        eprintln!("[indicator-agent] could not write UI progress event: {error:#}");
    }
}

pub(crate) async fn serve() -> Result<()> {
    let config = Config::from_env().context("could not load agent configuration")?;
    let summary = format!(
        "{}\n{}",
        config.summary(),
        crate::connectors::chat_configuration_summary(&config.chat)
    );
    eprintln!(
        "[indicator-agent] current agent configuration:\n{}",
        summary
    );
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));

    let state = ApiState {
        sessions_dir: repo_root.join("sessions"),
        active_requests: Arc::new(Mutex::new(HashMap::new())),
        sessions: Arc::new(Mutex::new(HashMap::new())),
    };
    let app = Router::new()
        .route(
            "/api/agent/health",
            get(|| async { StatusCode::NO_CONTENT }),
        )
        .route("/api/agent/ui", get(agent_ui_manifest))
        .route("/api/agent/ui/schema", get(agent_ui_schema))
        .route("/api/agent/chat", post(generate_indicator))
        .route("/api/agent/chat/{request_id}", get(get_session))
        .route("/api/agent/chat/{request_id}/events", get(session_events))
        .route("/api/agent/chat/{request_id}/stop", post(stop_indicator))
        .route(
            "/api/agent/sessions/{session_id}/timeline.html",
            get(session_timeline),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind(API_ADDRESS)
        .await
        .with_context(|| format!("could not bind the agent API to {API_ADDRESS}"))?;
    eprintln!("[indicator-agent] UI API listening at http://{API_ADDRESS}");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(state))
        .await
        .context("agent API server stopped unexpectedly")
}

async fn shutdown_signal(state: ApiState) {
    if let Err(error) = tokio::signal::ctrl_c().await {
        eprintln!("[indicator-agent] could not listen for Ctrl+C: {error}");
    } else {
        eprintln!("[indicator-agent] Ctrl+C received; stopping active requests");
    }

    let active_requests = state
        .active_requests
        .lock()
        .await
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let results = join_all(active_requests.into_iter().map(stop_active_request)).await;
    for result in results {
        if let Err(error) = result {
            eprintln!(
                "[indicator-agent] graceful shutdown could not confirm a request stopped: {error}"
            );
        }
    }
}

async fn agent_ui_manifest() -> Json<session_view::AgentUiManifest> {
    Json(session_view::manifest())
}

async fn agent_ui_schema() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "schemaVersion": 1,
        "manifest": schemars::schema_for!(session_view::AgentUiManifest),
        "sessionUpdate": schemars::schema_for!(SessionUpdate),
        "sessionSnapshot": schemars::schema_for!(SessionSnapshot),
    }))
}

async fn get_session(
    State(state): State<ApiState>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<SessionSnapshot>, StatusCode> {
    if !valid_request_id(&raw_id) {
        return Err(StatusCode::NOT_FOUND);
    }

    let sessions = state.sessions.lock().await;
    let snapshot = sessions
        .get(&raw_id)
        .map(|sender| sender.borrow().clone())
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(snapshot))
}

#[derive(Deserialize)]
struct SessionEventsQuery {
    after: Option<u64>,
}

async fn session_events(
    State(state): State<ApiState>,
    AxumPath(raw_id): AxumPath<String>,
    Query(query): Query<SessionEventsQuery>,
) -> Result<Response, StatusCode> {
    if !valid_request_id(&raw_id) {
        return Err(StatusCode::NOT_FOUND);
    }

    let receiver = state
        .sessions
        .lock()
        .await
        .get(&raw_id)
        .map(watch::Sender::subscribe)
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(session_sse_response(receiver, query.after.unwrap_or(0)))
}

async fn generate_indicator(
    State(state): State<ApiState>,
    Json(request): Json<GenerateRequest>,
) -> Result<Response, (StatusCode, Json<GenerateResponse>)> {
    if !valid_request_id(&request.request_id) {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "The chat request identifier is invalid.",
        ));
    }
    let existing_session = state
        .sessions
        .lock()
        .await
        .get(&request.request_id)
        .map(watch::Sender::subscribe);
    if let Some(receiver) = existing_session {
        return Ok(session_sse_response(receiver, 0));
    }

    let conversation_characters = validate_generate_request(&request)
        .map_err(|(status, message)| api_error(status, &message))?;
    eprintln!(
        "[indicator-agent] UI request received ({} messages, {} characters)",
        request.messages.len(),
        conversation_characters
    );

    let request_id = request.request_id.clone();
    let serialized_request = serde_json::to_string(&InternalAgentCommand::Run { request })
        .map_err(|error| {
            eprintln!("[indicator-agent] could not serialize the conversation: {error}");
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The conversation could not be prepared for the indicator agent.",
            )
        })?;
    let executable = std::env::current_exe().map_err(|error| {
        eprintln!("[indicator-agent] could not locate the agent executable: {error}");
        api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The indicator agent could not be started.",
        )
    })?;
    let mut child = Command::new(executable)
        .arg(INTERNAL_CHAT_MODE)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            eprintln!("[indicator-agent] could not run the indicator agent: {error}");
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The indicator agent could not be started.",
            )
        })?;

    let mut stdin = child.stdin.take().expect("child stdin is piped");
    if let Err(error) = async {
        stdin.write_all(serialized_request.as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await
    }
    .await
    {
        let _ = child.start_kill();
        eprintln!("[indicator-agent] could not send conversation to agent: {error}");
        return Err(api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The conversation could not be sent to the indicator agent.",
        ));
    }
    let (stop_sender, mut stop_receiver) = mpsc::unbounded_channel::<StopAcknowledgement>();
    let (completion_sender, completion_receiver) = watch::channel(false);
    let snapshot = SessionSnapshot {
        schema_version: 1,
        run_id: request_id.clone(),
        session_id: None,
        status: "running".to_owned(),
        last_sequence: 0,
        events: Vec::new(),
    };
    let (snapshot_sender, snapshot_receiver) = watch::channel(snapshot);
    {
        let mut active_requests = state.active_requests.lock().await;
        if active_requests.contains_key(&request_id) {
            let _ = child.start_kill();
            return Err(api_error(
                StatusCode::CONFLICT,
                "A chat request with this identifier is already active.",
            ));
        }
        active_requests.insert(
            request_id.clone(),
            ActiveRequestControl {
                stop_sender,
                completion: completion_receiver,
            },
        );
    }
    {
        let mut sessions = state.sessions.lock().await;
        while sessions.len() >= MAX_RETAINED_SESSIONS {
            let completed_id = sessions.iter().find_map(|(id, sender)| {
                (sender.subscribe().borrow().status != "running").then(|| id.clone())
            });
            let Some(completed_id) = completed_id else {
                break;
            };
            sessions.remove(&completed_id);
        }
        sessions.insert(request_id.clone(), snapshot_sender.clone());
    }

    let input_task = tokio::spawn(async move {
        if let Some(acknowledgement) = stop_receiver.recv().await {
            let stop_command = match serde_json::to_vec(&InternalAgentCommand::Stop) {
                Ok(command) => command,
                Err(error) => {
                    eprintln!("[indicator-agent] could not encode stop command: {error}");
                    let _ = acknowledgement.send(Err(error.to_string()));
                    return;
                }
            };
            let write_result = async {
                stdin.write_all(&stop_command).await?;
                stdin.write_all(b"\n").await?;
                stdin.flush().await
            }
            .await;
            if let Err(error) = write_result {
                eprintln!("[indicator-agent] could not send stop command to master: {error}");
                let _ = acknowledgement.send(Err(error.to_string()));
            } else {
                let _ = acknowledgement.send(Ok(()));
            }
        }
    });

    let stdout = child.stdout.take().expect("child stdout is piped");
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr is piped"));
    let event_sender = snapshot_sender.clone();
    let event_run_id = request_id.clone();
    let stdout_task = tokio::spawn(async move {
        let mut stdout = BufReader::new(stdout);
        let mut line = String::new();
        let mut terminal_seen = false;
        loop {
            line.clear();
            match stdout.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) => {
                    eprintln!("[indicator-agent] could not read agent event: {error}");
                    break;
                }
            }

            match serde_json::from_str::<UiEvent>(line.trim()) {
                Ok(agent_event) => {
                    terminal_seen |= agent_event.is_terminal();
                    append_ui_event(&event_sender, &event_run_id, agent_event);
                }
                Err(error) => {
                    eprintln!(
                        "[indicator-agent] ignoring invalid child event ({error}); line={} characters",
                        line.trim().chars().count()
                    );
                }
            }
        }
        terminal_seen
    });
    let stderr_task = tokio::spawn(async move {
        let mut line = Vec::new();
        while stderr.read_until(b'\n', &mut line).await? != 0 {
            eprint!("{}", String::from_utf8_lossy(&line));
            line.clear();
        }
        Ok::<(), std::io::Error>(())
    });

    let task_state = state.clone();
    let task_request_id = request_id.clone();
    let task_snapshot = snapshot_sender.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        let _ = input_task.await;
        let terminal_seen = match stdout_task.await {
            Ok(result) => result,
            Err(error) => {
                eprintln!("[indicator-agent] could not collect agent events: {error}");
                false
            }
        };
        if let Err(error) = stderr_task.await {
            eprintln!("[indicator-agent] could not relay agent logs: {error}");
        }

        if should_emit_missing_result_error(terminal_seen) {
            let message = match status {
                Ok(status) if status.success() => {
                    "The agent ended without a final result.".to_owned()
                }
                Ok(status) => {
                    format!("Indicator workflow failed ({status}). Check the agent logs.")
                }
                Err(error) => format!("The indicator agent stopped unexpectedly: {error}"),
            };
            append_ui_event(
                &task_snapshot,
                &task_request_id,
                UiEvent::Error {
                    message,
                    session_id: None,
                },
            );
        }
        task_state
            .active_requests
            .lock()
            .await
            .remove(&task_request_id);
        let _ = completion_sender.send(true);
    });

    Ok(session_sse_response(snapshot_receiver, 0))
}

fn append_ui_event(sender: &watch::Sender<SessionSnapshot>, run_id: &str, event: UiEvent) -> bool {
    let (session_id, status, terminal, blocks) = session_view_for_event(event);
    let mut appended_terminal = false;
    sender.send_modify(|snapshot| {
        let sequence = snapshot.last_sequence + 1;
        snapshot.last_sequence = sequence;
        if session_id.is_some() {
            snapshot.session_id.clone_from(&session_id);
        }
        snapshot.status.clone_from(&status);
        appended_terminal = terminal;
        snapshot.events.push(SessionUpdate {
            schema_version: 1,
            run_id: run_id.to_owned(),
            sequence,
            session_id: session_id.clone().or_else(|| snapshot.session_id.clone()),
            status: status.clone(),
            terminal,
            blocks: blocks.clone(),
        });
    });
    appended_terminal
}

fn session_view_for_event(
    event: UiEvent,
) -> (Option<String>, String, bool, Vec<serde_json::Value>) {
    use serde_json::json;

    match event {
        UiEvent::Progress {
            stage,
            status,
            message,
            attempt,
            max_attempts,
        } => {
            let (stage_id, label) = progress_stage_presentation(stage);
            let mut step = json!({
                "id": stage_id,
                "label": label,
                "status": progress_status_id(status),
                "message": message,
            });
            if let Some(attempt) = attempt {
                step["attempt"] = json!(attempt);
            }
            if let Some(max_attempts) = max_attempts {
                step["maxAttempts"] = json!(max_attempts);
            }
            (
                None,
                "running".to_owned(),
                false,
                vec![json!({
                    "kind": "progress",
                    "title": "Session progress",
                    "steps": [step],
                })],
            )
        }
        UiEvent::SpecificationCreated {
            message,
            session_id,
            path,
            specification,
        } => (
            Some(session_id),
            "running".to_owned(),
            false,
            vec![json!({
                "kind": "document",
                "title": "Technical specification",
                "message": message,
                "format": "markdown",
                "content": specification,
                "path": path,
            })],
        ),
        UiEvent::Completed {
            message,
            session_id,
            operation,
            source,
            original_source,
            contract_path,
        } => {
            let operation_id = operation.as_str();
            let has_output = source.is_some();
            let source = source.unwrap_or_default();
            let result_block = if operation == RequestMode::QuickEdit {
                let actions = if has_output {
                    json!([
                        { "id": "apply_edit", "label": "Apply edit" },
                        { "id": "download", "label": "Download .ts" }
                    ])
                } else {
                    json!([])
                };
                json!({
                    "kind": "diff",
                    "title": "Quick Edit result",
                    "message": message,
                    "before": original_source.unwrap_or_default(),
                    "after": source,
                    "path": contract_path,
                    "actions": actions,
                })
            } else {
                let actions = if has_output {
                    json!([
                        { "id": "load_source", "label": "Load into editor" },
                        { "id": "download", "label": "Download .ts" }
                    ])
                } else {
                    json!([])
                };
                json!({
                    "kind": "artifact",
                    "title": "Generated indicator",
                    "message": message,
                    "mediaType": "text/typescript",
                    "content": source,
                    "path": contract_path,
                    "actions": actions,
                })
            };
            (
                Some(session_id.clone()),
                "succeeded".to_owned(),
                true,
                vec![
                    json!({
                        "kind": "notice",
                        "status": "succeeded",
                        "text": message,
                        "operation": operation_id,
                    }),
                    result_block,
                    json!({
                        "kind": "link",
                        "label": "Open session timeline",
                        "url": format!("/api/agent/sessions/{session_id}/timeline.html"),
                    }),
                ],
            )
        }
        UiEvent::Blocked {
            message,
            session_id,
        } => (
            Some(session_id),
            "blocked".to_owned(),
            true,
            vec![json!({
                "kind": "notice",
                "status": "blocked",
                "text": message,
            })],
        ),
        UiEvent::Rejected {
            message,
            session_id,
        } => (
            Some(session_id),
            "rejected".to_owned(),
            true,
            vec![json!({
                "kind": "notice",
                "status": "rejected",
                "text": message,
            })],
        ),
        UiEvent::Cancelled {
            message,
            session_id,
        } => (
            Some(session_id),
            "cancelled".to_owned(),
            true,
            vec![json!({
                "kind": "notice",
                "status": "cancelled",
                "text": message,
            })],
        ),
        UiEvent::Error {
            message,
            session_id,
        } => (
            session_id,
            "failed".to_owned(),
            true,
            vec![json!({
                "kind": "notice",
                "status": "failed",
                "text": message,
            })],
        ),
    }
}

fn progress_stage_presentation(stage: UiProgressStage) -> (&'static str, &'static str) {
    let id = match stage {
        UiProgressStage::Preparing => "preparing",
        UiProgressStage::RequestReview => "request_review",
        UiProgressStage::SourceTranslation => "source_translation",
        UiProgressStage::Specification => "specification",
        UiProgressStage::MemoryLookup => "memory_lookup",
        UiProgressStage::Implementation => "implementation",
        UiProgressStage::ContractComposition => "contract_composition",
        UiProgressStage::ContractValidation => "contract_validation",
        UiProgressStage::MemoryStorage => "memory_storage",
        UiProgressStage::QuickEdit => "quick_edit",
    };
    (id, session_view::progress_stage_label(id))
}

fn progress_status_id(status: UiProgressStatus) -> &'static str {
    match status {
        UiProgressStatus::Started => "started",
        UiProgressStatus::Updated => "updated",
        UiProgressStatus::Completed => "completed",
        UiProgressStatus::Failed => "failed",
    }
}

fn session_sse_response(
    receiver: watch::Receiver<SessionSnapshot>,
    after_sequence: u64,
) -> Response {
    let event_stream = stream::unfold(
        (receiver, after_sequence),
        |(mut receiver, mut cursor)| async move {
            loop {
                let snapshot = receiver.borrow().clone();
                if let Some(update) = snapshot
                    .events
                    .iter()
                    .find(|update| update.sequence > cursor)
                    .cloned()
                {
                    cursor = update.sequence;
                    let event = Event::default()
                        .id(cursor.to_string())
                        .json_data(update)
                        .ok()?;
                    return Some((Ok::<Event, Infallible>(event), (receiver, cursor)));
                }

                if snapshot.status != "running" || receiver.changed().await.is_err() {
                    return None;
                }
            }
        },
    );
    Sse::new(event_stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("working"),
        )
        .into_response()
}

fn validate_generate_request(
    request: &GenerateRequest,
) -> std::result::Result<usize, (StatusCode, String)> {
    if request.messages.is_empty() || request.messages.len() > MAX_CONVERSATION_MESSAGES {
        return Err((
            StatusCode::BAD_REQUEST,
            "The conversation must contain between 1 and 100 messages.".to_owned(),
        ));
    }

    let Some(current_message) = request.messages.last() else {
        return Err((
            StatusCode::BAD_REQUEST,
            "Enter an indicator request to continue.".to_owned(),
        ));
    };
    if current_message.role != MessageRole::User {
        return Err((
            StatusCode::BAD_REQUEST,
            "The latest conversation message must be from the user.".to_owned(),
        ));
    }

    let prompt = current_message.content.trim();
    if prompt.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Enter an indicator request to continue.".to_owned(),
        ));
    }
    if prompt.chars().count() > MAX_PROMPT_CHARACTERS {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "The request is too long. Keep it under 12,000 characters.".to_owned(),
        ));
    }

    let conversation_characters = request
        .messages
        .iter()
        .map(|message| message.content.chars().count())
        .sum::<usize>();
    if conversation_characters > MAX_CONVERSATION_CHARACTERS {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "The conversation is too long. Start a new chat or remove older messages.".to_owned(),
        ));
    }

    let contract_source = request
        .inputs
        .get("contract_source")
        .map(String::as_str)
        .or(request.contract_source.as_deref());
    match (request.mode, contract_source) {
        (RequestMode::Prototype, Some(_)) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Prototype requests must not include contract_source.".to_owned(),
            ));
        }
        (RequestMode::QuickEdit, None) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Quick Edit requires a contract source.".to_owned(),
            ));
        }
        (RequestMode::QuickEdit, Some(source)) if source.trim().is_empty() => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Quick Edit requires a non-empty contract source.".to_owned(),
            ));
        }
        (RequestMode::QuickEdit, Some(source))
            if source.chars().count() > MAX_QUICK_EDIT_SOURCE_CHARACTERS =>
        {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "The contract source exceeds the 100,000 character limit.".to_owned(),
            ));
        }
        _ => {}
    }

    Ok(conversation_characters)
}

async fn stop_indicator(
    State(state): State<ApiState>,
    AxumPath(request_id): AxumPath<String>,
) -> StatusCode {
    if !valid_request_id(&request_id) {
        return StatusCode::BAD_REQUEST;
    }

    let active_request = state.active_requests.lock().await.get(&request_id).cloned();
    match active_request {
        Some(active_request) => match stop_active_request(active_request).await {
            Ok(()) => StatusCode::ACCEPTED,
            Err(error) if error == "stop completion timed out" => {
                eprintln!(
                    "[indicator-agent] {request_id}: stop was requested but completion was not confirmed"
                );
                StatusCode::GATEWAY_TIMEOUT
            }
            Err(error) => {
                eprintln!("[indicator-agent] {request_id}: could not stop active request: {error}");
                StatusCode::INTERNAL_SERVER_ERROR
            }
        },
        None => StatusCode::NO_CONTENT,
    }
}

async fn stop_active_request(
    mut active_request: ActiveRequestControl,
) -> std::result::Result<(), &'static str> {
    let (acknowledgement, response) = oneshot::channel();
    if active_request.stop_sender.send(acknowledgement).is_err() {
        return wait_for_request_completion_with_timeout(&mut active_request.completion).await;
    }
    match timeout(STOP_DELIVERY_TIMEOUT, response).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(_))) => return Err("worker could not receive the stop command"),
        Ok(Err(_)) => {
            return wait_for_request_completion_with_timeout(&mut active_request.completion).await;
        }
        Err(_) => return Err("stop command delivery timed out"),
    }

    wait_for_request_completion_with_timeout(&mut active_request.completion).await
}

async fn wait_for_request_completion_with_timeout(
    receiver: &mut watch::Receiver<bool>,
) -> std::result::Result<(), &'static str> {
    match timeout(
        STOP_COMPLETION_TIMEOUT,
        wait_for_request_completion(receiver),
    )
    .await
    {
        Ok(true) => Ok(()),
        Ok(false) => Err("worker completion channel closed"),
        Err(_) => Err("stop completion timed out"),
    }
}

async fn wait_for_request_completion(receiver: &mut watch::Receiver<bool>) -> bool {
    loop {
        if *receiver.borrow_and_update() {
            return true;
        }
        if receiver.changed().await.is_err() {
            return false;
        }
    }
}

fn should_emit_missing_result_error(terminal_seen: bool) -> bool {
    !terminal_seen
}

fn api_error(status: StatusCode, message: &str) -> (StatusCode, Json<GenerateResponse>) {
    (
        status,
        Json(GenerateResponse {
            message: message.to_owned(),
            session_id: None,
        }),
    )
}

async fn session_timeline(
    State(state): State<ApiState>,
    AxumPath(session_id): AxumPath<String>,
) -> Result<Response, StatusCode> {
    if !valid_session_id(&session_id) {
        return Err(StatusCode::NOT_FOUND);
    }

    let contents = tokio::fs::read(state.sessions_dir.join(session_id).join("timeline.html"))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    Ok((
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        Body::from(contents),
    )
        .into_response())
}

fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 128
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_request_id(request_id: &str) -> bool {
    !request_id.is_empty()
        && request_id.len() <= 128
        && request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_messages_preserve_their_roles() {
        let request: GenerateRequest = serde_json::from_str(
            r#"{"request_id":"test-request","messages":[{"role":"user","content":"first"},{"role":"assistant","content":"reply"},{"role":"user","content":"follow-up"}]}"#,
        )
        .unwrap();

        assert_eq!(request.messages[0].role.as_str(), "user");
        assert_eq!(request.messages[1].role.as_str(), "assistant");
        assert_eq!(request.messages[2].content, "follow-up");
        assert_eq!(request.request_id, "test-request");
    }

    #[test]
    fn internal_agent_commands_are_line_protocol_messages() {
        let run_command = InternalAgentCommand::Run {
            request: GenerateRequest {
                request_id: "request-123".to_owned(),
                messages: vec![ConversationMessage {
                    role: MessageRole::User,
                    content: "Create an indicator".to_owned(),
                }],
                mode: RequestMode::default(),
                inputs: HashMap::new(),
                contract_source: None,
            },
        };
        let run_json = serde_json::to_value(run_command).unwrap();
        assert_eq!(run_json["type"], "run");
        assert_eq!(run_json["request"]["request_id"], "request-123");

        let stop_json = serde_json::to_value(InternalAgentCommand::Stop).unwrap();
        assert_eq!(stop_json["type"], "stop");
    }

    #[test]
    fn request_ids_are_limited_to_safe_path_characters() {
        assert!(valid_request_id("request-123"));
        assert!(!valid_request_id(""));
        assert!(!valid_request_id("request/123"));
    }

    #[tokio::test]
    async fn stop_endpoint_forwards_stop_to_the_active_master() {
        let state = ApiState {
            sessions_dir: PathBuf::new(),
            active_requests: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(Mutex::new(HashMap::new())),
        };
        let (stop_sender, mut stop_receiver) = mpsc::unbounded_channel::<StopAcknowledgement>();
        let (completion_sender, completion_receiver) = watch::channel(false);
        state.active_requests.lock().await.insert(
            "request-123".to_owned(),
            ActiveRequestControl {
                stop_sender,
                completion: completion_receiver,
            },
        );

        let mut stop_task = tokio::spawn(stop_indicator(
            State(state),
            AxumPath("request-123".to_owned()),
        ));
        let acknowledgement = stop_receiver.recv().await.unwrap();
        acknowledgement.send(Ok(())).unwrap();
        assert!(
            timeout(Duration::from_millis(10), &mut stop_task)
                .await
                .is_err()
        );
        completion_sender.send(true).unwrap();
        let status = stop_task.await.unwrap();

        assert_eq!(status, StatusCode::ACCEPTED);
    }

    #[test]
    fn ui_events_are_tagged_for_sse_streaming() {
        let event = UiEvent::Completed {
            message: "Done".to_owned(),
            session_id: "test-session".to_owned(),
            operation: RequestMode::Prototype,
            source: Some("export function calculate() {}".to_owned()),
            original_source: None,
            contract_path: "sessions/test-session/indicator/contract.ts".to_owned(),
        };
        let encoded = serde_json::to_string(&event).unwrap();
        assert!(encoded.starts_with(r#"{"type":"completed""#));
        assert!(event.is_terminal());
        let progress = serde_json::to_value(UiEvent::Progress {
            stage: UiProgressStage::RequestReview,
            status: UiProgressStatus::Started,
            message: "Checking the indicator request…".to_owned(),
            attempt: Some(1),
            max_attempts: Some(2),
        })
        .unwrap();
        assert_eq!(progress["type"], "progress");
        assert_eq!(progress["stage"], "request_review");
        assert_eq!(progress["status"], "started");
        assert_eq!(progress["attempt"], 1);
        assert_eq!(progress["max_attempts"], 2);
        assert!(
            !UiEvent::SpecificationCreated {
                message: "Specification saved.".to_owned(),
                session_id: "test-session".to_owned(),
                path: "sessions/test-session/spec.md".to_owned(),
                specification: "# RSI".to_owned(),
            }
            .is_terminal()
        );
        assert!(
            UiEvent::Cancelled {
                message: "Stopped.".to_owned(),
                session_id: "test-session".to_owned(),
            }
            .is_terminal()
        );
        assert!(
            !UiEvent::Progress {
                stage: UiProgressStage::Implementation,
                status: UiProgressStatus::Started,
                message: "Working".to_owned(),
                attempt: None,
                max_attempts: None,
            }
            .is_terminal()
        );
        assert!(!should_emit_missing_result_error(true));
        assert!(should_emit_missing_result_error(false));
    }

    #[test]
    fn ui_manifest_is_versioned_and_supplies_modes_and_progress_labels() {
        let manifest = session_view::manifest();
        assert_eq!(manifest.schema_version, 1);
        assert_eq!(manifest.title, "AI agent");
        assert_eq!(manifest.composer.modes[0].id, "prototype");
        assert_eq!(manifest.composer.modes[1].id, "quick_edit");
        assert_eq!(
            manifest
                .composer
                .modes
                .iter()
                .find(|mode| mode.id == "quick_edit")
                .and_then(|mode| mode.inputs.first())
                .map(|input| input.source.as_str()),
            Some("editor_source")
        );
        assert!(manifest.progress_stages.iter().any(|stage| {
            stage.id == "contract_validation" && stage.label == "Contract validation"
        }));
    }

    #[test]
    fn session_updates_use_generic_blocks_and_server_supplied_labels() {
        let (_, status, terminal, blocks) = session_view_for_event(UiEvent::Progress {
            stage: UiProgressStage::ContractValidation,
            status: UiProgressStatus::Started,
            message: "Checking the generated contract.".to_owned(),
            attempt: Some(1),
            max_attempts: Some(2),
        });
        assert_eq!(status, "running");
        assert!(!terminal);
        assert_eq!(blocks[0]["kind"], "progress");
        assert_eq!(blocks[0]["steps"][0]["id"], "contract_validation");
        assert_eq!(blocks[0]["steps"][0]["label"], "Contract validation");

        let (_, status, terminal, blocks) = session_view_for_event(UiEvent::Completed {
            message: "Validated.".to_owned(),
            session_id: "session-1".to_owned(),
            operation: RequestMode::QuickEdit,
            source: Some("new source".to_owned()),
            original_source: Some("old source".to_owned()),
            contract_path: "sessions/session-1/indicator/contract.ts".to_owned(),
        });
        assert_eq!(status, "succeeded");
        assert!(terminal);
        assert_eq!(blocks[1]["kind"], "diff");
        assert_eq!(blocks[1]["before"], "old source");
        assert_eq!(blocks[1]["after"], "new source");
        assert_eq!(
            blocks[2]["url"],
            "/api/agent/sessions/session-1/timeline.html"
        );
    }

    #[tokio::test]
    async fn session_snapshots_retain_updates_for_reconnecting_clients() {
        let snapshot = SessionSnapshot {
            schema_version: 1,
            run_id: "run-1".to_owned(),
            session_id: None,
            status: "running".to_owned(),
            last_sequence: 0,
            events: Vec::new(),
        };
        let (sender, receiver) = watch::channel(snapshot);
        append_ui_event(
            &sender,
            "run-1",
            UiEvent::Progress {
                stage: UiProgressStage::Preparing,
                status: UiProgressStatus::Started,
                message: "Starting.".to_owned(),
                attempt: None,
                max_attempts: None,
            },
        );
        append_ui_event(
            &sender,
            "run-1",
            UiEvent::Cancelled {
                message: "Stopped.".to_owned(),
                session_id: "session-1".to_owned(),
            },
        );

        let snapshot = receiver.borrow().clone();
        assert_eq!(snapshot.last_sequence, 2);
        assert_eq!(snapshot.status, "cancelled");
        assert_eq!(snapshot.events[0].sequence, 1);
        assert_eq!(snapshot.events[1].sequence, 2);
        assert!(snapshot.events[1].terminal);
    }

    #[tokio::test]
    async fn session_event_stream_replays_only_updates_after_the_saved_cursor() {
        let snapshot = SessionSnapshot {
            schema_version: 1,
            run_id: "run-1".to_owned(),
            session_id: Some("session-1".to_owned()),
            status: "succeeded".to_owned(),
            last_sequence: 2,
            events: vec![
                SessionUpdate {
                    schema_version: 1,
                    run_id: "run-1".to_owned(),
                    sequence: 1,
                    session_id: Some("session-1".to_owned()),
                    status: "running".to_owned(),
                    terminal: false,
                    blocks: vec![serde_json::json!({"kind": "progress"})],
                },
                SessionUpdate {
                    schema_version: 1,
                    run_id: "run-1".to_owned(),
                    sequence: 2,
                    session_id: Some("session-1".to_owned()),
                    status: "succeeded".to_owned(),
                    terminal: true,
                    blocks: vec![serde_json::json!({"kind": "notice"})],
                },
            ],
        };
        let (_sender, receiver) = watch::channel(snapshot);
        let response = session_sse_response(receiver, 1);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();

        assert!(!body.contains("id: 1"));
        assert!(body.contains("id: 2"));
        assert!(body.contains(r#""sequence":2"#));
        assert!(body.contains(r#""terminal":true"#));
    }

    #[test]
    fn request_modes_default_and_validate_contract_source_without_normalizing_it() {
        let legacy: GenerateRequest = serde_json::from_str(
            r#"{"request_id":"legacy","messages":[{"role":"user","content":"Create an indicator"}]}"#,
        )
        .unwrap();
        assert_eq!(legacy.mode, RequestMode::Prototype);
        assert!(legacy.contract_source.is_none());
        assert!(validate_generate_request(&legacy).is_ok());

        let source = " \nexport function run(context) { return context.ChartGenerator; }\n ";
        let quick = GenerateRequest {
            request_id: "quick".to_owned(),
            messages: vec![ConversationMessage {
                role: MessageRole::User,
                content: "Add a title".to_owned(),
            }],
            mode: RequestMode::QuickEdit,
            inputs: HashMap::from([("contract_source".to_owned(), source.to_owned())]),
            contract_source: None,
        };
        assert!(validate_generate_request(&quick).is_ok());
        assert_eq!(
            quick.inputs.get("contract_source").map(String::as_str),
            Some(source)
        );

        let mut missing_source = quick.clone();
        missing_source.inputs.clear();
        assert_eq!(
            validate_generate_request(&missing_source).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );

        let mut prototype_with_source = legacy;
        prototype_with_source.contract_source = Some("export {}".to_owned());
        assert_eq!(
            validate_generate_request(&prototype_with_source)
                .unwrap_err()
                .0,
            StatusCode::BAD_REQUEST
        );

        let mut blank_source = quick.clone();
        blank_source
            .inputs
            .insert("contract_source".to_owned(), " \n\t".to_owned());
        assert_eq!(
            validate_generate_request(&blank_source).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );

        let mut oversized = quick;
        oversized.inputs.insert(
            "contract_source".to_owned(),
            "é".repeat(MAX_QUICK_EDIT_SOURCE_CHARACTERS + 1),
        );
        assert_eq!(
            validate_generate_request(&oversized).unwrap_err().0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }
}
