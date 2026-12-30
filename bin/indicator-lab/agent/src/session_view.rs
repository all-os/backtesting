use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

const PROGRESS_STAGES: &[(&str, &str)] = &[
    ("preparing", "Preparation"),
    ("request_review", "Request review"),
    ("source_translation", "Source translation"),
    ("specification", "Technical specification"),
    ("memory_lookup", "Prior implementation lookup"),
    ("implementation", "Indicator implementation"),
    ("contract_composition", "Contract composition"),
    ("contract_validation", "Contract validation"),
    ("memory_storage", "Implementation memory"),
    ("quick_edit", "Quick Edit"),
];

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentUiManifest {
    pub(crate) schema_version: u32,
    pub(crate) title: String,
    pub(crate) empty_state: EmptyState,
    pub(crate) composer: Composer,
    pub(crate) progress_stages: Vec<ProgressStage>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmptyState {
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) saved_chat_hint: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Composer {
    pub(crate) placeholder: String,
    pub(crate) submit_label: String,
    pub(crate) stop_label: String,
    pub(crate) modes: Vec<ModeOption>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModeOption {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) description: String,
    pub(crate) inputs: Vec<ModeInput>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModeInput {
    pub(crate) key: String,
    pub(crate) source: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProgressStage {
    pub(crate) id: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionUpdate {
    pub(crate) schema_version: u32,
    pub(crate) run_id: String,
    pub(crate) sequence: u64,
    pub(crate) session_id: Option<String>,
    pub(crate) status: String,
    pub(crate) terminal: bool,
    pub(crate) blocks: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionSnapshot {
    pub(crate) schema_version: u32,
    pub(crate) run_id: String,
    pub(crate) session_id: Option<String>,
    pub(crate) status: String,
    pub(crate) last_sequence: u64,
    pub(crate) events: Vec<SessionUpdate>,
}

pub(crate) fn manifest() -> AgentUiManifest {
    AgentUiManifest {
        schema_version: 1,
        title: "AI agent".to_owned(),
        empty_state: EmptyState {
            title: "Start a session".to_owned(),
            description: "Describe the work you want the agent to do.".to_owned(),
            saved_chat_hint: "Create a new chat to save this conversation.".to_owned(),
        },
        composer: Composer {
            placeholder: "Message…".to_owned(),
            submit_label: "Send message".to_owned(),
            stop_label: "Stop the agent".to_owned(),
            modes: vec![
                ModeOption {
                    id: "prototype".to_owned(),
                    label: "Prototype".to_owned(),
                    description: "Specify and generate an indicator.".to_owned(),
                    inputs: Vec::new(),
                },
                ModeOption {
                    id: "quick_edit".to_owned(),
                    label: "Quick Edit".to_owned(),
                    description: "Make a focused change to the editor contract.".to_owned(),
                    inputs: vec![ModeInput {
                        key: "contract_source".to_owned(),
                        source: "editor_source".to_owned(),
                    }],
                },
            ],
        },
        progress_stages: PROGRESS_STAGES
            .iter()
            .map(|(id, label)| ProgressStage {
                id: (*id).to_owned(),
                label: (*label).to_owned(),
            })
            .collect(),
    }
}

pub(crate) fn progress_stage_label(id: &str) -> &'static str {
    PROGRESS_STAGES
        .iter()
        .find_map(|(stage_id, label)| (*stage_id == id).then_some(*label))
        .unwrap_or("Progress")
}
