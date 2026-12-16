use std::sync::Arc;

use axum::{Json, extract::State, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::state::AppState;

#[derive(Deserialize)]
pub struct ChartBarsQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    limit: usize,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn chart_bars(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<ChartBarsQuery>,
) -> impl IntoResponse {
    match state
        .chart_bars_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(page) => (StatusCode::OK, Json(page)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}
