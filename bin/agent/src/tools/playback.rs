use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

use crate::config::MasterConfig;

// Keep this in sync with MAX_ADVANCE_BATCH_SIZE in bin/master and
// MAX_ADVANCE_BATCH_SIZE in bin/ui/src/services/master.ts. The UI exposes this
// range to users, even though Master accepts larger internal Finish batches.
pub const MAX_UI_PLAYBACK_BATCH_SIZE: u32 = 1_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", content = "value", rename_all = "snake_case")]
pub enum PlaybackAction {
    Prev,
    Next,
    Play,
    Pause,
    Speed(u32),
    Batch(u32),
    BatchPercent(u32),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlaybackIntentResolution {
    Action(PlaybackAction),
    Clarification,
    NotPlayback,
}

impl PlaybackAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Prev => "prev",
            Self::Next => "next",
            Self::Play => "play",
            Self::Pause => "pause",
            Self::Speed(_) => "speed",
            Self::Batch(_) | Self::BatchPercent(_) => "batch",
        }
    }

    pub fn resolve_batch_percent(self) -> std::result::Result<Self, &'static str> {
        match self {
            Self::BatchPercent(percent) if (1..=100).contains(&percent) => {
                let batch_size = MAX_UI_PLAYBACK_BATCH_SIZE * percent / 100;
                Ok(Self::Batch(batch_size.max(1)))
            }
            Self::BatchPercent(_) => Err("Batch percentage must be between 1 and 100."),
            action => Ok(action),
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
    let normalized = normalize_message(message);
    let words: Vec<&str> = normalized.split_whitespace().collect();
    if words.is_empty() {
        return None;
    }
    if contains_code_request_terms(&words) || contains_negation(&words) {
        return None;
    }
    if words.windows(4).any(|phrase| {
        matches!(
            phrase,
            ["activa", "el", "modo", "play"]
                | ["active", "el", "modo", "play"]
                | ["activar", "el", "modo", "play"]
        )
    }) {
        return Some(PlaybackAction::Play);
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
        return Some(PlaybackAction::Speed(value.value));
    }
    if let Some(value) = number_after(
        &words,
        &["batch", "lote", "lot", "paket", "دفعة", "批量", "velas"],
    ) {
        return Some(if value.is_percent {
            PlaybackAction::BatchPercent(value.value)
        } else {
            PlaybackAction::Batch(value.value)
        });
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

/// Resolve playback commands before they can reach the indicator-code provider.
/// A playback-like but incomplete request is deliberately kept out of generation
/// and sent back for clarification instead.
pub fn resolve_playback_intent(message: &str) -> PlaybackIntentResolution {
    if let Some(action) = parse_playback_intent(message) {
        return PlaybackIntentResolution::Action(action);
    }

    let normalized = normalize_message(message);
    let words: Vec<&str> = normalized.split_whitespace().collect();
    if contains_code_request_terms(&words) {
        return PlaybackIntentResolution::NotPlayback;
    }

    if looks_like_playback_request(&words) {
        PlaybackIntentResolution::Clarification
    } else {
        PlaybackIntentResolution::NotPlayback
    }
}

pub fn should_try_model_intent(message: &str) -> bool {
    let normalized = normalize_message(message);
    let words: Vec<&str> = normalized.split_whitespace().collect();
    !words.is_empty()
        && !contains_code_request_terms(&words)
        && !contains_negation(&words)
        && looks_like_playback_request(&words)
}

fn normalize_message(message: &str) -> String {
    message
        .to_lowercase()
        .replace('％', "%")
        .replace(['，', '。', ',', '.', '!', '?', ':', ';', '-', '_'], " ")
}

fn contains_code_request_terms(words: &[&str]) -> bool {
    words.iter().any(|word| {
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
    })
}

fn contains_negation(words: &[&str]) -> bool {
    words.iter().any(|word| {
        matches!(
            *word,
            "no" | "not" | "don't" | "dont" | "never" | "nunca" | "jamás"
        )
    })
}

fn looks_like_playback_request(words: &[&str]) -> bool {
    const PLAYBACK_TERMS: &[&str] = &[
        "batch",
        "lote",
        "lot",
        "paket",
        "دفعة",
        "批量",
        "velas",
        "speed",
        "velocidad",
        "vitesse",
        "geschwindigkeit",
        "سرعة",
        "速度",
        "playback",
        "reproducción",
        "reproduccion",
        "play",
        "pause",
        "pausa",
        "next",
        "siguiente",
        "prev",
        "anterior",
    ];
    words.iter().any(|word| {
        PLAYBACK_TERMS.contains(word)
            || PLAYBACK_TERMS
                .iter()
                .any(|term| is_adjacent_transposition(word, term))
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ParsedNumber {
    value: u32,
    is_percent: bool,
}

fn number_after(words: &[&str], aliases: &[&str]) -> Option<ParsedNumber> {
    let index = words.iter().position(|word| {
        aliases.contains(word)
            || aliases
                .iter()
                .any(|alias| is_adjacent_transposition(word, alias))
    })?;
    let command = words.first().copied().unwrap_or_default();
    let supported_command = is_supported_command(command);
    if index > 2
        || (index > 0 && !supported_command)
        || (index > 1
            && words[1..index].iter().any(|word| {
                !matches!(
                    *word,
                    "la" | "el" | "the" | "playback" | "de" | "del" | "tamaño" | "size"
                )
            }))
    {
        return None;
    }
    let mut value_index = index + 1;
    while words
        .get(value_index)
        .is_some_and(|word| matches!(*word, "a" | "al" | "to" | "at" | "en" | "size" | "tamaño"))
    {
        value_index += 1;
    }
    let token = *words.get(value_index)?;
    let (number_token, token_is_percent) = match token.strip_suffix('%') {
        Some(number) => (number, true),
        None => (token, false),
    };
    let value = number_token.parse().ok()?;
    let next_token = words.get(value_index + 1).copied();
    let separated_percent = next_token == Some("%");
    if next_token.is_some_and(|next| {
        next.strip_suffix('%')
            .unwrap_or(next)
            .parse::<u32>()
            .is_ok()
    }) {
        // Avoid silently turning decimal or grouped numbers into a smaller
        // integer after punctuation tokenization.
        return None;
    }
    Some(ParsedNumber {
        value,
        is_percent: token_is_percent || separated_percent,
    })
}

fn is_supported_command(command: &str) -> bool {
    const COMMANDS: &[&str] = &[
        "set",
        "change",
        "please",
        "cambia",
        "cambiar",
        "aumenta",
        "aumentar",
        "incrementa",
        "incrementar",
        "sube",
        "subir",
        "increase",
        "raise",
        "boost",
        "pon",
        "poner",
        "establece",
        "establecer",
        "ajusta",
        "ajustar",
    ];
    COMMANDS
        .iter()
        .any(|candidate| command == *candidate || is_one_typo(command, candidate))
}

/// Permit conservative typo correction for long command verbs, including a
/// transposed pair such as "aumetna" -> "aumenta". Short words are exact-only.
fn is_one_typo(left: &str, right: &str) -> bool {
    let left: Vec<char> = left.chars().collect();
    let right: Vec<char> = right.chars().collect();
    if left == right || left.len().min(right.len()) < 5 {
        return left == right;
    }
    if left.len().abs_diff(right.len()) > 1 {
        return false;
    }
    if left.len() == right.len() {
        let differences: Vec<usize> = left
            .iter()
            .zip(&right)
            .enumerate()
            .filter_map(|(index, (a, b))| (a != b).then_some(index))
            .collect();
        return match differences.as_slice() {
            [] => true,
            [_] => {
                // Allow one substitution only on long action words. The parser
                // still requires a playback noun and a valid numeric argument.
                true
            }
            [first, second] => {
                second == &(first + 1)
                    && left[*first] == right[*second]
                    && left[*second] == right[*first]
            }
            _ => false,
        };
    }

    let (shorter, longer) = if left.len() < right.len() {
        (&left, &right)
    } else {
        (&right, &left)
    };
    let mut short_index = 0;
    let mut long_index = 0;
    let mut skipped = false;
    while short_index < shorter.len() && long_index < longer.len() {
        if shorter[short_index] == longer[long_index] {
            short_index += 1;
            long_index += 1;
        } else if skipped {
            return false;
        } else {
            skipped = true;
            long_index += 1;
        }
    }
    true
}

/// Only accept transpositions when correcting a playback noun, to avoid
/// interpreting unrelated words such as "patch" as "batch".
fn is_adjacent_transposition(word: &str, expected: &str) -> bool {
    let word: Vec<char> = word.chars().collect();
    let expected: Vec<char> = expected.chars().collect();
    if word.len() != expected.len() || word.len() < 5 {
        return false;
    }
    let differences: Vec<usize> = word
        .iter()
        .zip(&expected)
        .enumerate()
        .filter_map(|(index, (a, b))| (a != b).then_some(index))
        .collect();
    matches!(differences.as_slice(), [first, second]
        if second == &(first + 1)
            && word[*first] == expected[*second]
            && word[*second] == expected[*first])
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
        PlaybackAction::BatchPercent(_) => {
            bail!("batch percentage must be resolved before execution");
        }
    }
    let message = match action {
        PlaybackAction::Batch(batch_size) if locale.to_lowercase().starts_with("es") => {
            format!("Tamaño del batch establecido en {batch_size} velas.")
        }
        PlaybackAction::Batch(batch_size) => {
            format!("Batch size set to {batch_size} candles.")
        }
        action if locale.to_lowercase().starts_with("es") => {
            format!("Acción {} confirmada por Master.", action.as_str())
        }
        action => format!("Master confirmed {}.", action.as_str()),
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
            parse_playback_intent("activa el modo play"),
            Some(PlaybackAction::Play)
        );
        assert_eq!(
            parse_playback_intent("por favor, activar el modo play"),
            Some(PlaybackAction::Play)
        );
        assert_eq!(parse_playback_intent("no actives el modo play"), None);
        assert_eq!(
            parse_playback_intent("velocidad 20"),
            Some(PlaybackAction::Speed(20))
        );
        assert_eq!(
            parse_playback_intent("aumenta la velocidad a 2%"),
            Some(PlaybackAction::Speed(2))
        );
        assert_eq!(
            parse_playback_intent("increase playback speed to 20%"),
            Some(PlaybackAction::Speed(20))
        );
        assert_eq!(
            parse_playback_intent("batch 50"),
            Some(PlaybackAction::Batch(50))
        );
        assert_eq!(
            parse_playback_intent("aumetna el batch a 100%"),
            Some(PlaybackAction::BatchPercent(100))
        );
        assert_eq!(
            parse_playback_intent("aumenta el batch a 50 %"),
            Some(PlaybackAction::BatchPercent(50))
        );
        assert_eq!(
            parse_playback_intent("increase playback batch size to 75%"),
            Some(PlaybackAction::BatchPercent(75))
        );
        assert_eq!(
            parse_playback_intent("aumenta el batch a 100 velas"),
            Some(PlaybackAction::Batch(100))
        );
        assert_eq!(parse_playback_intent("batch 50.5%"), None);
        assert_eq!(
            parse_playback_intent("aumenta el bacth a 100"),
            Some(PlaybackAction::Batch(100))
        );
        assert_eq!(parse_playback_intent("make an RSI indicator"), None);
        assert_eq!(parse_playback_intent("make a stop loss indicator"), None);
        assert_eq!(parse_playback_intent("play an indicator"), None);
        assert_eq!(parse_playback_intent("stop loss indicator"), None);
    }

    #[test]
    fn resolves_batch_percent_to_the_ui_limit() {
        assert_eq!(
            PlaybackAction::BatchPercent(100).resolve_batch_percent(),
            Ok(PlaybackAction::Batch(1_000))
        );
        assert_eq!(
            PlaybackAction::BatchPercent(25).resolve_batch_percent(),
            Ok(PlaybackAction::Batch(250))
        );
        assert_eq!(
            PlaybackAction::BatchPercent(0).resolve_batch_percent(),
            Err("Batch percentage must be between 1 and 100.")
        );
        assert_eq!(
            PlaybackAction::BatchPercent(101).resolve_batch_percent(),
            Err("Batch percentage must be between 1 and 100.")
        );
    }

    #[test]
    fn routes_unparsed_playback_requests_to_clarification_not_generation() {
        assert_eq!(
            resolve_playback_intent("aumetna el batch a 100%"),
            PlaybackIntentResolution::Action(PlaybackAction::BatchPercent(100))
        );
        assert_eq!(
            resolve_playback_intent("increase the batch"),
            PlaybackIntentResolution::Clarification
        );
        assert_eq!(
            resolve_playback_intent("batch 50.5%"),
            PlaybackIntentResolution::Clarification
        );
        assert_eq!(
            resolve_playback_intent("no aumentes el batch a 100%"),
            PlaybackIntentResolution::Clarification
        );
        assert_eq!(
            resolve_playback_intent("make an RSI indicator"),
            PlaybackIntentResolution::NotPlayback
        );
        assert_eq!(
            resolve_playback_intent("patch 100"),
            PlaybackIntentResolution::NotPlayback
        );
        assert!(should_try_model_intent("make the batch larger"));
        assert!(!should_try_model_intent("no aumentes el batch"));
        assert!(!should_try_model_intent("make an RSI indicator"));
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
