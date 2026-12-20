use std::sync::Arc;

use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    response::Response,
};
use tokio::sync::broadcast;

use crate::state::{AppState, MasterUpdate};

pub async fn websocket(State(state): State<Arc<AppState>>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| handle_websocket(socket, state))
}

async fn handle_websocket(mut socket: WebSocket, state: Arc<AppState>) {
    let mut updates = state.subscribe_updates();
    let (mut last_sequence, initial_update) = match state.current_update().await {
        Ok(update) => update,
        Err(error) => {
            eprintln!("could not read initial Master WebSocket update: {error:#}");
            return;
        }
    };

    if let Some(update) = initial_update
        && send_update(&mut socket, &update).await.is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            update = updates.recv() => {
                match update {
                    Ok(update) if update.sequence() > last_sequence => {
                        if send_update(&mut socket, &update).await.is_err() {
                            break;
                        }
                        last_sequence = update.sequence();
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        match state.current_update().await {
                            Ok((sequence, Some(update))) if sequence > last_sequence => {
                                if send_update(&mut socket, &update).await.is_err() {
                                    break;
                                }
                                last_sequence = sequence;
                            }
                            Ok((sequence, None)) => last_sequence = last_sequence.max(sequence),
                            Ok((_, Some(_))) => {}
                            Err(error) => {
                                eprintln!("could not recover Master WebSocket update: {error:#}");
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    // This endpoint is read-only; application messages are not accepted.
                    Some(Ok(_)) => {
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
        }
    }
}

async fn send_update(socket: &mut WebSocket, update: &MasterUpdate) -> Result<(), axum::Error> {
    let payload =
        serde_json::to_string(update).expect("Master WebSocket updates contain serializable state");
    socket.send(Message::Text(payload.into())).await
}
