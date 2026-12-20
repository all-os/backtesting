pub mod chart;
pub mod create_backtest;
pub mod datasets;
pub mod engine_state;
pub mod finish;
pub mod next;
pub mod playback;
pub mod prev;
pub mod replay;
pub mod runner;
pub mod status;
pub mod undo;
pub mod updates;

use serde::Deserialize;
use uuid::Uuid;

#[derive(Deserialize)]
pub struct IdempotencyRequest {
    pub idempotency_key: String,
}

pub fn parse_idempotency_key(value: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value.trim()).map_err(|_| "idempotency_key must be a UUID".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idempotency_key_body_field_must_be_a_uuid() {
        let expected = Uuid::new_v4();
        assert_eq!(
            parse_idempotency_key(&expected.to_string()).unwrap(),
            expected
        );
        assert!(parse_idempotency_key("not-a-uuid").is_err());
    }
}
