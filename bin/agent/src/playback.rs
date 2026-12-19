use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

use crate::config::MasterConfig;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlaybackAction {
    Prev,
    Next,
    Play,
    Pause,
    Speed(u32),
    Batch(u32),
}

impl PlaybackAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Prev => "prev",
            Self::Next => "next",
            Self::Play => "play",
            Self::Pause => "pause",
            Self::Speed(_) => "speed",
            Self::Batch(_) => "batch",
        }
    }
}

#[derive(Clone, Debug)]
pub struct PlaybackOutcome {
    pub action: String,
    pub success: bool,
    pub speed: Option<u32>,
    pub batch_size: Option<u32>,
    pub message: String,
}

pub fn parse_playback_intent(message: &str) -> Option<PlaybackAction> {
    let normalized = message
        .to_lowercase()
        .replace(['，', '。', ',', '.', '!', '?', ':', ';'], " ");
    let words: Vec<&str> = normalized.split_whitespace().collect();
    if words.is_empty() {
        return None;
    }
    if words.iter().any(|word| {
        matches!(
            *word,
            "indicator"
                | "indicators"
                | "indicador"
                | "indicadores"
                | "strategy"
                | "strategies"
                | "estrategia"
                | "estrategias"
                | "indicateur"
                | "indikator"
                | "stoploss"
        )
    }) {
        return None;
    }
    let has = |aliases: &[&str]| {
        words.first().is_some_and(|word| aliases.contains(word))
            || (words.len() > 1
                && matches!(
                    words[0],
                    "go" | "move" | "set" | "change" | "please" | "por"
                )
                && aliases.contains(&words[1]))
            || (words.len() > 2
                && matches!(words[0], "go" | "move" | "please")
                && words[1] == "to"
                && aliases.contains(&words[2]))
    };
    if let Some(value) = number_after(
        &words,
        &[
            "speed",
            "velocidad",
            "vitesse",
            "geschwindigkeit",
            "سرعة",
            "速度",
        ],
    ) {
        return Some(PlaybackAction::Speed(value));
    }
    if let Some(value) = number_after(
        &words,
        &["batch", "lote", "lot", "paket", "دفعة", "批量", "velas"],
    ) {
        return Some(PlaybackAction::Batch(value));
    }
    if has(&[
        "prev",
        "previous",
        "back",
        "anterior",
        "zurück",
        "precedent",
        "précédent",
        "前",
        "上一",
    ]) {
        return Some(PlaybackAction::Prev);
    }
    if has(&[
        "next",
        "siguiente",
        "forward",
        "suivant",
        "nächste",
        "次",
        "下一",
    ]) {
        return Some(PlaybackAction::Next);
    }
    if has(&[
        "pause", "pausa", "暂停", "停止", "arrêter", "stop", "detén", "detener", "halt",
    ]) {
        return Some(PlaybackAction::Pause);
    }
    if has(&[
        "play",
        "reanuda",
        "reanudar",
        "resume",
        "reproducir",
        "reprendre",
        "再生",
        "播放",
        "start",
    ]) {
        return Some(PlaybackAction::Play);
    }
    None
}

fn number_after(words: &[&str], aliases: &[&str]) -> Option<u32> {
    let index = words.iter().position(|word| aliases.contains(word))?;
    if index != 0 && !(index == 1 && matches!(words[0], "set" | "change" | "please")) {
        return None;
    }
    words.get(index + 1)?.parse().ok()
}

pub async fn execute(
    config: &MasterConfig,
    action: &PlaybackAction,
    locale: &str,
    max_transient_retries: u8,
) -> Result<PlaybackOutcome> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(config.timeout_seconds))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let base = config.base_url.trim_end_matches('/');
    match action {
        PlaybackAction::Prev | PlaybackAction::Next => {
            let state = client
                .get(format!("{base}/master/playback"))
                .send()
                .await
                .context("could not read Master playback state")?;
            if !state.status().is_success() {
                bail!(
                    "Master rejected playback state query (HTTP {})",
                    state.status()
                );
            }
            let state: Value = state
                .json()
                .await
                .context("Master returned invalid playback state")?;
            if state
                .get("playing")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let paused = client
                    .post(format!("{base}/master/playback"))
                    .json(&json!({"playing": false}))
                    .send()
                    .await
                    .context("could not pause playback before navigation")?;
                if !paused.status().is_success() {
                    bail!(
                        "Master rejected pause before navigation (HTTP {})",
                        paused.status()
                    );
                }
            }
            let endpoint = if matches!(action, PlaybackAction::Prev) {
                "prev"
            } else {
                "next"
            };
            let idempotency_key = idempotency_key();
            let mut retries = 0u8;
            let result = loop {
                let result = client
                    .post(format!("{base}/master/{endpoint}"))
                    .json(&json!({"idempotency_key": idempotency_key}))
                    .send()
                    .await;
                match result {
                    Ok(response)
                        if (response.status().is_server_error()
                            || response.status().as_u16() == 429)
                            && retries < max_transient_retries =>
                    {
                        retries += 1;
                        drop(response);
                        tokio::time::sleep(retry_delay(retries, idempotency_key)).await;
                    }
                    Err(error)
                        if (error.is_timeout() || error.is_connect())
                            && retries < max_transient_retries =>
                    {
                        retries += 1;
                        tokio::time::sleep(retry_delay(retries, idempotency_key)).await;
                    }
                    Ok(response) => break response,
                    Err(_) => {
                        bail!("Master navigation request failed or timed out")
                    }
                }
            };
            if !result.status().is_success() {
                bail!("Master rejected {} (HTTP {})", endpoint, result.status());
            }
        }
        PlaybackAction::Play | PlaybackAction::Pause => {
            let playing = matches!(action, PlaybackAction::Play);
            let response = client
                .post(format!("{base}/master/playback"))
                .json(&json!({"playing": playing}))
                .send()
                .await
                .context("Master playback request failed")?;
            if !response.status().is_success() {
                let error: Value = response.json().await.unwrap_or(Value::Null);
                let reason = error
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("request rejected");
                bail!("Master rejected {}: {reason}", action.as_str());
            }
        }
        PlaybackAction::Speed(speed) => {
            if !(1..=100).contains(speed) {
                bail!("speed must be between 1 and 100");
            }
            let response = client
                .post(format!("{base}/master/playback/speed"))
                .json(&json!({"speed": speed}))
                .send()
                .await
                .context("Master speed request failed")?;
            if !response.status().is_success() {
                bail!("Master rejected speed change (HTTP {})", response.status());
            }
        }
        PlaybackAction::Batch(batch_size) => {
            if !(1..=100_000).contains(batch_size) {
                bail!("batch_size must be between 1 and 100000");
            }
            let response = client
                .post(format!("{base}/master/playback/batch-size"))
                .json(&json!({"batch_size": batch_size}))
                .send()
                .await
                .context("Master batch-size request failed")?;
            if !response.status().is_success() {
                bail!(
                    "Master rejected batch-size change (HTTP {})",
                    response.status()
                );
            }
        }
    }
    let message = if locale.to_lowercase().starts_with("es") {
        format!("Acción {} confirmada por Master.", action.as_str())
    } else {
        format!("Master confirmed {}.", action.as_str())
    };
    Ok(PlaybackOutcome {
        action: action.as_str().to_owned(),
        success: true,
        speed: match action {
            PlaybackAction::Speed(value) => Some(*value),
            _ => None,
        },
        batch_size: match action {
            PlaybackAction::Batch(value) => Some(*value),
            _ => None,
        },
        message,
    })
}

fn retry_delay(retry_number: u8, idempotency_key: Uuid) -> Duration {
    let base = 100u64.saturating_mul(1u64 << retry_number.saturating_sub(1).min(6));
    let jitter = u16::from_be_bytes([idempotency_key.as_bytes()[0], idempotency_key.as_bytes()[1]])
        as u64
        % 100;
    Duration::from_millis(base + jitter)
}

pub fn idempotency_key() -> Uuid {
    Uuid::new_v4()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_playback_controls_without_language_specific_commands() {
        assert_eq!(
            parse_playback_intent("siguiente"),
            Some(PlaybackAction::Next)
        );
        assert_eq!(parse_playback_intent("次"), Some(PlaybackAction::Next));
        assert_eq!(
            parse_playback_intent("pause playback"),
            Some(PlaybackAction::Pause)
        );
        assert_eq!(
            parse_playback_intent("velocidad 20"),
            Some(PlaybackAction::Speed(20))
        );
        assert_eq!(
            parse_playback_intent("batch 50"),
            Some(PlaybackAction::Batch(50))
        );
        assert_eq!(parse_playback_intent("make an RSI indicator"), None);
        assert_eq!(parse_playback_intent("make a stop loss indicator"), None);
        assert_eq!(parse_playback_intent("play an indicator"), None);
        assert_eq!(parse_playback_intent("stop loss indicator"), None);
    }

    #[test]
    fn leaves_out_of_range_values_for_explicit_validation() {
        assert_eq!(
            parse_playback_intent("speed 101"),
            Some(PlaybackAction::Speed(101))
        );
    }

    #[test]
    fn navigation_retry_delay_is_bounded_and_exponential() {
        let key = Uuid::new_v4();
        let first = retry_delay(1, key);
        let second = retry_delay(2, key);
        assert!(first >= Duration::from_millis(100));
        assert!(first < Duration::from_millis(200));
        assert!(second >= Duration::from_millis(200));
        assert!(second < Duration::from_millis(300));
    }
}
