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
`run({ index, candle, timeframes, parameters })`. Rules may also declare
`evaluateOn`, a list of timeframe closes that trigger evaluation. For example,
`evaluateOn: ["30m"]` runs a rule only when a new 30-minute candle closes.
Unspecified schedules default to `["1m"]` for compatibility with existing
rules. The `timeframes` map contains the latest closed candle and indicator
values for each timeframe. Indicator values include current and previous
outputs; `isNewCandle` is true only on a decision step that can see a newly
closed candle. This lets rules use causal, cross-timeframe values without
reading future candles.

By default, all discovered indicators and strategy rules are used. The JSON
configuration can select indicators and strategy rules; listed strategy rules
run in the configured order. Strategy modules are discovered and selected once
per backtest; the selected metadata is reused when creating the backtest
identity. Rules are dispatched only when one of their declared `evaluateOn`
timeframes closes. An explicit empty list disables indicators or strategy
rules. Indicator modules still calculate their aligned series for the dataset;
the engine supplies strategies with only the values available at each decision
step. Custom indicators must not use future candles when calculating earlier
series values.

The replay API is separate from calculation:

```ts
import { openReplay } from "../replay-service/index.ts";

const replay = openReplay("backtests.sqlite", backtestId);
const firstFrame = replay.next();
replay.close();
```
