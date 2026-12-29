# Backtesting engine

The engine reads a UTC 1-minute OHLCV Parquet dataset, validates it, derives
complete UTC-aligned 30-minute and 1-hour candles, runs the indicator modules,
evaluates configured strategy rules, and atomically stores complete results in
SQLite. It does not execute orders.

```sh
bun install
bun run index.ts
bun test
```

The CLI reads its configuration from `config.json` in this directory and writes
`backtests.sqlite` inside `bin/engine`. The required `dataset` value is a
filename without a path or extension, read from `bin/engine/dataset/<name>.parquet`.
The default `{}` selects all discovered indicators and strategy rules. For
example, to select only the 30-minute RSI indicator and its strategy rule:

```json
{
  "dataset": "binance-futures-BTCUSDT-1m",
  "indicators": {
    "30m": [{ "id": "rsi" }]
  },
  "strategy": {
    "rules": [{ "id": "rsi-30m-cross", "version": "1.0.0" }]
  }
}
```

The dataset path remains configured in `index.ts`.

Indicators are discovered in `Timeframes/<timeframe>/Indicators`. Each module
exports the fixed contract `run({ ChartGenerator, ohlcvData })`. Engine-side
metadata in `src/indicator-metadata.ts` provides stable versions, parameters,
and output nullability without editing indicator contract files. Strategy
modules in `Strategy/` export a `definition` containing an `id`, `version`, and
`run({ index, candle, timeframes, parameters })`. The `timeframes` map contains
the latest closed candle and indicator snapshots for each timeframe. Indicator
snapshots preserve each indicator's output names and include current and
previous values; `isNewCandle` is true only on the first decision step that can
see a newly closed candle. This lets rules use causal, cross-timeframe values
without reading future candles or repeating a signal for the same higher-timeframe
close.

By default, all discovered indicators and strategy rules are used. The JSON
configuration can select indicators and strategy rules; listed strategy rules
run in the configured order. An explicit empty list disables them for that
timeframe or strategy. Indicator modules still calculate their aligned series
for the dataset; the engine supplies strategies with only the values available
at each decision step. Custom indicators must not use future candles when
calculating earlier series values.

The replay API is separate from calculation:

```ts
import { openReplay } from "../replay-service/index.ts";

const replay = openReplay("backtests.sqlite", backtestId);
const firstFrame = replay.next();
replay.close();
```
