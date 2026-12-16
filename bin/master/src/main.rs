mod chart;
mod dataset;
mod event_publisher;
mod handlers;
mod routes;
mod state;
mod storage;

use std::{env, sync::Arc};

use tokio::net::TcpListener;

use crate::state::AppState;

#[tokio::main]
async fn main() {
    let state = Arc::new(AppState::open().unwrap_or_else(|error| {
        panic!("failed to initialize or restore backtest state: {error:#}")
    }));
    tokio::spawn(Arc::clone(&state).run_playback());
    let nats_url = env::var("NATS_URL").unwrap_or_else(|_| "nats://127.0.0.1:4222".to_string());
    tokio::spawn(event_publisher::run(Arc::clone(&state), nats_url.clone()));
    tokio::spawn(event_publisher::consume_engine_results(
        Arc::clone(&state),
        nats_url,
    ));

    let host = env::var("MASTER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = env::var("MASTER_PORT").unwrap_or_else(|_| "3000".to_string());
    let addr = format!("{host}:{port}");
    let listener = TcpListener::bind(&addr)
        .await
        .expect("failed to bind HTTP server");

    println!("master HTTP server listening on http://{addr}");

    let runner_host = env::var("MASTER_RUNNER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let runner_port = env::var("MASTER_RUNNER_PORT").unwrap_or_else(|_| "3001".to_string());
    let runner_addr = format!("{runner_host}:{runner_port}");
    let runner_listener = TcpListener::bind(&runner_addr)
        .await
        .expect("failed to bind private Runner API");
    let runner_state = Arc::clone(&state);
    tokio::spawn(async move {
        println!("private Runner API listening on http://{runner_addr}");
        axum::serve(runner_listener, routes::runner_app(runner_state))
            .await
            .expect("private Runner API failed");
    });

    axum::serve(listener, routes::app(state))
        .await
        .expect("HTTP server failed");
}
