use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;

use crate::state::AppState;

#[derive(Serialize)]
struct DatasetListResponse {
    symbols: Vec<String>,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: &'static str,
}

pub async fn list() -> Response {
    match tokio::task::spawn_blocking(AppState::available_datasets).await {
        Ok(Ok(symbols)) => Json(DatasetListResponse { symbols }).into_response(),
        Ok(Err(_)) | Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorResponse {
                error: "could not list available datasets",
            }),
        )
            .into_response(),
    }
}
