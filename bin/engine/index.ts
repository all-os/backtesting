import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { runBacktest } from "./backtest";
import { DEFAULT_CONFIG, validateEngineConfig } from "./config";
import { defaultDatasetPath, loadParquetDataset } from "./data";
import { createIndicatorTasks, executeIndicators } from "./indicators";
import { createSQLiteRepository } from "./persistence";
import { resampleTimeframes } from "./timeframes";
import type { BacktestResult, EngineConfig } from "./types";

export async function executeBacktest(options: {
  datasetPath?: string;
  config?: EngineConfig;
  runId?: string;
} = {}): Promise<BacktestResult> {
  const config = structuredClone(options.config ?? DEFAULT_CONFIG);
  validateEngineConfig(config);
  const loaded = await loadParquetDataset(options.datasetPath ?? defaultDatasetPath());
  const seriesByTimeframe = resampleTimeframes(
    loaded.data,
    config.timeframes.map(({ timeframe }) => timeframe),
  );
  const tasks = createIndicatorTasks(seriesByTimeframe, config.timeframes);
  const indicatorResults = await executeIndicators(tasks, config.execution.maxWorkers);

  return runBacktest({
    runId: options.runId ?? randomUUID(),
    config,
    dataset: loaded.dataset,
    data: loaded.data,
    seriesByTimeframe,
    indicatorResults,
  });
}

function parseArguments(argv: readonly string[]): {
  datasetPath?: string;
  runId?: string;
  maxWorkers?: number;
} {
  const parsed: { datasetPath?: string; runId?: string; maxWorkers?: number } = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--dataset") {
      const value = argv[++index];
      if (!value) throw new Error("--dataset requires a path");
      parsed.datasetPath = resolve(value);
    } else if (argument === "--run-id") {
      const value = argv[++index];
      if (!value) throw new Error("--run-id requires a value");
      parsed.runId = value;
    } else if (argument === "--workers") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--workers must be a positive integer");
      }
      parsed.maxWorkers = value;
    } else if (argument === "--help" || argument === "-h") {
      console.log(
        "Usage: bun run index.ts [--dataset <path>] [--run-id <id>] [--workers <count>]\n" +
          "Set BACKTEST_DB_PATH to a persistent SQLite file before running.",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument "${argument}"`);
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArguments(Bun.argv.slice(2));
  const databasePath = process.env.BACKTEST_DB_PATH;
  if (!databasePath) {
    throw new Error("BACKTEST_DB_PATH must point to a persistent SQLite file");
  }
  const config = structuredClone(DEFAULT_CONFIG);
  if (args.maxWorkers !== undefined) config.execution.maxWorkers = args.maxWorkers;
  const repository = createSQLiteRepository(databasePath);
  try {
    const result = await executeBacktest({
      datasetPath: args.datasetPath,
      config,
      runId: args.runId,
    });
    repository.save(result);
    console.log(
      JSON.stringify({
        runId: result.runId,
        schemaVersion: result.schemaVersion,
        dataset: result.dataset.id,
        trades: result.metrics.closedTrades,
        finalEquity: result.metrics.finalEquity,
        totalReturn: result.metrics.totalReturn,
        persistedTo: resolve(databasePath),
      }),
    );
  } finally {
    repository.close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
