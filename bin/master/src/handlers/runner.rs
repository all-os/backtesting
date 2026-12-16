use std::sync::Arc;

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::state::{AppState, ReplayRunnerProgressRequest, RunnerProgressRequest};

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

#[derive(Serialize)]
struct ProgressResponse {
    #[serde(rename = "continue")]
    should_continue: bool,
}

#[derive(Deserialize)]
pub struct RunnerFailureRequest {
    finish_id: uuid::Uuid,
    claim_token: uuid::Uuid,
    error: String,
}

#[derive(Deserialize)]
pub struct ReplayRunnerFailureRequest {
    replay_id: uuid::Uuid,
    claim_token: uuid::Uuid,
    error: String,
}

#[derive(Deserialize)]
pub struct RunnerHeartbeatRequest {
    finish_id: uuid::Uuid,
    claim_token: uuid::Uuid,
}

#[derive(Deserialize)]
pub struct ReplayRunnerHeartbeatRequest {
    replay_id: uuid::Uuid,
    claim_token: uuid::Uuid,
}

#[derive(Deserialize)]
pub struct RunnerCompleteRequest {
    finish_id: uuid::Uuid,
    claim_token: uuid::Uuid,
}

pub async fn job(State(state): State<Arc<AppState>>) -> Response {
    match state.claim_finish_job().await {
        Ok(Some(job)) => Json(job).into_response(),
        Ok(None) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => internal_error(error),
    }
}

pub async fn replay_job(State(state): State<Arc<AppState>>) -> Response {
    match state.claim_replay_job().await {
        Ok(Some(job)) => Json(job).into_response(),
        Ok(None) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => internal_error(error),
    }
}

pub async fn heartbeat(
    State(state): State<Arc<AppState>>,
    Json(request): Json<RunnerHeartbeatRequest>,
) -> Response {
    match state
        .heartbeat_finish_runner(request.finish_id, request.claim_token)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => conflict(error),
    }
}

pub async fn replay_heartbeat(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ReplayRunnerHeartbeatRequest>,
) -> Response {
    match state
        .heartbeat_replay_runner(request.replay_id, request.claim_token)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => conflict(error),
    }
}

pub async fn progress(
    State(state): State<Arc<AppState>>,
    Json(request): Json<RunnerProgressRequest>,
) -> Response {
    match state.apply_runner_progress(request).await {
        Ok(should_continue) => Json(ProgressResponse { should_continue }).into_response(),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

pub async fn replay_progress(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ReplayRunnerProgressRequest>,
) -> Response {
    match state.apply_replay_runner_progress(request).await {
        Ok(should_continue) => Json(ProgressResponse { should_continue }).into_response(),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

pub async fn fail(
    State(state): State<Arc<AppState>>,
    Json(request): Json<RunnerFailureRequest>,
) -> Response {
    match state
        .fail_finish(request.finish_id, request.claim_token, request.error)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => conflict(error),
    }
}

pub async fn replay_fail(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ReplayRunnerFailureRequest>,
) -> Response {
    match state
        .fail_replay(request.replay_id, request.claim_token, request.error)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => conflict(error),
    }
}

pub async fn complete(
    State(state): State<Arc<AppState>>,
    Json(request): Json<RunnerCompleteRequest>,
) -> Response {
    match state
        .complete_finish(request.finish_id, request.claim_token)
        .await
    {
        Ok(progress) => Json(progress).into_response(),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

fn conflict(error: anyhow::Error) -> Response {
    (
        StatusCode::CONFLICT,
        Json(ErrorResponse {
            error: error.to_string(),
        }),
    )
        .into_response()
}

fn internal_error(error: anyhow::Error) -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(ErrorResponse {
            error: format!("{error:#}"),
        }),
    )
        .into_response()
}
