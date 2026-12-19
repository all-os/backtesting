use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use backtesting_memory::MemoryStore;
use tokio::sync::{Semaphore, watch};

use crate::{
    config::Config,
    embeddings::EmbeddingClient,
    store::Store,
    utils::unix_now,
    workflow::{self, OperationRequest},
};

pub(crate) type CancellationRegistry = Arc<Mutex<HashMap<String, watch::Sender<bool>>>>;

pub(crate) struct OperationTask {
    pub(crate) config: Arc<Config>,
    pub(crate) store: Store,
    pub(crate) memory_store: MemoryStore,
    pub(crate) embedding_client: Option<EmbeddingClient>,
    pub(crate) heavy_operations: Arc<Semaphore>,
    pub(crate) cancellations: CancellationRegistry,
    pub(crate) operation_id: String,
    pub(crate) request: OperationRequest,
    pub(crate) deadline: i64,
    pub(crate) cancel_receiver: watch::Receiver<bool>,
}

pub(crate) fn spawn_operation(task: OperationTask) {
    tokio::spawn(async move {
        let OperationTask {
            config,
            store,
            memory_store,
            embedding_client,
            heavy_operations,
            cancellations,
            operation_id,
            request,
            deadline,
            cancel_receiver,
        } = task;
        let deadline = deadline.saturating_sub(unix_now()).max(0) as u64;
        let operation = async {
            let permit = tokio::select! {
                _ = wait_for_cancel(cancel_receiver.clone()) => None,
                permit = heavy_operations.acquire_owned() => permit.ok(),
            };
            let Some(_permit) = permit else {
                return workflow::WorkflowOutcome::failed(
                    "cancelled",
                    "Operation cancelled.".to_owned(),
                    false,
                );
            };
            workflow::run(
                config.clone(),
                store.clone(),
                memory_store.clone(),
                embedding_client.clone(),
                operation_id.clone(),
                request,
                cancel_receiver,
            )
            .await
        };
        let outcome = match tokio::time::timeout(Duration::from_secs(deadline), operation).await {
            Ok(outcome) => outcome,
            Err(_) => workflow::WorkflowOutcome::failed(
                "operation_timeout",
                "The operation exceeded its time limit and was cancelled.".to_owned(),
                true,
            ),
        };
        let _ = store.finish(
            &operation_id,
            outcome.status,
            outcome.stage,
            outcome.result.as_ref(),
            outcome.error.as_ref(),
            config.agent.approval_ttl_seconds,
        );
        if let Ok(mut cancellations) = cancellations.lock() {
            cancellations.remove(&operation_id);
        }
    });
}

async fn wait_for_cancel(mut receiver: watch::Receiver<bool>) {
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            return;
        }
    }
}
