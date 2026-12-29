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
Only entries explicitly listed in `config.json` are loaded; omitted indicators
and strategy rules are not run. Each configured id must match a module filename
and its declared id. For example, to select the 30-minute RSI indicator and its
strategy rule:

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

Indicators are loaded directly from
`Timeframes/<timeframe>/Indicators/<id>.ts` (or `.js`). Each module exports the
fixed contract `run({ ChartGenerator, ohlcvData })`. Engine-side metadata in
`src/indicator-metadata.ts` provides stable versions, parameters, and output
nullability without editing indicator contract files. Strategy modules are
loaded from `Strategy/<id>.ts` (or `.js`) and export a `definition` containing
an `id`, `version`, and `run({ index, candle, timeframes, parameters })`. Rules
may also declare `evaluateOn`, a list of timeframe closes that trigger
evaluation. For example, `evaluateOn: ["30m"]` runs a rule only when a new
30-minute candle closes. Unspecified schedules default to `["1m"]` for
compatibility with existing rules. The `timeframes` map contains the latest
closed candle and indicator values for each timeframe. Indicator values include
current and previous outputs; `isNewCandle` is true only on a decision step
that can see a newly closed candle. This lets rules use causal, cross-timeframe
values without reading future candles.

Configured strategy rules run in the configured order, and their selected
metadata is reused when creating the backtest identity. An unknown configured
id (or a module whose declared id does not match) is an error. Rules are
dispatched only when one of their declared `evaluateOn` timeframes closes. An
explicit empty list disables indicators or strategy rules. Indicator modules
calculate their aligned series for the dataset; the engine supplies strategies
with only the values available at each decision step. Custom indicators must
not use future candles when calculating earlier series values.

The replay API is separate from calculation:

```ts
import { openReplay } from "../replay-service/index.ts";

const replay = openReplay("backtests.sqlite", backtestId);
const firstFrame = replay.next();
replay.close();
```
