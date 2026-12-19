use anyhow::{Context, Result, bail};
use backtesting_memory::EmbeddingVector;
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::config::MemoryConfig;

const MAX_BATCH_SIZE: usize = 64;
const MAX_INPUT_BYTES: usize = 16_384;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct EmbeddingClient {
    config: MemoryConfig,
    client: reqwest::Client,
}

#[derive(Serialize)]
struct EmbeddingRequest<'a> {
    model: &'a str,
    revision: &'a str,
    input: &'a [String],
}

#[derive(Deserialize)]
struct EmbeddingResponse {
    model: String,
    revision: String,
    data: Vec<EmbeddingDatum>,
}

#[derive(Deserialize)]
struct EmbeddingDatum {
    index: usize,
    embedding: Vec<f32>,
}

impl EmbeddingClient {
    pub(crate) fn new(config: &MemoryConfig) -> Result<Option<Self>> {
        if !config.embeddings_enabled {
            return Ok(None);
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(config.embedding_timeout_seconds))
            .build()
            .context("could not initialize the local embedding client")?;
        Ok(Some(Self {
            config: config.clone(),
            client,
        }))
    }

    pub(crate) fn model_id(&self) -> &str {
        &self.config.embedding_model_id
    }

    pub(crate) fn model_revision(&self) -> &str {
        &self.config.embedding_model_revision
    }

    pub(crate) async fn embed(&self, inputs: &[String]) -> Result<Vec<EmbeddingVector>> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        if inputs.len() > MAX_BATCH_SIZE {
            bail!("embedding batch exceeds the supported size");
        }
        if inputs
            .iter()
            .any(|input| input.trim().is_empty() || input.len() > MAX_INPUT_BYTES)
        {
            bail!("embedding input is empty or exceeds its byte limit");
        }

        let mut response = self
            .client
            .post(&self.config.embedding_endpoint)
            .json(&EmbeddingRequest {
                model: &self.config.embedding_model_id,
                revision: &self.config.embedding_model_revision,
                input: inputs,
            })
            .send()
            .await
            .context("local embedding service is unavailable")?;
        let status = response.status();
        if !status.is_success() {
            bail!("local embedding service returned HTTP {status}");
        }
        let mut response_body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .context("could not read local embedding response")?
        {
            if response_body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                bail!("local embedding service response exceeds its size limit");
            }
            response_body.extend_from_slice(&chunk);
        }
        let mut response: EmbeddingResponse = serde_json::from_slice(&response_body)
            .context("local embedding service returned an invalid response")?;
        if response.data.len() != inputs.len()
            || response.model != self.config.embedding_model_id
            || response.revision != self.config.embedding_model_revision
        {
            bail!("local embedding service response does not match the request");
        }
        response.data.sort_by_key(|item| item.index);
        if response
            .data
            .iter()
            .enumerate()
            .any(|(index, item)| item.index != index)
        {
            bail!("local embedding service returned invalid vector indexes");
        }

        response
            .data
            .into_iter()
            .map(|item| {
                if item.embedding.len() != self.config.embedding_dimensions
                    || item.embedding.iter().any(|value| !value.is_finite())
                {
                    bail!("local embedding service returned an invalid vector");
                }
                let norm = item
                    .embedding
                    .iter()
                    .map(|value| f64::from(*value) * f64::from(*value))
                    .sum::<f64>()
                    .sqrt();
                if !norm.is_finite() || norm <= f64::EPSILON {
                    bail!("local embedding service returned a zero vector");
                }
                let values = item
                    .embedding
                    .into_iter()
                    .map(|value| (f64::from(value) / norm) as f32)
                    .collect();
                Ok(EmbeddingVector {
                    model_id: self.config.embedding_model_id.clone(),
                    model_revision: self.config.embedding_model_revision.clone(),
                    values,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[tokio::test]
    async fn uses_the_pinned_model_revision_and_normalizes_vectors() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut content_length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(value) = line
                    .strip_prefix("content-length:")
                    .or_else(|| line.strip_prefix("Content-Length:"))
                {
                    content_length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; content_length];
            reader.read_exact(&mut body).unwrap();
            let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["model"], "test/model");
            assert_eq!(request["revision"], "commit-sha");
            assert_eq!(request["input"][0], "a query");

            let response = serde_json::json!({
                "model": "test/model",
                "revision": "commit-sha",
                "data": [{
                    "index": 0,
                    "embedding": [3.0, 4.0]
                }]
            })
            .to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response.len(),
                response
            )
            .unwrap();
        });

        let config = MemoryConfig {
            embeddings_enabled: true,
            auto_learn_from_sessions: false,
            embedding_endpoint: format!("http://{address}/v1/embeddings"),
            embedding_model_id: "test/model".to_owned(),
            embedding_model_revision: "commit-sha".to_owned(),
            embedding_dimensions: 2,
            embedding_timeout_seconds: 5,
            minimum_similarity: 0.35,
        };
        let client = EmbeddingClient::new(&config).unwrap().unwrap();
        let vectors = client.embed(&["a query".to_owned()]).await.unwrap();
        server.join().unwrap();

        assert_eq!(vectors.len(), 1);
        assert!((vectors[0].values[0] - 0.6).abs() < 0.0001);
        assert!((vectors[0].values[1] - 0.8).abs() < 0.0001);
    }
}
