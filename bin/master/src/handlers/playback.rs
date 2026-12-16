use std::sync::Arc;

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::state::{AppState, PlaybackSettings};

#[derive(Deserialize)]
pub struct SetPlayingRequest {
    playing: bool,
}

#[derive(Deserialize)]
pub struct SetSpeedRequest {
    speed: u8,
}

#[derive(Deserialize)]
pub struct SetBatchSizeRequest {
    batch_size: usize,
}

#[derive(Deserialize)]
pub struct SetViewUpdateLimitRequest {
    enabled: bool,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn settings(State(state): State<Arc<AppState>>) -> Json<PlaybackSettings> {
    Json(state.playback_settings().await)
}

pub async fn set_playing(
    State(state): State<Arc<AppState>>,
    Json(request): Json<SetPlayingRequest>,
) -> Response {
    match state.set_playing(request.playing).await {
        Ok(_) => {
            if !request.playing {
                state.wait_for_playback_idle().await;
                state.publish_current_update().await;
            }
            Json(state.playback_settings().await).into_response()
        }
        Err(error) => playback_error(StatusCode::CONFLICT, error.to_string()),
    }
}

pub async fn set_speed(
    State(state): State<Arc<AppState>>,
    Json(request): Json<SetSpeedRequest>,
) -> Response {
    match state.set_playback_speed(request.speed).await {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => playback_error(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub async fn set_batch_size(
    State(state): State<Arc<AppState>>,
    Json(request): Json<SetBatchSizeRequest>,
) -> Response {
    match state.set_playback_batch_size(request.batch_size).await {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => playback_error(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub async fn set_view_update_limit(
    State(state): State<Arc<AppState>>,
    Json(request): Json<SetViewUpdateLimitRequest>,
) -> Json<PlaybackSettings> {
    Json(state.set_view_update_limit(request.enabled).await)
}

fn playback_error(status: StatusCode, error: String) -> Response {
    (status, Json(ErrorResponse { error })).into_response()
}
