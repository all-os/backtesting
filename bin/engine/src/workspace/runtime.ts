import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

import {
  parseIndicatorVisual,
  type IndicatorVisualEntry,
} from "@open-charts/visual";
import { parseTimeframes } from "../aggregator/candle-aggregator.js";
import {
  normalizeExecutorConfig,
  type NormalizedExecutorConfig,
} from "../executor/executor.js";
import { DEFAULT_CHART_TIMEFRAME } from "../indicators/catalog.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type { UserStrategy } from "./contracts.js";

export interface UserRuntime {
  revisionId: string;
  indicators: OhlcvIndicatorCalculator[];
  indicatorVisuals: IndicatorVisualEntry[];
  strategy: UserStrategy;
  aggregatorTimeframes?: number[];
  executionConfig?: NormalizedExecutorConfig;
}

const WORKSPACE_DIR =
  process.env.BACKTEST_WORKSPACE_DIR ??
  resolve(fileURLToPath(new URL("../../workspace/", import.meta.url)));

export async function loadUserRuntime(
  revisionId: string,
): Promise<UserRuntime | null> {
  return loadUserRuntimeAt(revisionId, WORKSPACE_DIR);
}

export async function loadUserRuntimeAt(
  revisionId: string,
  workspaceDirectory: string,
): Promise<UserRuntime | null> {
  if (revisionId === "builtin") return null;
  if (!/^[a-f0-9]{64}$/.test(revisionId)) {
    throw new Error("Invalid user code revision id");
  }

  const revisionDirectory = resolve(
    workspaceDirectory,
    "revisions",
    revisionId,
  );
  const indicatorsUrl = pathToFileURL(`${revisionDirectory}/indicators.mjs`);
  const strategyUrl = pathToFileURL(`${revisionDirectory}/strategy.mjs`);
  indicatorsUrl.searchParams.set("revision", revisionId);
  strategyUrl.searchParams.set("revision", revisionId);

  const [indicatorsModule, strategyModule] = await Promise.all([
    import(indicatorsUrl.href) as Promise<{
      createIndicators?: () => unknown;
    }>,
    import(strategyUrl.href) as Promise<{
      createStrategy?: () => unknown;
    }>,
  ]);
  if (
    typeof indicatorsModule.createIndicators !== "function" ||
    typeof strategyModule.createStrategy !== "function"
  ) {
    throw new Error("User revision is missing a required factory export");
  }

  const rawIndicators = indicatorsModule.createIndicators();
  const strategy = strategyModule.createStrategy();
  const executionConfig = isRecord(strategy)
    ? normalizeExecutorConfig(strategy.execution)
    : normalizeExecutorConfig();
  const aggregatorTimeframes = await readAggregatorTimeframes(revisionDirectory);
  const defaultAggregatorTimeframes =
    aggregatorTimeframes ??
    (process.env.AGGREGATOR_TIMEFRAMES === undefined
      ? [5, 15, 60]
      : parseTimeframes(process.env.AGGREGATOR_TIMEFRAMES).map(
          (duration) => duration / 60_000,
        ));
  const availableTimeframes = [
    DEFAULT_CHART_TIMEFRAME,
    ...defaultAggregatorTimeframes.map(formatTimeframe),
  ];
  const legacyTimeframe =
    defaultAggregatorTimeframes.length > 0
      ? formatTimeframe(defaultAggregatorTimeframes[0]!)
      : DEFAULT_CHART_TIMEFRAME;
  validateIndicators(rawIndicators, availableTimeframes, legacyTimeframe);
  const indicators = normalizeIndicators(rawIndicators, legacyTimeframe);
  if (indicators.length > 24) {
    throw new Error("A revision may define at most 24 custom indicators");
  }
  smokeTestIndicators(indicators);
  validateStrategy(strategy);

  return {
    revisionId,
    indicators,
    indicatorVisuals: indicators.flatMap(({ name, timeframe, visual }) =>
      visual === undefined ? [] : [{ name, timeframe, visual }],
    ),
    strategy: strategy as UserStrategy,
    executionConfig,
    ...(aggregatorTimeframes === undefined ? {} : { aggregatorTimeframes }),
  };
}

export function hashUserSources(
  indicatorsSource: string,
  strategySource: string,
  aggregatorTimeframes: readonly number[] = [5, 15, 60],
): string {
  return createHash("sha256")
    .update("backtest-user-code-v4\0")
    .update(indicatorsSource)
    .update("\0")
    .update(strategySource)
    .update("\0")
    .update(JSON.stringify(normalizeAggregatorTimeframes(aggregatorTimeframes)))
    .digest("hex");
}

export function normalizeAggregatorTimeframes(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Aggregator must include at least one timeframe");
  }
  const minutes = value.map((timeframe) => {
    if (!Number.isSafeInteger(timeframe) || timeframe <= 1) {
      throw new Error("Aggregator timeframes must be whole minutes greater than 1");
    }
    return timeframe as number;
  });
  const durations = parseTimeframes(
    minutes.map((timeframe) => String(timeframe * 60_000)).join(","),
  );
  return durations.map((duration) => duration / 60_000);
}

async function readAggregatorTimeframes(
  revisionDirectory: string,
): Promise<number[] | undefined> {
  try {
    const raw = await readFile(`${revisionDirectory}/aggregator.json`, "utf8");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !Array.isArray(value.timeframes)) {
      throw new Error("User revision has an invalid aggregator configuration");
    }
    return normalizeAggregatorTimeframes(value.timeframes);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function validateIndicators(
  value: unknown,
  availableTimeframes: readonly string[],
  legacyTimeframe: string,
): asserts value is IndicatorCandidate[] {
  if (!Array.isArray(value)) {
    throw new Error("createIndicators() must return an array");
  }
  const names = new Set<string>();
  for (const [index, calculator] of value.entries()) {
    if (
      !isRecord(calculator) ||
      typeof calculator.name !== "string" ||
      !calculator.name.trim() ||
      typeof calculator.update !== "function" ||
      (calculator.timeframe !== undefined &&
        typeof calculator.timeframe !== "string")
    ) {
      throw new Error(`Indicator ${index + 1} has an invalid calculator shape`);
    }
    const timeframe =
      typeof calculator.timeframe === "string"
        ? calculator.timeframe
        : legacyTimeframe;
    if (!availableTimeframes.includes(timeframe)) {
      throw new Error(
        `Indicator '${calculator.name}' uses unconfigured timeframe '${timeframe}'`,
      );
    }
    if (calculator.visual !== undefined) {
      try {
        parseIndicatorVisual(calculator.visual);
      } catch (error) {
        throw new Error(
          `Indicator '${calculator.name}': ${
            error instanceof Error ? error.message : "invalid visual config"
          }`,
        );
      }
    }
    const key = `${calculator.name}:${timeframe}`;
    if (names.has(key)) {
      throw new Error(
        `Duplicate user indicator '${calculator.name}' for timeframe '${timeframe}'`,
      );
    }
    names.add(key);
  }

  for (const calculator of value) {
    const fillBetween = calculator.visual?.fillBetween;
    if (fillBetween === undefined) continue;
    if (fillBetween === calculator.name) {
      throw new Error(
        `Indicator '${calculator.name}' cannot fill an area against itself`,
      );
    }
    const timeframe = calculator.timeframe ?? legacyTimeframe;
    const reference = value.find(
      (candidate) =>
        candidate.name === fillBetween &&
        (candidate.timeframe ?? legacyTimeframe) === timeframe,
    );
    if (reference === undefined) {
      throw new Error(
        `Indicator '${calculator.name}' fills against unknown indicator '${fillBetween}' for timeframe '${timeframe}'`,
      );
    }
    if (
      (reference.visual?.paneId ?? "price") !==
      (calculator.visual?.paneId ?? "price")
    ) {
      throw new Error(
        `Indicator '${calculator.name}' and fill reference '${fillBetween}' must use the same pane`,
      );
    }
  }
}

interface IndicatorCandidate {
  name: string;
  timeframe?: string;
  visual?: OhlcvIndicatorCalculator["visual"];
  update: OhlcvIndicatorCalculator["update"];
}

function normalizeIndicators(
  value: IndicatorCandidate[],
  legacyTimeframe: string,
): OhlcvIndicatorCalculator[] {
  return value.map((calculator) => ({
    ...calculator,
    timeframe: calculator.timeframe ?? legacyTimeframe,
    ...(calculator.visual === undefined
      ? {}
      : { visual: parseIndicatorVisual(calculator.visual) }),
  }));
}

function validateStrategy(value: unknown): asserts value is UserStrategy {
  if (
    !isRecord(value) ||
    typeof value.update !== "function" ||
    typeof value.applyOldState !== "function" ||
    typeof value.getOldState !== "function"
  ) {
    throw new Error(
      "createStrategy() must return update, applyOldState and getOldState",
    );
  }
  value.applyOldState(null);
  const signals = value.update([], {
    index: 0,
    symbol: "TEST",
    candle: {
      time: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    portfolio: {
      initialCash: 10_000,
      cash: 10_000,
      availableCash: 10_000,
      reservedCollateral: 0,
      equity: 10_000,
      realizedPnl: 0,
      unrealizedPnl: 0,
      grossExposure: 0,
      netExposure: 0,
      closedTrades: 0,
      long: {
        quantity: 0,
        averageEntryPrice: null,
        lotCount: 0,
        notional: 0,
        unrealizedPnl: 0,
        stopLossPrices: [],
      },
      short: {
        quantity: 0,
        averageEntryPrice: null,
        lotCount: 0,
        notional: 0,
        unrealizedPnl: 0,
        stopLossPrices: [],
      },
    },
    fills: [],
  });
  if (!Array.isArray(signals)) {
    throw new Error("User strategy update() must return an array");
  }
  jsonRoundTrip(value.getOldState(), "User strategy state");
}

function smokeTestIndicators(
  indicators: readonly OhlcvIndicatorCalculator[],
): void {
  const sampleBar = {
    time: 0,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 1,
  };
  for (const indicator of indicators) {
    const result = indicator.update(sampleBar, null);
    if (
      !isRecord(result) ||
      (result.value !== null &&
        (typeof result.value !== "number" || !Number.isFinite(result.value)))
    ) {
      throw new Error(
        `User indicator '${indicator.name}' returned an invalid value`,
      );
    }
    if (
      result.markers !== undefined &&
      (!Array.isArray(result.markers) ||
        result.markers.length > 16 ||
        result.markers.some((marker) => !isValidIndicatorMarker(marker)))
    ) {
      throw new Error(
        `User indicator '${indicator.name}' returned invalid markers`,
      );
    }
    jsonRoundTrip(result.state, `User indicator '${indicator.name}' state`);
  }
}

function isValidIndicatorMarker(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const validPosition =
    value.position === "aboveBar" ||
    value.position === "belowBar" ||
    value.position === "atPrice";
  const validShape =
    value.shape === "arrowUp" ||
    value.shape === "arrowDown" ||
    value.shape === "circle" ||
    value.shape === "diamond";
  const validVariant =
    value.variant === undefined ||
    value.variant === "filled" ||
    value.variant === "outline";
  const validPrice =
    value.price === undefined ||
    (typeof value.price === "number" && Number.isFinite(value.price));
  const validOffset =
    value.offset === undefined ||
    (typeof value.offset === "number" &&
      Number.isFinite(value.offset) &&
      Math.abs(value.offset) <= 1_000);
  return (
    validPosition &&
    validShape &&
    typeof value.color === "string" &&
    value.color.trim().length > 0 &&
    value.color.length <= 128 &&
    (value.label === undefined ||
      (typeof value.label === "string" && value.label.length <= 128)) &&
    validVariant &&
    validPrice &&
    validOffset &&
    (value.position !== "atPrice" ||
      (typeof value.price === "number" && Number.isFinite(value.price)))
  );
}

function jsonRoundTrip(value: unknown, label: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`${label} must be JSON serializable`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
