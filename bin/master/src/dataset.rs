use std::{
    fs::File,
    io::{BufReader, Read},
    path::Path,
};

use anyhow::{Context, Result, bail, ensure};
use arrow::array::{Array, Float64Array, TimestampMillisecondArray};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Candle {
    /// Unix timestamp in milliseconds.
    pub timestamp: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

pub struct LoadedDataset {
    pub candles: Vec<Candle>,
    pub sha256: String,
}

pub fn read_dataset(path: &Path) -> Result<LoadedDataset> {
    let sha256 = fingerprint(path)?;
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let reader = ParquetRecordBatchReaderBuilder::try_new(file)
        .with_context(|| format!("reading Parquet metadata from {}", path.display()))?
        .with_batch_size(16_384)
        .build()
        .context("building Parquet reader")?;

    let mut candles = Vec::new();
    let mut previous_timestamp = None;

    for batch in reader {
        let batch = batch.context("reading Parquet record batch")?;
        let timestamps = batch
            .column_by_name("timestamp")
            .and_then(|column| column.as_any().downcast_ref::<TimestampMillisecondArray>())
            .context("Parquet column 'timestamp' must be a millisecond timestamp")?;
        let open = float_column(&batch, "open")?;
        let high = float_column(&batch, "high")?;
        let low = float_column(&batch, "low")?;
        let close = float_column(&batch, "close")?;
        let volume = float_column(&batch, "volume")?;

        for row in 0..batch.num_rows() {
            ensure!(
                !timestamps.is_null(row)
                    && !open.is_null(row)
                    && !high.is_null(row)
                    && !low.is_null(row)
                    && !close.is_null(row)
                    && !volume.is_null(row),
                "null value in candle row"
            );

            let timestamp = timestamps.value(row);
            if let Some(previous) = previous_timestamp {
                ensure!(
                    timestamp > previous,
                    "Parquet timestamps must be strictly increasing"
                );
            }
            previous_timestamp = Some(timestamp);

            let candle = Candle {
                timestamp,
                open: open.value(row),
                high: high.value(row),
                low: low.value(row),
                close: close.value(row),
                volume: volume.value(row),
            };
            ensure!(
                [
                    candle.open,
                    candle.high,
                    candle.low,
                    candle.close,
                    candle.volume
                ]
                .into_iter()
                .all(f64::is_finite),
                "non-finite OHLCV value in candle row"
            );
            candles.push(candle);
        }
    }

    if candles.is_empty() {
        bail!("Parquet dataset contains no candles");
    }

    Ok(LoadedDataset { candles, sha256 })
}

fn fingerprint(path: &Path) -> Result<String> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }

    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn float_column<'a>(
    batch: &'a arrow::record_batch::RecordBatch,
    name: &str,
) -> Result<&'a Float64Array> {
    batch
        .column_by_name(name)
        .and_then(|column| column.as_any().downcast_ref::<Float64Array>())
        .with_context(|| format!("Parquet column '{name}' must be Float64"))
}
