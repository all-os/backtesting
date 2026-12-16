use std::sync::Arc;

use crate::state::{AppState, FinishIdRequest};
use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn start(
    State(state): State<Arc<AppState>>,
    Json(request): Json<super::IdempotencyRequest>,
) -> Response {
    let request_id = match super::parse_idempotency_key(&request.idempotency_key) {
        Ok(request_id) => request_id,
        Err(error) => {
            return (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })).into_response();
        }
    };
    match state.start_finish(request_id).await {
        Ok(progress) => Json(progress).into_response(),
        Err(error) => {
            let message = format!("{error:#}");
            let status = if message.contains("already running")
                || message.contains("already at the end")
                || message.contains("pending operation")
                || message.contains("not ready")
            {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(ErrorResponse { error: message })).into_response()
        }
    }
}

pub async fn cancel(
    State(state): State<Arc<AppState>>,
    Json(request): Json<FinishIdRequest>,
) -> Response {
    match state.cancel_finish(request.finish_id).await {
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
