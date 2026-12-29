# Backtesting engine

Deterministic, in-memory 1m backtest engine with UTC-aligned higher timeframes,
bounded Bun workers for indicators, a long-only RSI strategy, and versioned
SQLite result persistence.

## Run

From `bin/engine`, set `BACKTEST_DB_PATH` to a persistent SQLite file and run:

```bash
BACKTEST_DB_PATH=./backtests.sqlite bun run start
```

For a local run with a default database at `bin/engine/backtests.sqlite`:

```bash
./local.sh
```

Additional CLI arguments are forwarded, for example `./local.sh --workers 1`.

By default the engine reads
`bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet` relative to the
repository root. Override the dataset, worker count, or run ID with:

```bash
BACKTEST_DB_PATH=./backtests.sqlite bun run start -- \
  --dataset ../dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet \
  --workers 2 \
  --run-id btcusdt-rsi-example
```

The database path must be a file path; in-memory SQLite databases are rejected.
The CLI stores one complete, schema-versioned `BacktestResult` per `runId`.

## Defaults

- 1m execution timeline; fully completed 30m and 1h candles are resampled from
  the 1m input.
- RSI(14) on both timeframes; 30m RSI drives BUY (`<= 30`) and SELL (`>= 70`).
  1h RSI is available as context and does not affect the default rule.
- Market orders fill at the next available 1m open. Stops are 1% below effective
  entry price and are checked from the following candle.
- Default capital is 10,000, commission is 0.1%, slippage is 0.05%, and sizing
  uses all available capital. These are explicit `execution` settings and can be
  changed in `config.ts`.
- Missing 1m bars are never fabricated. Higher-timeframe intervals with gaps or
  an incomplete dataset tail are omitted.

Indicator modules implement `run({ ChartGenerator, ohlcvData, config })` and
return `{ schemaVersion: 1, outputs, visual }`. Outputs are validated for
alignment and finite-or-null values. Worker execution is bounded by
`execution.maxWorkers` and does not sandbox indicator code.

## Development

```bash
bun install
bun run check
bun test
```

Tests use synthetic data and do not require loading the full Parquet dataset.
`contract.ts` is the unchanged reference RSI indicator contract.
