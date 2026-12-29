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

By default the CLI reads
`../dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet` and writes
`backtests.sqlite` inside `bin/engine`. The dataset path and configuration are
hardcoded in `index.ts`; edit them there to change the input or select indicators
and strategy rules.

Indicators are discovered in `Timeframes/<timeframe>/Indicators`. Each module
exports the fixed contract `run({ ChartGenerator, ohlcvData })`. Engine-side
metadata in `src/indicator-metadata.ts` provides stable versions, parameters,
and output nullability without editing indicator contract files. Strategy
modules in `Strategy/` export a `definition` containing an `id`, `version`, and
`run({ index, candle, outputs, parameters })`. The JSON configuration selects
indicators and declares rules in execution order.

The replay API is separate from calculation:

```ts
import { openReplay } from "../replay-service/index.ts";

const replay = openReplay("backtests.sqlite", backtestId);
const firstFrame = replay.next();
replay.close();
```
