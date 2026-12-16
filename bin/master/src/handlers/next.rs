use std::sync::Arc;

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;

use crate::state::AppState;

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn next(
    State(state): State<Arc<AppState>>,
    Json(request): Json<super::IdempotencyRequest>,
) -> Response {
    let request_id = match super::parse_idempotency_key(&request.idempotency_key) {
        Ok(request_id) => request_id,
        Err(error) => {
            return (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })).into_response();
        }
    };
    match state.navigate_next(request_id).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => {
            let status = if error.to_string().contains("timed out waiting") {
                StatusCode::SERVICE_UNAVAILABLE
            } else if error.to_string().contains("engine operation failed") {
                StatusCode::BAD_GATEWAY
            } else {
                StatusCode::CONFLICT
            };
            (
                status,
                Json(ErrorResponse {
                    error: error.to_string(),
                }),
            )
                .into_response()
        }
    }
}
