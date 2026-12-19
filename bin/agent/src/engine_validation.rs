use anyhow::{Context, bail};
use serde::Deserialize;
use std::time::Duration;

use crate::config::EngineConfig;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ValidationResult {
    pub(crate) validated_revision: String,
    pub(crate) valid: bool,
    pub(crate) errors: Vec<String>,
}

pub(crate) async fn validate_indicator_candidate(
    config: &EngineConfig,
    revision: &str,
    indicators: &str,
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
    let response = client
        .post(endpoint)
        .json(&serde_json::json!({
            "expected_revision": revision,
            "indicators": indicators,
        }))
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
