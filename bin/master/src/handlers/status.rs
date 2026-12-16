use std::sync::Arc;

use axum::{Json, extract::State};

use crate::state::AppState;

pub async fn status(State(state): State<Arc<AppState>>) -> Json<impl serde::Serialize> {
    Json(state.view().await)
}
