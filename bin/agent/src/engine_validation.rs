use anyhow::{Context, bail};
use serde::Deserialize;
use std::time::Duration;

use crate::{config::EngineConfig, provider::SourceKind};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ValidationResult {
    pub(crate) validated_revision: String,
    pub(crate) valid: bool,
    pub(crate) errors: Vec<String>,
}

pub(crate) async fn validate_candidate(
    config: &EngineConfig,
    revision: &str,
    source_kind: SourceKind,
    source: &str,
    companion_indicators: Option<&str>,
) -> anyhow::Result<ValidationResult> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(config.static_timeout_seconds))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .context("could not configure Engine validation request")?;
    let endpoint = format!(
        "{}/workspace/validate",
        config.base_url.trim_end_matches('/')
    );
    let body = validation_payload(revision, source_kind, source, companion_indicators);
    let response = client
        .post(endpoint)
        .json(&body)
        .send()
        .await
        .context("could not reach Engine validation")?;
    let status = response.status();
    if !status.is_success() {
        let detail = response
            .text()
            .await
            .unwrap_or_else(|_| "Engine returned no error details".to_owned());
        bail!(
            "Engine validation returned HTTP {}: {}",
            status.as_u16(),
            detail
        );
    }

    let result: ValidationResult = response
        .json()
        .await
        .context("Engine returned an invalid validation response")?;
    if result.validated_revision != revision {
        bail!("Engine validated a different workspace revision");
    }
    if result.valid && !result.errors.is_empty() {
        bail!("Engine returned inconsistent validation diagnostics");
    }
    Ok(result)
}

fn validation_payload(
    revision: &str,
    source_kind: SourceKind,
    source: &str,
    companion_indicators: Option<&str>,
) -> serde_json::Value {
    let source_field = match source_kind {
        SourceKind::Indicator => "indicators",
        SourceKind::Strategy => "strategy",
    };
    let mut body = serde_json::json!({ "expected_revision": revision });
    body[source_field] = serde_json::Value::String(source.to_owned());
    if source_kind == SourceKind::Strategy
        && let Some(indicators) = companion_indicators
    {
        body["indicators"] = serde_json::Value::String(indicators.to_owned());
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strategy_validation_sends_candidate_and_read_only_indicator_context() {
        let payload = validation_payload(
            &"a".repeat(64),
            SourceKind::Strategy,
            "candidate strategy",
            Some("saved indicators"),
        );
        assert_eq!(payload["strategy"], "candidate strategy");
        assert_eq!(payload["indicators"], "saved indicators");
        assert!(payload.get("strategy.ts").is_none());
    }

    #[test]
    fn indicator_validation_does_not_override_the_strategy() {
        let payload = validation_payload(
            &"b".repeat(64),
            SourceKind::Indicator,
            "candidate indicators",
            None,
        );
        assert_eq!(payload["indicators"], "candidate indicators");
        assert!(payload.get("strategy").is_none());
    }
}
