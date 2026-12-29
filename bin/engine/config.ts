import { resolve } from "node:path";
import type { EngineConfig, Timeframe } from "./types";
import { timeframeSeconds } from "./timeframes";

export const DEFAULT_CONFIG: EngineConfig = {
  baseTimeframe: "1m",
  primaryTimeframe: "30m",
  timeframes: [
    {
      timeframe: "30m",
      indicators: [
        {
          id: "rsi",
          module: "./contract.ts",
          config: { period: 14, overboughtLevel: 70, oversoldLevel: 30 },
        },
      ],
    },
    {
      timeframe: "1h",
      indicators: [
        {
          id: "rsi",
          module: "./contract.ts",
          config: { period: 14, overboughtLevel: 70, oversoldLevel: 30 },
        },
      ],
    },
  ],
  strategy: {
    id: "rsi-long-only",
    oversoldLevel: 30,
    overboughtLevel: 70,
  },
  execution: {
    maxWorkers: 2,
    initialCapital: 10_000,
    commissionRate: 0.001,
    slippageRate: 0.0005,
    positionSizeFraction: 1,
    stopLossFraction: 0.01,
  },
};

function assertFiniteInRange(
  name: string,
  value: number,
  minimum: number,
  maximum: number,
  includeMinimum = true,
  includeMaximum = true,
): void {
  if (
    !Number.isFinite(value) ||
    (includeMinimum ? value < minimum : value <= minimum) ||
    (includeMaximum ? value > maximum : value >= maximum)
  ) {
    const lower = includeMinimum ? `at least ${minimum}` : `greater than ${minimum}`;
    const upper = includeMaximum ? `at most ${maximum}` : `less than ${maximum}`;
    throw new RangeError(`${name} must be ${lower} and ${upper}`);
  }
}

export function validateEngineConfig(config: EngineConfig): EngineConfig {
  if (config.baseTimeframe !== "1m") {
    throw new RangeError('baseTimeframe must be "1m"');
  }
  if (!Array.isArray(config.timeframes) || config.timeframes.length === 0) {
    throw new RangeError("at least one indicator timeframe must be configured");
  }
  if (!Number.isInteger(config.execution.maxWorkers) || config.execution.maxWorkers < 1) {
    throw new RangeError("execution.maxWorkers must be a positive integer");
  }
  assertFiniteInRange(
    "execution.initialCapital",
    config.execution.initialCapital,
    0,
    Number.MAX_VALUE,
    false,
  );
  assertFiniteInRange("execution.commissionRate", config.execution.commissionRate, 0, 1);
  assertFiniteInRange("execution.slippageRate", config.execution.slippageRate, 0, 1, true, false);
  assertFiniteInRange(
    "execution.positionSizeFraction",
    config.execution.positionSizeFraction,
    0,
    1,
    false,
  );
  assertFiniteInRange("execution.stopLossFraction", config.execution.stopLossFraction, 0, 1, false, false);
  assertFiniteInRange("strategy.oversoldLevel", config.strategy.oversoldLevel, 0, 100);
  assertFiniteInRange("strategy.overboughtLevel", config.strategy.overboughtLevel, 0, 100);
  if (config.strategy.oversoldLevel >= config.strategy.overboughtLevel) {
    throw new RangeError("strategy.oversoldLevel must be below overboughtLevel");
  }
  if (config.strategy.id !== "rsi-long-only") {
    throw new RangeError(`unsupported strategy "${config.strategy.id}"`);
  }

  const seenTimeframes = new Set<string>();
  const seenTaskIds = new Set<string>();
  for (const timeframeConfig of config.timeframes) {
    const timeframe = timeframeConfig.timeframe;
    if (timeframeSeconds(timeframe) <= 60) {
      throw new RangeError(`indicator timeframe "${timeframe}" must be greater than 1m`);
    }
    if (seenTimeframes.has(timeframe)) {
      throw new RangeError(`duplicate configured timeframe "${timeframe}"`);
    }
    seenTimeframes.add(timeframe);
    if (!Array.isArray(timeframeConfig.indicators)) {
      throw new TypeError(`indicators for ${timeframe} must be an array`);
    }
    for (const indicator of timeframeConfig.indicators) {
      if (!indicator.id || !indicator.module) {
        throw new TypeError(`each indicator on ${timeframe} needs an id and module`);
      }
      const taskId = `${timeframe}/${indicator.id}`;
      if (seenTaskIds.has(taskId)) {
        throw new RangeError(`duplicate indicator task "${taskId}"`);
      }
      seenTaskIds.add(taskId);
    }
  }
  if (!seenTimeframes.has(config.primaryTimeframe)) {
    throw new RangeError(
      `primary timeframe "${config.primaryTimeframe}" must be included in timeframes`,
    );
  }
  const primaryConfig = config.timeframes.find(
    ({ timeframe }) => timeframe === config.primaryTimeframe,
  )!;
  if (!primaryConfig.indicators.some(({ id }) => id === "rsi")) {
    throw new RangeError(
      `strategy "${config.strategy.id}" requires an indicator with id "rsi" on ${config.primaryTimeframe}`,
    );
  }
  return config;
}

export function resolveDatasetArgument(argument: string | undefined): string | undefined {
  return argument === undefined ? undefined : resolve(argument);
}

export function asTimeframe(value: string): Timeframe {
  return value as Timeframe;
}
