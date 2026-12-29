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
`backtests.sqlite` at the repository root. Override paths or provide a JSON
configuration with:

```sh
bun run index.ts --dataset /path/data.parquet --database /path/results.sqlite --config config.json
```

For example, `config.json` can select an indicator and declare rules (in order):

```json
{
  "indicators": {
    "30m": [
      { "id": "rsi" }
    ]
  },
  "strategy": {
    "rules": [
      { "id": "example", "version": "1.0.0", "parameters": {} }
    ]
  }
}
```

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
