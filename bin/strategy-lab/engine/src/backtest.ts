import { resolve } from "node:path";
import { canonicalJson, sha256 } from "./canonical.ts";
import { hashFile, readParquetCandles } from "./dataset.ts";
import { runIndicators, assertSerializableConfig, indicatorIdentity } from "./indicators.ts";
import { persistBacktest } from "./persistence.ts";
import { resampleCandles } from "./resample.ts";
import { evaluateStrategy, prepareStrategy, strategyIdentity } from "./strategy.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";
import {
  TIMEFRAMES,
  type BacktestConfig,
  type BacktestResult,
  type Candle,
} from "./types.ts";

export { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";

export const BACKTEST_DATABASE_FILE = resolve(import.meta.dir, "../backtests.sqlite");

export interface RunBacktestOptions {
  datasetPath: string;
  config?: BacktestConfig;
}

export async function calculateBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const config = options.config ?? {};
  assertSerializableConfig(config);
  const datasetHash = await hashFile(options.datasetPath);
  const candles1m = await readParquetCandles(options.datasetPath);
  if (await hashFile(options.datasetPath) !== datasetHash) {
    throw new Error("The input dataset changed while the backtest was being calculated.");
  }
  const candles: Record<(typeof TIMEFRAMES)[number], Candle[]> = {
    "1m": candles1m,
    "30m": resampleCandles(candles1m, "30m"),
    "1h": resampleCandles(candles1m, "1h"),
  };
  const strategy = await prepareStrategy(config);
  const indicators = await runIndicators(candles, config);
  const decisions = await evaluateStrategy(candles, indicators, strategy);

  const identity = {
    datasetHash,
    config,
    engineVersion: ENGINE_VERSION,
    persistenceSchemaVersion: PERSISTENCE_SCHEMA_VERSION,
    indicators: indicatorIdentity(indicators),
    strategy: strategyIdentity(strategy),
    timeframes: TIMEFRAMES,
    resampling: { "30m": 30, "1h": 60, alignment: "UTC", incomplete: "discard" },
  };
  return {
    id: sha256(canonicalJson(identity)),
    createdAt: new Date().toISOString(),
    datasetPath: options.datasetPath,
    datasetHash,
    config,
    candles,
    indicators,
    decisions,
  };
}

export async function runBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const result = await calculateBacktest(options);
  persistBacktest(BACKTEST_DATABASE_FILE, result);
  return result;
}
