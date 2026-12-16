use std::{sync::Arc, time::Duration};

use async_nats::jetstream::{self, consumer, stream::Config as StreamConfig};
use futures_util::StreamExt;
use tokio::time::sleep;

use crate::state::{AppState, EngineResultFailureDisposition};

const MASTER_STREAM: &str = "MASTER_EVENTS";
const MASTER_SUBJECT: &str = "master.events";
const ENGINE_STREAM: &str = "ENGINE_EVENTS";
const ENGINE_SUBJECT: &str = "engine.events";
const ENGINE_DURABLE: &str = "backtest-master-engine-results-v1";
const RETRY_DELAY: Duration = Duration::from_secs(1);
const EMPTY_QUEUE_DELAY: Duration = Duration::from_millis(250);

pub async fn run(state: Arc<AppState>, nats_url: String) {
    loop {
        let client = match async_nats::connect(&nats_url).await {
            Ok(client) => client,
            Err(error) => {
                eprintln!("could not connect to NATS at {nats_url}: {error}");
                sleep(RETRY_DELAY).await;
                continue;
            }
        };
        let jetstream = jetstream::new(client);

        if let Err(error) = jetstream
            .get_or_create_stream(StreamConfig {
                name: MASTER_STREAM.to_string(),
                subjects: vec![MASTER_SUBJECT.to_string()],
                ..Default::default()
            })
            .await
        {
            eprintln!("could not initialize JetStream stream {MASTER_STREAM}: {error}");
            sleep(RETRY_DELAY).await;
            continue;
        }

        println!("publishing pending cursor operations to {MASTER_SUBJECT}");
        loop {
            let event = match state.next_cursor_event() {
                Ok(Some(event)) => event,
                Ok(None) => {
                    sleep(EMPTY_QUEUE_DELAY).await;
                    continue;
                }
                Err(error) => {
                    eprintln!("could not read cursor event outbox: {error:#}");
                    sleep(RETRY_DELAY).await;
                    continue;
                }
            };

            let mut headers = async_nats::HeaderMap::new();
            headers.append("Nats-Msg-Id", event.event_id.to_string());
            headers.append("Master-Op-Seq", event.id.to_string());

            let ack = match jetstream
                .publish_with_headers(MASTER_SUBJECT, headers, event.payload.into())
                .await
            {
                Ok(ack) => ack,
                Err(error) => {
                    eprintln!("could not publish cursor operation to JetStream: {error}");
                    break;
                }
            };

            if let Err(error) = ack.await {
                eprintln!("JetStream did not acknowledge cursor operation: {error}");
                break;
            }

            if let Err(error) = state.mark_cursor_event_published(event.id) {
                eprintln!(
                    "could not record published cursor operation {}: {error:#}",
                    event.event_id
                );
                sleep(RETRY_DELAY).await;
            }
        }

        sleep(RETRY_DELAY).await;
    }
}

pub async fn consume_engine_results(state: Arc<AppState>, nats_url: String) {
    loop {
        let client = match async_nats::connect(&nats_url).await {
            Ok(client) => client,
            Err(error) => {
                eprintln!("could not connect result consumer to NATS at {nats_url}: {error}");
                sleep(RETRY_DELAY).await;
                continue;
            }
        };
        let jetstream = jetstream::new(client);
        let stream = match jetstream
            .get_or_create_stream(StreamConfig {
                name: ENGINE_STREAM.to_string(),
                subjects: vec![ENGINE_SUBJECT.to_string()],
                ..Default::default()
            })
            .await
        {
            Ok(stream) => stream,
            Err(error) => {
                eprintln!("could not initialize JetStream stream {ENGINE_STREAM}: {error}");
                sleep(RETRY_DELAY).await;
                continue;
            }
        };
        let consumer = match stream
            .get_or_create_consumer(
                ENGINE_DURABLE,
                consumer::pull::Config {
                    durable_name: Some(ENGINE_DURABLE.to_string()),
                    filter_subject: ENGINE_SUBJECT.to_string(),
                    ack_policy: consumer::AckPolicy::Explicit,
                    ack_wait: Duration::from_secs(60),
                    max_ack_pending: 1,
                    ..Default::default()
                },
            )
            .await
        {
            Ok(consumer) => consumer,
            Err(error) => {
                eprintln!("could not initialize engine result consumer: {error}");
                sleep(RETRY_DELAY).await;
                continue;
            }
        };

        println!("consuming engine results from {ENGINE_SUBJECT}");
        let mut messages = match consumer.messages().await {
            Ok(messages) => messages,
            Err(error) => {
                eprintln!("could not start engine result consumer: {error}");
                sleep(RETRY_DELAY).await;
                continue;
            }
        };

        while let Some(message) = messages.next().await {
            let message = match message {
                Ok(message) => message,
                Err(error) => {
                    eprintln!("engine result consumer disconnected: {error}");
                    break;
                }
            };
            match state.apply_engine_result(message.payload.as_ref()).await {
                Ok(true) => {
                    if let Err(error) = message.double_ack().await {
                        eprintln!("could not confirm engine result ack: {error}");
                        break;
                    }
                }
                Ok(false) => {
                    // Results for already superseded operations are harmless and must not
                    // block the durable consumer in front of the current operation.
                    if let Err(error) = message.double_ack().await {
                        eprintln!("could not confirm stale engine result ack: {error}");
                        break;
                    }
                }
                Err(error) => {
                    eprintln!("could not persist engine result; scheduling retry: {error:#}");
                    let header_op_seq = message
                        .headers
                        .as_ref()
                        .and_then(|headers| headers.get("Master-Op-Seq"))
                        .and_then(|value| value.as_str().parse::<i64>().ok());
                    match state
                        .record_engine_result_failure(
                            message.payload.as_ref(),
                            header_op_seq,
                            &format!("{error:#}"),
                        )
                        .await
                    {
                        Ok(EngineResultFailureDisposition::Retry) => {
                            // Retry a bounded number of times; the state layer records the
                            // attempt before this NAK so the limit survives restarts.
                            if let Err(ack_error) = message
                                .ack_with(async_nats::jetstream::AckKind::Nak(Some(RETRY_DELAY)))
                                .await
                            {
                                eprintln!("could not schedule engine result retry: {ack_error}");
                                break;
                            }
                        }
                        Ok(EngineResultFailureDisposition::Failed) => {
                            eprintln!("engine operation was failed after repeated invalid results");
                            if let Err(ack_error) = message.double_ack().await {
                                eprintln!(
                                    "could not confirm failed engine result ack: {ack_error}"
                                );
                                break;
                            }
                        }
                        Ok(EngineResultFailureDisposition::Unmatched) => {
                            eprintln!("discarding invalid result that does not match pending op");
                            if let Err(ack_error) = message.double_ack().await {
                                eprintln!(
                                    "could not confirm unmatched engine result ack: {ack_error}"
                                );
                                break;
                            }
                        }
                        Err(record_error) => {
                            eprintln!(
                                "could not record engine result failure; scheduling retry: {record_error:#}"
                            );
                            if let Err(ack_error) = message
                                .ack_with(async_nats::jetstream::AckKind::Nak(Some(RETRY_DELAY)))
                                .await
                            {
                                eprintln!("could not schedule engine result retry: {ack_error}");
                                break;
                            }
                        }
                    }
                }
            }
        }

        sleep(RETRY_DELAY).await;
    }
}
