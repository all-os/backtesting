use std::collections::{BTreeMap, HashSet};

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use crate::dataset::Candle;

const MINUTE_MS: i64 = 60_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimeframeDefinition {
    pub label: String,
    pub minutes: usize,
    duration_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ChartOhlcv {
    pub time: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct AggregatedChartBar {
    #[serde(rename = "completedAtIndex")]
    pub completed_at_index: usize,
    pub bar: ChartOhlcv,
}

#[derive(Clone, Debug, Serialize)]
pub struct ChartBarsPage {
    pub backtest_id: Uuid,
    pub revision_id: String,
    pub dataset_sha256: Option<String>,
    pub from: usize,
    pub through_exclusive: usize,
    pub timeframes: BTreeMap<String, Vec<AggregatedChartBar>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct CacheIdentity {
    backtest_id: Uuid,
    revision_id: String,
    dataset_sha256: Option<String>,
    timeframes: Vec<TimeframeDefinition>,
}

#[derive(Debug)]
struct CurrentFrame {
    bucket_start: i64,
    candle: Candle,
}

#[derive(Debug)]
struct CompletedBar {
    completed_at_index: usize,
    candle: Candle,
}

#[derive(Debug)]
struct TimeframeAggregator {
    definition: TimeframeDefinition,
    current: Option<CurrentFrame>,
}

impl TimeframeAggregator {
    fn new(definition: TimeframeDefinition) -> Self {
        Self {
            definition,
            current: None,
        }
    }

    fn update(&mut self, candle: &Candle, index: usize) -> Result<Option<CompletedBar>> {
        let bucket_start = candle
            .timestamp
            .div_euclid(self.definition.duration_ms)
            .checked_mul(self.definition.duration_ms)
            .context("timeframe bucket timestamp overflow")?;

        let Some(current) = self.current.as_mut() else {
            self.current = Some(CurrentFrame {
                bucket_start,
                candle: Candle {
                    timestamp: bucket_start,
                    ..candle.clone()
                },
            });
            return Ok(None);
        };

        if bucket_start == current.bucket_start {
            let volume = current.candle.volume + candle.volume;
            ensure!(volume.is_finite(), "aggregated volume is not finite");
            current.candle.high = current.candle.high.max(candle.high);
            current.candle.low = current.candle.low.min(candle.low);
            current.candle.close = candle.close;
            current.candle.volume = volume;
            return Ok(None);
        }

        ensure!(
            bucket_start > current.bucket_start,
            "timestamp moved backwards for timeframe '{}'",
            self.definition.label
        );
        let completed = CompletedBar {
            completed_at_index: index,
            candle: current.candle.clone(),
        };
        self.current = Some(CurrentFrame {
            bucket_start,
            candle: Candle {
                timestamp: bucket_start,
                ..candle.clone()
            },
        });
        Ok(Some(completed))
    }

    fn flush(&mut self, index: usize) -> Option<CompletedBar> {
        self.current.take().map(|current| CompletedBar {
            completed_at_index: index,
            candle: current.candle,
        })
    }
}

#[derive(Debug)]
pub struct ChartAggregationCache {
    identity: CacheIdentity,
    processed_count: usize,
    flushed: bool,
    aggregators: Vec<TimeframeAggregator>,
    completed: BTreeMap<String, Vec<CompletedBar>>,
}

impl ChartAggregationCache {
    pub fn new(
        backtest_id: Uuid,
        revision_id: String,
        dataset_sha256: Option<String>,
        timeframes: Vec<TimeframeDefinition>,
    ) -> Self {
        let aggregators = timeframes
            .iter()
            .cloned()
            .map(TimeframeAggregator::new)
            .collect();
        let completed = timeframes
            .iter()
            .map(|timeframe| (timeframe.label.clone(), Vec::new()))
            .collect();
        Self {
            identity: CacheIdentity {
                backtest_id,
                revision_id,
                dataset_sha256,
                timeframes,
            },
            processed_count: 0,
            flushed: false,
            aggregators,
            completed,
        }
    }

    pub fn matches(
        &self,
        backtest_id: Uuid,
        revision_id: &str,
        dataset_sha256: Option<&str>,
        timeframes: &[TimeframeDefinition],
    ) -> bool {
        self.identity.backtest_id == backtest_id
            && self.identity.revision_id == revision_id
            && self.identity.dataset_sha256.as_deref() == dataset_sha256
            && self.identity.timeframes == timeframes
    }

    pub fn processed_count(&self) -> usize {
        self.processed_count
    }

    pub fn process(&mut self, from: usize, candles: &[Candle], dataset_size: usize) -> Result<()> {
        ensure!(
            from == self.processed_count,
            "chart aggregation expected source index {}, got {from}",
            self.processed_count
        );
        ensure!(
            from.saturating_add(candles.len()) <= dataset_size,
            "chart aggregation range exceeds dataset size"
        );
        ensure!(!self.flushed, "cannot aggregate candles after final flush");

        for (offset, candle) in candles.iter().enumerate() {
            let index = from + offset;
            for aggregator in &mut self.aggregators {
                if let Some(completed) = aggregator.update(candle, index)? {
                    self.completed
                        .get_mut(&aggregator.definition.label)
                        .expect("aggregator has a matching output stream")
                        .push(completed);
                }
            }
        }
        self.processed_count += candles.len();

        if self.processed_count == dataset_size && dataset_size > 0 {
            let last_index = dataset_size - 1;
            for aggregator in &mut self.aggregators {
                if let Some(completed) = aggregator.flush(last_index) {
                    self.completed
                        .get_mut(&aggregator.definition.label)
                        .expect("aggregator has a matching output stream")
                        .push(completed);
                }
            }
            self.flushed = true;
        }
        Ok(())
    }

    pub fn page(&self, from: usize, through_exclusive: usize) -> ChartBarsPage {
        let timeframes = self
            .completed
            .iter()
            .map(|(label, bars)| {
                let start = bars.partition_point(|bar| bar.completed_at_index < from);
                let end = bars.partition_point(|bar| bar.completed_at_index < through_exclusive);
                let page = bars[start..end]
                    .iter()
                    .map(|bar| AggregatedChartBar {
                        completed_at_index: bar.completed_at_index,
                        bar: ChartOhlcv {
                            time: bar.candle.timestamp as f64 / 1_000.0,
                            open: bar.candle.open,
                            high: bar.candle.high,
                            low: bar.candle.low,
                            close: bar.candle.close,
                            volume: bar.candle.volume,
                        },
                    })
                    .collect();
                (label.clone(), page)
            })
            .collect();

        ChartBarsPage {
            backtest_id: self.identity.backtest_id,
            revision_id: self.identity.revision_id.clone(),
            dataset_sha256: self.identity.dataset_sha256.clone(),
            from,
            through_exclusive,
            timeframes,
        }
    }
}

pub fn parse_timeframes(engine_state: &Value) -> Result<Vec<TimeframeDefinition>> {
    let values = engine_state
        .pointer("/aggregator/timeframes")
        .and_then(Value::as_array)
        .context("engine state has no aggregator timeframe list")?;
    let mut labels = HashSet::with_capacity(values.len());
    let mut definitions = Vec::with_capacity(values.len());
    for value in values {
        let label = value
            .get("label")
            .and_then(Value::as_str)
            .context("engine timeframe has no label")?
            .to_string();
        let minutes = value
            .get("minutes")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .context("engine timeframe has invalid minutes")?;
        ensure!(
            minutes > 1 && label == timeframe_label(minutes) && label != "1m",
            "invalid chart aggregation timeframe '{label}'"
        );
        ensure!(
            labels.insert(label.clone()),
            "duplicate chart aggregation timeframe '{label}'"
        );
        let duration_ms = i64::try_from(minutes)
            .context("timeframe minutes exceed supported range")?
            .checked_mul(MINUTE_MS)
            .context("timeframe duration exceeds supported range")?;
        definitions.push(TimeframeDefinition {
            label,
            minutes,
            duration_ms,
        });
    }
    Ok(definitions)
}

fn timeframe_label(minutes: usize) -> String {
    if minutes % 1_440 == 0 {
        format!("{}d", minutes / 1_440)
    } else if minutes % 60 == 0 {
        format!("{}h", minutes / 60)
    } else {
        format!("{minutes}m")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn timeframe(label: &str, minutes: usize) -> TimeframeDefinition {
        TimeframeDefinition {
            label: label.to_string(),
            minutes,
            duration_ms: minutes as i64 * MINUTE_MS,
        }
    }

    fn candle(timestamp: i64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Candle {
        Candle {
            timestamp,
            open,
            high,
            low,
            close,
            volume,
        }
    }

    #[test]
    fn aggregates_buckets_and_flushes_the_last_partial_bar() {
        let backtest_id = Uuid::new_v4();
        let mut cache = ChartAggregationCache::new(
            backtest_id,
            "builtin".to_string(),
            Some("dataset".to_string()),
            vec![timeframe("2m", 2)],
        );
        let candles = vec![
            candle(0, 10.0, 12.0, 9.0, 11.0, 2.0),
            candle(60_000, 11.0, 13.0, 10.0, 12.0, 3.0),
            candle(120_000, 12.0, 14.0, 11.0, 13.0, 5.0),
            candle(300_000, 13.0, 15.0, 12.0, 14.0, 7.0),
        ];

        cache.process(0, &candles[..2], candles.len()).unwrap();
        let first_page = cache.page(0, 2);
        assert!(first_page.timeframes["2m"].is_empty());

        cache.process(2, &candles[2..], candles.len()).unwrap();
        let page = cache.page(0, candles.len());
        let bars = &page.timeframes["2m"];
        assert_eq!(bars.len(), 3);
        assert_eq!(bars[0].completed_at_index, 2);
        assert_eq!(bars[0].bar.time, 0.0);
        assert_eq!(bars[0].bar.open, 10.0);
        assert_eq!(bars[0].bar.high, 13.0);
        assert_eq!(bars[0].bar.low, 9.0);
        assert_eq!(bars[0].bar.close, 12.0);
        assert_eq!(bars[0].bar.volume, 5.0);
        assert_eq!(bars[1].completed_at_index, 3);
        assert_eq!(bars[1].bar.time, 120.0);
        assert_eq!(bars[2].completed_at_index, 3);
        assert_eq!(bars[2].bar.time, 240.0);
    }

    #[test]
    fn filters_output_by_source_index_and_preserves_gaps() {
        let mut cache = ChartAggregationCache::new(
            Uuid::new_v4(),
            "builtin".to_string(),
            None,
            vec![timeframe("2m", 2)],
        );
        let candles = vec![
            candle(0, 1.0, 1.0, 1.0, 1.0, 1.0),
            candle(60_000, 2.0, 2.0, 2.0, 2.0, 1.0),
            candle(180_000, 3.0, 3.0, 3.0, 3.0, 1.0),
        ];
        cache.process(0, &candles, candles.len()).unwrap();

        let page = cache.page(2, 3);
        let bars = &page.timeframes["2m"];
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].completed_at_index, 2);
        assert_eq!(bars[0].bar.time, 0.0);
        assert_eq!(bars[1].completed_at_index, 2);
        assert_eq!(bars[1].bar.time, 120.0);
    }

    #[test]
    fn parses_engine_timeframes_and_rejects_invalid_or_duplicate_entries() {
        let state = serde_json::json!({
            "aggregator": {
                "timeframes": [
                    {"label": "5m", "minutes": 5},
                    {"label": "1h", "minutes": 60}
                ]
            }
        });
        let parsed = parse_timeframes(&state).unwrap();
        assert_eq!(parsed[0].label, "5m");
        assert_eq!(parsed[1].duration_ms, 3_600_000);

        let duplicate = serde_json::json!({
            "aggregator": {
                "timeframes": [
                    {"label": "5m", "minutes": 5},
                    {"label": "5m", "minutes": 10}
                ]
            }
        });
        assert!(parse_timeframes(&duplicate).is_err());

        let mismatched_label = serde_json::json!({
            "aggregator": {
                "timeframes": [{"label": "15m", "minutes": 5}]
            }
        });
        assert!(parse_timeframes(&mismatched_label).is_err());
    }
}
