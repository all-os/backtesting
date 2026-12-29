import { resolve } from "node:path";
import { BACKTEST_DATABASE_FILE, runBacktest } from "./src/backtest.ts";
import type { BacktestConfig } from "./src/types.ts";

export { calculateBacktest, runBacktest } from "./src/backtest.ts";
export { readParquetCandles, validateCandles, hashFile } from "./src/dataset.ts";
export { resampleCandles } from "./src/resample.ts";
export { persistBacktest } from "./src/persistence.ts";
export type * from "./src/types.ts";

async function main(): Promise<void> {
  const datasetPath = resolve(import.meta.dir, "../dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet");
  const config: BacktestConfig = {};

  const result = await runBacktest({ datasetPath, config });
  console.log(JSON.stringify({
    id: result.id,
    datasetHash: result.datasetHash,
    candles: Object.fromEntries(
      Object.entries(result.candles).map(([timeframe, candles]) => [timeframe, candles.length]),
    ),
    indicators: result.indicators.map(({ timeframe, id, version }) => ({ timeframe, id, version })),
    decisions: result.decisions.length,
    database: BACKTEST_DATABASE_FILE,
  }, null, 2));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
