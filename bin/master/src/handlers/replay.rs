use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{handlers::parse_idempotency_key, state::AppState};

#[derive(Deserialize)]
pub struct StartReplayRequest {
    idempotency_key: String,
    target_index: usize,
}

#[derive(serde::Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn start(
    State(state): State<Arc<AppState>>,
    Json(request): Json<StartReplayRequest>,
) -> Response {
    let idempotency_key = match parse_idempotency_key(&request.idempotency_key) {
        Ok(id) => id,
        Err(error) => {
            return (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })).into_response();
        }
    };
    match state
        .start_replay_to(idempotency_key, request.target_index)
        .await
    {
        Ok(progress) => Json(progress).into_response(),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(ErrorResponse {
                error: format!("{error:#}"),
            }),
        )
            .into_response(),
    }
}

pub async fn progress(State(state): State<Arc<AppState>>, Path(replay_id): Path<Uuid>) -> Response {
    match state.replay_progress(replay_id).await {
        Ok(progress) => Json(progress).into_response(),
        Err(error) => (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

pub async fn cancel(State(state): State<Arc<AppState>>, Path(replay_id): Path<Uuid>) -> Response {
    match state.cancel_replay(replay_id).await {
        Ok(progress) => Json(progress).into_response(),
        Err(error) => (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}
