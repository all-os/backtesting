import { resolve } from "node:path";
import { runBacktest } from "./src/backtest.ts";
import type { BacktestConfig } from "./src/types.ts";

export { calculateBacktest, runBacktest } from "./src/backtest.ts";
export { readParquetCandles, validateCandles, hashFile } from "./src/dataset.ts";
export { resampleCandles } from "./src/resample.ts";
export { persistBacktest } from "./src/persistence.ts";
export type * from "./src/types.ts";

function argument(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}.`);
  return value;
}

async function main(args: string[]): Promise<void> {
  const datasetPath = resolve(argument(
    args,
    "--dataset",
    resolve(import.meta.dir, "../dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet"),
  ));
  const databasePath = resolve(argument(args, "--database", resolve(import.meta.dir, "../../backtests.sqlite")));
  const configPath = args.includes("--config") ? resolve(argument(args, "--config", "")) : undefined;
  const config = configPath
    ? JSON.parse(await Bun.file(configPath).text()) as BacktestConfig
    : {};

  const result = await runBacktest({ datasetPath, databasePath, config });
  console.log(JSON.stringify({
    id: result.id,
    datasetHash: result.datasetHash,
    candles: Object.fromEntries(
      Object.entries(result.candles).map(([timeframe, candles]) => [timeframe, candles.length]),
    ),
    indicators: result.indicators.map(({ timeframe, id, version }) => ({ timeframe, id, version })),
    decisions: result.decisions.length,
    databasePath,
  }, null, 2));
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
