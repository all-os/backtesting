use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Request, State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};
use uuid::Uuid;

use crate::{
    config::Config,
    provider,
    store::{CreateOperation, OperationRow, Store},
    workflow::{self, OperationRequest},
};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    token: Arc<str>,
    store: Store,
    bound_session: Arc<Mutex<Option<String>>>,
    cancellations: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    enqueue_lock: Arc<AsyncMutex<()>>,
    heavy_operations: Arc<Semaphore>,
}

impl AppState {
    pub fn new(config: Config, token: String, store: Store) -> Self {
        let permits = config.agent.max_concurrent_heavy_operations;
        Self {
            config: Arc::new(config),
            token: Arc::from(token),
            store,
            bound_session: Arc::new(Mutex::new(None)),
            cancellations: Arc::new(Mutex::new(HashMap::new())),
            enqueue_lock: Arc::new(AsyncMutex::new(())),
            heavy_operations: Arc::new(Semaphore::new(permits)),
        }
    }

    fn bind_session(&self, session_id: &str) -> Result<(), ApiError> {
        let mut bound = self
            .bound_session
            .lock()
            .map_err(|_| ApiError::internal("session state unavailable"))?;
        match bound.as_deref() {
            Some(existing) if existing != session_id => Err(ApiError::not_found()),
            Some(_) => Ok(()),
            None => {
                *bound = Some(session_id.to_owned());
                Ok(())
            }
        }
    }

    fn current_session(&self) -> Option<String> {
        self.bound_session.lock().ok()?.clone()
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    let max_request_bytes = state.config.agent.max_request_body_bytes;
    Router::new()
        .route("/agent/v1/operations", post(create_operation))
        .route("/agent/v1/operations/{operation_id}", get(get_operation))
        .route(
            "/agent/v1/operations/{operation_id}/cancel",
            post(cancel_operation),
        )
        .route(
            "/agent/v1/operations/{operation_id}/approval",
            post(submit_approval),
        )
        .route("/agent/v1/consent", post(set_remote_consent))
        .route("/agent/v1/data", axum::routing::delete(delete_user_data))
        .layer(DefaultBodyLimit::max(max_request_bytes))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state)
}

async fn authenticate(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let token_valid = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|candidate| constant_time_eq(candidate.as_bytes(), state.token.as_bytes()));
    let origin_valid = headers.get(header::ORIGIN).is_none_or(|value| {
        value.to_str().ok() == Some(state.config.agent.allowed_ui_origin.as_str())
    });
    if !token_valid || !origin_valid {
        return ApiError::unauthorized().into_response();
    }
    next.run(request).await
}

async fn create_operation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: OperationRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Request body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if let Err(error) =
        workflow::validate_request(&request, state.config.agent.max_user_message_bytes)
    {
        return ApiError::bad_request(&error.to_string()).into_response();
    }
    if let Err(error) = state.bind_session(&request.session_id) {
        return error.into_response();
    }

    let request_hash = match serde_json::to_vec(&request) {
        Ok(serialized) => provider::sha256_hex(&serialized),
        Err(_) => {
            return ApiError::internal("Could not serialize operation request").into_response();
        }
    };
    let _enqueue_guard = state.enqueue_lock.lock().await;
    match state
        .store
        .find_request(&request.session_id, &request.request_id, &request_hash)
    {
        Ok(Some(existing)) => return accepted_http_response(&existing.operation_id),
        Err(error) => return ApiError::conflict(&error.to_string()).into_response(),
        Ok(None) => {}
    }
    match state.store.count_active_operations() {
        Ok(count) if count >= state.config.agent.max_queued_operations => {
            return ApiError::busy().into_response();
        }
        Err(_) => return ApiError::internal("Could not inspect operation queue").into_response(),
        _ => {}
    }

    let operation_id = Uuid::new_v4().to_string();
    let provider_profile = state.config.active_profile.as_str();
    let (provider_id, model_id, provider_contract) = if provider_profile == "development" {
        (
            "openrouter",
            state.config.profiles.development.openrouter.model.as_str(),
            "openrouter.chat-completions.v1",
        )
    } else {
        (
            "company-api-mock",
            "company-api-mock/fixtures-v1",
            "company-provider.v1",
        )
    };
    let deadline = unix_now().saturating_add(state.config.agent.operation_timeout_seconds as i64);
    match state.store.create_operation(
        &operation_id,
        &request.session_id,
        &request.request_id,
        &request_hash,
        deadline,
        provider_profile,
        provider_id,
        model_id,
        provider_contract,
        &state.config.engine.contract_version,
    ) {
        Ok(CreateOperation::Existing(existing)) => {
            return accepted_http_response(&existing.operation_id);
        }
        Ok(CreateOperation::New) => {}
        Err(error) => return ApiError::conflict(&error.to_string()).into_response(),
    }

    let (cancel_sender, cancel_receiver) = watch::channel(false);
    if let Ok(mut cancellations) = state.cancellations.lock() {
        cancellations.insert(operation_id.clone(), cancel_sender);
    }
    let worker_state = state.clone();
    let worker_operation_id = operation_id.clone();
    tokio::spawn(async move {
        let deadline = deadline.saturating_sub(unix_now()).max(0) as u64;
        let operation = async {
            let permit = tokio::select! {
                _ = wait_for_cancel(cancel_receiver.clone()) => None,
                permit = worker_state.heavy_operations.clone().acquire_owned() => permit.ok(),
            };
            let Some(_permit) = permit else {
                return workflow::WorkflowOutcome::failed(
                    "cancelled",
                    "Operation cancelled.".to_owned(),
                    false,
                );
            };
            workflow::run(
                worker_state.config.clone(),
                worker_state.store.clone(),
                worker_operation_id.clone(),
                request,
                cancel_receiver,
            )
            .await
        };
        let outcome =
            match tokio::time::timeout(std::time::Duration::from_secs(deadline), operation).await {
                Ok(outcome) => outcome,
                Err(_) => workflow::WorkflowOutcome::failed(
                    "operation_timeout",
                    "The operation exceeded its time limit and was cancelled.".to_owned(),
                    true,
                ),
            };
        let _ = worker_state.store.finish(
            &worker_operation_id,
            outcome.status,
            outcome.stage,
            outcome.result.as_ref(),
            outcome.error.as_ref(),
            worker_state.config.agent.approval_ttl_seconds,
        );
        if let Ok(mut cancellations) = worker_state.cancellations.lock() {
            cancellations.remove(&worker_operation_id);
        }
    });

    accepted_http_response(&operation_id)
}

async fn get_operation(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
) -> Response {
    if Uuid::parse_str(&operation_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let mut operation = match state.store.get_operation(&session_id, &operation_id) {
        Ok(Some(operation)) => operation,
        Ok(None) => return ApiError::not_found().into_response(),
        Err(_) => return ApiError::internal("Could not read operation").into_response(),
    };
    if matches!(operation.status.as_str(), "awaiting_user" | "completed")
        && (operation.result.is_none() || operation.deadline_at <= unix_now())
    {
        let _ = state.store.expire_operation(&session_id, &operation_id);
        operation = match state.store.get_operation(&session_id, &operation_id) {
            Ok(Some(operation)) => operation,
            _ => return ApiError::internal("Could not expire operation").into_response(),
        };
    }
    Json(operation_status(&operation)).into_response()
}

async fn cancel_operation(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
) -> Response {
    if Uuid::parse_str(&operation_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let (operation, was_cancelled) = match state.store.cancel(&session_id, &operation_id) {
        Ok(Some(operation)) => operation,
        Ok(None) => return ApiError::not_found().into_response(),
        Err(_) => return ApiError::internal("Could not cancel operation").into_response(),
    };
    if !was_cancelled {
        return ApiError::conflict("Operation has already terminated").into_response();
    }
    if let Ok(cancellations) = state.cancellations.lock()
        && let Some(sender) = cancellations.get(&operation_id)
    {
        let _ = sender.send(true);
    }
    Json(operation_status(&operation)).into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalRequest {
    protocol_version: String,
    decision: String,
    action: String,
    proposal_id: String,
    proposal_sha256: String,
    base_revision: String,
}

async fn submit_approval(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if Uuid::parse_str(&operation_id).is_err() || !is_json(&headers) {
        return ApiError::bad_request("Invalid operation id or content type").into_response();
    }
    let request: ApprovalRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Approval body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if request.protocol_version != "1"
        || !matches!(request.decision.as_str(), "approve" | "reject")
        || !matches!(
            request.action.as_str(),
            "editor.apply" | "backtest.activate"
        )
        || Uuid::parse_str(&request.proposal_id).is_err()
        || !provider::validate_sha256(&request.proposal_sha256)
        || !provider::validate_sha256(&request.base_revision)
    {
        return ApiError::bad_request("Approval fields do not match protocol version 1")
            .into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let decision = request.decision.clone();
    let recorded = state.store.record_approval(
        &session_id,
        &operation_id,
        &request.decision,
        &request.action,
        &request.proposal_id,
        &request.proposal_sha256,
        &request.base_revision,
        state.config.agent.approval_ttl_seconds,
    );
    match recorded {
        Ok(false) => ApiError::not_found().into_response(),
        Ok(true) => Json(json!({
            "protocol_version": "1",
            "operation_id": operation_id,
            "decision": decision,
            "approval_status": if decision == "approve" { "recorded" } else { "rejected" },
        }))
        .into_response(),
        Err(error) => ApiError::conflict(&error.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsentRequest {
    protocol_version: String,
    session_id: String,
    workspace_id: String,
    provider_id: String,
    categories: Vec<String>,
    enabled: bool,
    remember: bool,
}

async fn set_remote_consent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: ConsentRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Consent request is invalid or contains unknown fields")
                .into_response();
        }
    };
    if request.protocol_version != "1"
        || Uuid::parse_str(&request.session_id).is_err()
        || !(2..=128).contains(&request.workspace_id.len())
        || request.provider_id != "openrouter"
        || request.categories.is_empty()
        || request.categories.iter().any(|category| {
            !matches!(
                category.as_str(),
                "user_message" | "source_code" | "market_data" | "results"
            )
        })
    {
        return ApiError::bad_request("Consent fields do not match protocol version 1")
            .into_response();
    }
    if let Err(error) = state.bind_session(&request.session_id) {
        return error.into_response();
    }
    if state.config.active_profile != "development" {
        return ApiError::conflict("Remote consent is unavailable in the production mock profile")
            .into_response();
    }
    let provider_scope = format!(
        "openrouter:{}",
        state.config.profiles.development.openrouter.model
    );
    let unique: std::collections::HashSet<&String> = request.categories.iter().collect();
    if unique.len() != request.categories.len() {
        return ApiError::bad_request("Consent categories must be unique").into_response();
    }
    if state
        .store
        .set_consents(
            &request.workspace_id,
            &provider_scope,
            &request.categories,
            request.enabled,
            request.remember,
        )
        .is_err()
    {
        return ApiError::internal("Could not persist consent").into_response();
    }
    Json(json!({
        "protocol_version": "1",
        "workspace_id": request.workspace_id,
        "provider_id": request.provider_id,
        "categories": request.categories,
        "enabled": request.enabled,
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteDataRequest {
    protocol_version: String,
    session_id: String,
}

async fn delete_user_data(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !state.config.storage.allow_user_deletion {
        return ApiError::conflict("User data deletion is disabled by deployment configuration")
            .into_response();
    }
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: DeleteDataRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Delete request is invalid or contains unknown fields")
                .into_response();
        }
    };
    if request.protocol_version != "1" || Uuid::parse_str(&request.session_id).is_err() {
        return ApiError::bad_request("Delete request fields do not match protocol version 1")
            .into_response();
    }
    if let Err(error) = state.bind_session(&request.session_id) {
        return error.into_response();
    }
    match state.store.delete_user_data() {
        Ok(()) => {
            if let Ok(mut bound) = state.bound_session.lock() {
                *bound = None;
            }
            Json(json!({"protocol_version": "1", "deleted": true})).into_response()
        }
        Err(error) => ApiError::conflict(&error.to_string()).into_response(),
    }
}

async fn wait_for_cancel(mut receiver: watch::Receiver<bool>) {
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            return;
        }
    }
}

#[derive(Serialize)]
struct OperationAccepted {
    protocol_version: &'static str,
    operation_id: String,
    status: &'static str,
}

fn accepted_response(operation_id: &str) -> OperationAccepted {
    OperationAccepted {
        protocol_version: "1",
        operation_id: operation_id.to_owned(),
        status: "queued",
    }
}

fn accepted_http_response(operation_id: &str) -> Response {
    (StatusCode::ACCEPTED, Json(accepted_response(operation_id))).into_response()
}

#[derive(Serialize)]
struct OperationStatus {
    protocol_version: &'static str,
    operation_id: String,
    status: String,
    stage: String,
    progress: u8,
    deadline: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<StatusError>,
}

#[derive(Serialize)]
struct StatusError {
    code: String,
    message: String,
    retryable: bool,
}

fn operation_status(operation: &OperationRow) -> OperationStatus {
    let deadline = DateTime::<Utc>::from_timestamp(operation.deadline_at, 0)
        .unwrap_or_else(Utc::now)
        .to_rfc3339();
    OperationStatus {
        protocol_version: "1",
        operation_id: operation.operation_id.clone(),
        status: operation.status.clone(),
        stage: operation.stage.clone(),
        progress: operation.progress,
        deadline,
        result: operation.result.clone(),
        error: operation.error.as_ref().map(|error| StatusError {
            code: error.code.clone(),
            message: error.message.clone(),
            retryable: error.retryable,
        }),
    }
}

#[derive(Serialize)]
struct ErrorResponse {
    protocol_version: &'static str,
    error: StatusError,
}

struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    retryable: bool,
}

impl ApiError {
    fn unauthorized() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: "Missing or invalid agent session token".to_owned(),
            retryable: false,
        }
    }
    fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: "Resource is not visible to this session".to_owned(),
            retryable: false,
        }
    }
    fn bad_request(message: &str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "bad_request",
            message: message.to_owned(),
            retryable: false,
        }
    }
    fn conflict(message: &str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.to_owned(),
            retryable: false,
        }
    }
    fn busy() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "queue_full",
            message: "Agent operation queue is full".to_owned(),
            retryable: true,
        }
    }
    fn too_large() -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "request_too_large",
            message: "Request body exceeds the configured byte limit".to_owned(),
            retryable: false,
        }
    }
    fn internal(message: &str) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: message.to_owned(),
            retryable: false,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorResponse {
            protocol_version: "1",
            error: StatusError {
                code: self.code.to_owned(),
                message: self.message,
                retryable: self.retryable,
            },
        };
        (self.status, Json(body)).into_response()
    }
}

fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == "application/json" || value.starts_with("application/json;"))
}

fn extract_body(body: Result<Bytes, BytesRejection>) -> Result<Bytes, Response> {
    body.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::too_large().into_response()
        } else {
            ApiError::bad_request("Request body could not be read").into_response()
        }
    })
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let max_length = left.len().max(right.len());
    let mut difference = left.len() ^ right.len();
    for index in 0..max_length {
        let lhs = left.get(index).copied().unwrap_or(0);
        let rhs = right.get(index).copied().unwrap_or(0);
        difference |= (lhs ^ rhs) as usize;
    }
    difference == 0
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    fn test_state() -> Arc<AppState> {
        let config_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("config.example.toml");
        let config = Config::load(&config_path).unwrap();
        let db_path = std::env::temp_dir().join(format!("agent-api-{}.db", Uuid::new_v4()));
        Arc::new(AppState::new(
            config,
            "t".repeat(48),
            Store::open(&db_path, 4_194_304, 64 * 1024 * 1024).unwrap(),
        ))
    }

    #[tokio::test]
    async fn requires_bearer_token_and_rejects_bad_origin() {
        let app = router(test_state());
        let missing = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/operations")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        let wrong_origin = app
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Origin", "https://untrusted.invalid")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong_origin.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn operation_request_is_idempotent_and_bound_to_one_session() {
        let session_id = Uuid::new_v4().to_string();
        let request_id = Uuid::new_v4().to_string();
        let body = json!({
            "protocol_version": "1",
            "session_id": session_id,
            "request_id": request_id,
            "locale": "en",
            "message": "Explain what an indicator is."
        });
        let app = router(test_state());
        let accepted = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Origin", "http://localhost:5173")
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::ACCEPTED);
        let accepted: Value = serde_json::from_slice(
            &axum::body::to_bytes(accepted.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        let operation_id = accepted["operation_id"].as_str().unwrap();

        let duplicate = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(duplicate.status(), StatusCode::ACCEPTED);
        let duplicate: Value = serde_json::from_slice(
            &axum::body::to_bytes(duplicate.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(duplicate["operation_id"], operation_id);

        let other_session = json!({
            "protocol_version": "1",
            "session_id": Uuid::new_v4(),
            "request_id": Uuid::new_v4(),
            "locale": "en",
            "message": "pause"
        });
        let invisible = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(other_session.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(invisible.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn oversized_request_uses_the_versioned_json_error_contract() {
        let app = router(test_state());
        let oversized = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/consent")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(vec![b'x'; 3_211_265]))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(oversized.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["protocol_version"], "1");
        assert_eq!(body["error"]["code"], "request_too_large");
    }

    #[tokio::test]
    async fn one_time_consent_is_explicit_atomic_and_consumed_by_generation() {
        let state = test_state();
        let app = router(state.clone());
        let session_id = Uuid::new_v4().to_string();
        let workspace_id = Uuid::new_v4().to_string();
        let consent = |categories: Vec<&str>| {
            json!({
                "protocol_version": "1",
                "session_id": session_id,
                "workspace_id": workspace_id,
                "provider_id": "openrouter",
                "categories": categories,
                "enabled": true,
                "remember": false
            })
        };
        let duplicate = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/consent")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        consent(vec!["user_message", "user_message"]).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(duplicate.status(), StatusCode::BAD_REQUEST);
        let provider_scope = format!(
            "openrouter:{}",
            state.config.profiles.development.openrouter.model
        );
        assert!(
            !state
                .store
                .authorize_remote_consent(
                    &workspace_id,
                    &provider_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );

        let accepted = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/consent")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        consent(vec!["user_message", "source_code"]).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::OK);
        assert!(
            state
                .store
                .authorize_remote_consent(
                    &workspace_id,
                    &provider_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );
        assert!(
            !state
                .store
                .authorize_remote_consent(
                    &workspace_id,
                    &provider_scope,
                    &["user_message", "source_code"]
                )
                .unwrap()
        );
    }

    #[test]
    fn bearer_comparison_handles_different_lengths() {
        assert!(!constant_time_eq(b"token", b"tokenx"));
        assert!(constant_time_eq(b"token", b"token"));
    }
}
