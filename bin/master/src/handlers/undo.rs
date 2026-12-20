use std::sync::Arc;

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{handlers::parse_idempotency_key, state::AppState};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UndoRequest {
    idempotency_key: String,
    expected_backtest_id: String,
    expected_revision_id: String,
    target_revision_id: String,
}

#[derive(serde::Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn undo(
    State(state): State<Arc<AppState>>,
    Json(request): Json<UndoRequest>,
) -> Response {
    if !valid_revision_id(&request.expected_revision_id)
        || !valid_revision_id(&request.target_revision_id)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "revision IDs must be 'builtin' or lowercase SHA-256 hashes".to_string(),
            }),
        )
            .into_response();
    }

    let request_id = match parse_idempotency_key(&request.idempotency_key) {
        Ok(request_id) => request_id,
        Err(error) => {
            return (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })).into_response();
        }
    };
    let expected_backtest_id = match Uuid::parse_str(&request.expected_backtest_id) {
        Ok(backtest_id) => backtest_id,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    error: "expected_backtest_id must be a UUID".to_string(),
                }),
            )
                .into_response();
        }
    };

    match state
        .undo_revision(
            request_id,
            expected_backtest_id,
            &request.expected_revision_id,
            &request.target_revision_id,
        )
        .await
    {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(error) => undo_error_response(format!("{error:#}")),
    }
}

fn valid_revision_id(value: &str) -> bool {
    value == "builtin"
        || (value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()))
}

fn undo_error_response(error: String) -> Response {
    let status = if error.contains("timed out waiting") {
        StatusCode::SERVICE_UNAVAILABLE
    } else if error.contains("undo")
        || error.contains("active revision changed")
        || error.contains("active backtest changed")
        || error.contains("cannot replace the backtest")
        || error.contains("pending")
    {
        StatusCode::CONFLICT
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(ErrorResponse { error })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revision_ids_are_builtin_or_lowercase_sha256() {
        assert!(valid_revision_id("builtin"));
        assert!(valid_revision_id(&"a".repeat(64)));
        assert!(!valid_revision_id(&"A".repeat(64)));
        assert!(!valid_revision_id("custom"));
    }
}
