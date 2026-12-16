use std::sync::Arc;

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::{dataset, state::AppState};

#[derive(Deserialize)]
pub struct CreateBacktestRequest {
    symbol: String,
    idempotency_key: String,
    #[serde(default)]
    revision_id: Option<String>,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn create_backtest(
    State(state): State<Arc<AppState>>,
    Json(request): Json<CreateBacktestRequest>,
) -> Response {
    let symbol = request.symbol.trim().to_ascii_uppercase();
    let revision_id = request.revision_id.unwrap_or_else(|| "builtin".to_string());
    if !valid_revision_id(&revision_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "revision_id must be 'builtin' or a lowercase SHA-256 hash".to_string(),
            }),
        )
            .into_response();
    }
    let request_id = match super::parse_idempotency_key(&request.idempotency_key) {
        Ok(request_id) => request_id,
        Err(error) => {
            return (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })).into_response();
        }
    };

    match state
        .activation_result_for_revision(request_id, &symbol, &revision_id)
        .await
    {
        Ok(Some(view)) => return (StatusCode::CREATED, Json(view)).into_response(),
        Ok(None) => {}
        Err(error) => return activation_error_response(error.to_string()),
    }

    let path = match AppState::dataset_path(&symbol) {
        Ok(path) => path,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    error: error.to_string(),
                }),
            )
                .into_response();
        }
    };

    match state
        .activate_revision_from_memory(request_id, symbol.clone(), revision_id.clone())
        .await
    {
        Ok(Some(view)) => return (StatusCode::CREATED, Json(view)).into_response(),
        Ok(None) => {}
        Err(error) => return activation_error_response(format!("{error:#}")),
    }

    if !path.is_file() {
        return (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: format!("dataset for symbol '{symbol}' was not found"),
            }),
        )
            .into_response();
    }

    let loaded = match tokio::task::spawn_blocking(move || dataset::read_dataset(&path)).await {
        Ok(Ok(loaded)) => loaded,
        Ok(Err(error)) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrorResponse {
                    error: format!("invalid Parquet dataset: {error:#}"),
                }),
            )
                .into_response();
        }
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    error: format!("dataset loader failed: {error}"),
                }),
            )
                .into_response();
        }
    };

    match state
        .activate_revision(request_id, symbol, loaded, revision_id)
        .await
    {
        Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
        Err(error) => activation_error_response(format!("{error:#}")),
    }
}

fn valid_revision_id(value: &str) -> bool {
    value == "builtin"
        || (value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()))
}

fn activation_error_response(error: String) -> Response {
    let status = if error.contains("timed out waiting") {
        StatusCode::SERVICE_UNAVAILABLE
    } else if error.contains("idempotency_key") || error.contains("already awaiting engine_state") {
        StatusCode::CONFLICT
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(ErrorResponse { error })).into_response()
}
