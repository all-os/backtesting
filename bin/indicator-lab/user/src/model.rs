use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AgentMessage {
    pub id: String,
    pub role: MessageRole,
    pub parts: Vec<MessagePart>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    User,
    Assistant,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum MessagePart {
    Text {
        text: String,
    },
    Indicator {
        source: String,
    },
    Specification {
        markdown: String,
        path: String,
    },
    Timeline {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Activity {
        message: String,
        steps: Vec<WorkflowProgress>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "runId")]
        run_id: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "lastSequence"
        )]
        last_sequence: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inputs: Option<HashMap<String, String>>,
    },
    QuickEdit {
        source: String,
        #[serde(rename = "originalSource")]
        original_source: String,
        applied: bool,
    },
    View {
        block: Value,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowProgress {
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: ProgressStatus,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<u32>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressStatus {
    Started,
    Updated,
    Completed,
    Failed,
}

impl MessagePart {
    fn character_count(&self) -> usize {
        match self {
            Self::Text { text } => text.chars().count(),
            Self::Indicator { source } => source.chars().count(),
            Self::Specification { markdown, path } => {
                markdown.chars().count() + path.chars().count()
            }
            Self::Timeline { session_id } => session_id.chars().count(),
            Self::Activity {
                message,
                steps,
                mode,
                inputs,
                ..
            } => {
                message.chars().count()
                    + steps
                        .iter()
                        .map(|step| {
                            step.stage.chars().count()
                                + step.label.as_deref().unwrap_or_default().chars().count()
                                + step.message.chars().count()
                        })
                        .sum::<usize>()
                    + mode.as_deref().unwrap_or_default().chars().count()
                    + inputs
                        .as_ref()
                        .and_then(|value| serde_json::to_string(value).ok())
                        .unwrap_or_default()
                        .chars()
                        .count()
            }
            Self::QuickEdit {
                source,
                original_source,
                ..
            } => source.chars().count() + original_source.chars().count(),
            Self::View { block } => serde_json::to_string(block)
                .map(|value| value.chars().count())
                .unwrap_or(usize::MAX),
        }
    }
}

pub fn validate_messages(messages: &[AgentMessage]) -> Result<(), &'static str> {
    if messages.len() > 1_000 {
        return Err("A chat cannot contain more than 1,000 messages.");
    }

    let mut total_parts = 0usize;
    let mut total_characters = 0usize;
    for message in messages {
        if message.id.is_empty() || message.id.chars().count() > 128 {
            return Err("Each chat message must have a valid identifier.");
        }
        if message.parts.len() > 128 {
            return Err("A chat message cannot contain more than 128 parts.");
        }
        total_parts += message.parts.len();
        for part in &message.parts {
            match part {
                MessagePart::Activity {
                    steps,
                    run_id,
                    mode,
                    inputs,
                    ..
                } => {
                    if steps.len() > 32 {
                        return Err("An activity part cannot contain more than 32 progress steps.");
                    }
                    if run_id
                        .as_deref()
                        .is_some_and(|id| id.is_empty() || id.len() > 128)
                    {
                        return Err("An activity part must contain a valid run identifier.");
                    }
                    if mode
                        .as_deref()
                        .is_some_and(|id| id.is_empty() || id.len() > 80)
                    {
                        return Err("An activity part must contain a valid mode identifier.");
                    }
                    if inputs.as_ref().is_some_and(|values| {
                        values.len() > 32
                            || values.iter().any(|(key, value)| {
                                key.is_empty()
                                    || key.chars().count() > 80
                                    || value.chars().count() > 100_000
                            })
                    }) {
                        return Err("An activity part contains invalid session inputs.");
                    }
                }
                MessagePart::View { block } => {
                    if !block.is_object()
                        || block
                            .get("kind")
                            .and_then(Value::as_str)
                            .is_none_or(|kind| kind.is_empty() || kind.len() > 80)
                    {
                        return Err("A view block must be an object with a valid kind.");
                    }
                }
                _ => {}
            }
            total_characters += part.character_count();
        }
    }

    if total_parts > 10_000 {
        return Err("A chat cannot contain more than 10,000 message parts.");
    }
    if total_characters > 750_000 {
        return Err("Chat message content exceeds the 750,000 character limit.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_messages_round_trip_every_ui_part_type() {
        let json = serde_json::json!([{
            "id": "assistant-1",
            "role": "assistant",
            "parts": [
                {"type": "text", "text": "Done"},
                {"type": "indicator", "source": "export const x = 1"},
                {"type": "specification", "markdown": "# RSI", "path": "sessions/a/spec.md"},
                {"type": "timeline", "sessionId": "session-a"},
                {
                    "type": "activity",
                    "message": "Validating",
                    "steps": [{
                        "stage": "contract_validation",
                        "label": "Contract validation",
                        "status": "completed",
                        "message": "Passed",
                        "attempt": 1,
                        "max_attempts": 2
                    }],
                    "runId": "run-1",
                    "lastSequence": 3,
                    "mode": "prototype",
                    "inputs": {}
                },
                {
                    "type": "quick_edit",
                    "source": "edited",
                    "originalSource": "original",
                    "applied": false
                },
                {"type": "view", "block": {"kind": "artifact", "title": "Source", "content": "x"}}
            ]
        }]);

        let messages: Vec<AgentMessage> = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(messages[0].parts.len(), 7);
        assert_eq!(serde_json::to_value(messages).unwrap(), json);
    }

    #[test]
    fn unknown_message_parts_are_rejected_but_unknown_view_blocks_are_preserved() {
        let value = serde_json::json!([{
            "id": "message-1",
            "role": "assistant",
            "parts": [{"type": "view", "block": {"kind": "future_widget", "payload": "preserved"}}]
        }]);
        let messages: Vec<AgentMessage> = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(messages).unwrap(), value);

        let unknown_part = serde_json::json!([{
            "id": "message-1",
            "role": "assistant",
            "parts": [{"type": "unrecognized", "payload": "ignored"}]
        }]);
        assert!(serde_json::from_value::<Vec<AgentMessage>>(unknown_part).is_err());
    }

    #[test]
    fn message_size_limits_are_checked() {
        let large_message = AgentMessage {
            id: "message-1".to_owned(),
            role: MessageRole::User,
            parts: vec![MessagePart::Text {
                text: "x".repeat(750_001),
            }],
        };
        assert!(validate_messages(&[large_message]).is_err());
    }
}
