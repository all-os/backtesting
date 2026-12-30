# Backtesting engine

The engine reads a UTC 1-minute OHLCV Parquet dataset, validates it, derives
complete UTC-aligned 30-minute and 1-hour candles, runs the indicator modules,
evaluates the configured strategy, and atomically stores complete results in
SQLite. It does not execute orders.

```sh
bun install
bun run index.ts
bun test
```

The local API server is a separate process from the backtest CLI. Start it from
this directory with `./local.sh server`; it listens on `127.0.0.1:8787` and exposes
`GET /api/strategy-lab/engine/datasets`, which lists `.parquet` files from `dataset/` and returns
metadata from matching `<name>.json` sidecars in a `metadata` map keyed by dataset
name. Each sidecar must contain a matching `name` and non-empty `symbol`,
`granularity`, and `source` strings. Dataset selection is owned by the UI and is
not read from the engine API's catalog.

The CLI reads its configuration from `config.json` in this directory and writes
`backtests.sqlite` inside `bin/engine`. The required `dataset` value is a
filename without a path or extension, read from `bin/engine/dataset/<name>.parquet`.
Only entries explicitly listed in `config.json` are loaded; omitted indicators
and an omitted strategy is not run. Each configured id must match a module
filename and its declared id. Indicator IDs are listed under each timeframe;
their parameters are fixed by their contracts, not overridden by config. For
example, to run RSI on 30-minute and 1-hour candles and select one strategy rule:

```json
{
  "dataset": "binance-futures-BTCUSDT-1m",
  "indicators": {
    "30m": ["rsi"],
    "1h": ["rsi"]
  },
  "strategy": {
    "id": "rsi-30m-confirmed-by-1h",
    "version": "1.0.0"
  }
}
```

The dataset path remains configured in `index.ts`.

Indicators are loaded directly from `Indicators/<id>.ts` (or `.js`) and reused
for every configured timeframe. Each indicator exports `definition` metadata
(stable id/version, fixed parameters, and output nullability) alongside the
fixed contract `run({ ChartGenerator, ohlcvData })`; when metadata is kept
outside an immutable implementation, it may be provided by
`Indicators/<id>.metadata.ts` instead. Strategy modules are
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

Only one strategy rule can be configured at a time; it runs when one of its
declared `evaluateOn` timeframes closes. Its selected metadata is reused when
creating the backtest identity. An unknown configured id (or a module whose
declared id does not match) is an error. Omitting `strategy` disables strategy
evaluation; explicit empty lists remain available to disable indicators.
Indicator modules calculate their aligned series for the dataset; the engine
supplies the strategy with only the values available at each decision step.
Custom indicators must not use future candles when calculating earlier series
values.

The replay API is separate from calculation:

```ts
import { openReplay } from "../replay-service/index.ts";

const replay = openReplay("backtests.sqlite", backtestId);
const firstFrame = replay.next();
replay.close();
```
