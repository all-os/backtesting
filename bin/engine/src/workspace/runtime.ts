import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

import { parseTimeframes } from "../aggregator/candle-aggregator.js";
import {
  createIndicatorCalculators,
  DEFAULT_CHART_TIMEFRAME,
} from "../indicators/catalog.js";
import type {
  BacktestIndicatorVisualEntry,
  OhlcvIndicatorCalculator,
} from "../indicators/series/types.js";
import type { UserStrategy } from "./contracts.js";

export interface UserRuntime {
  revisionId: string;
  indicators: OhlcvIndicatorCalculator[];
  indicatorVisuals: BacktestIndicatorVisualEntry[];
  strategy: UserStrategy;
  aggregatorTimeframes?: number[];
}

export interface LoadUserRuntimeOptions {
  /** Reject reserved names when validating a revision for new activation. */
  rejectBuiltInConflicts?: boolean;
}

const WORKSPACE_DIR =
  process.env.BACKTEST_WORKSPACE_DIR ??
  resolve(fileURLToPath(new URL("../../workspace/", import.meta.url)));

export async function loadUserRuntime(
  revisionId: string,
  options: LoadUserRuntimeOptions = {},
): Promise<UserRuntime | null> {
  return loadUserRuntimeAt(revisionId, WORKSPACE_DIR, options);
}

export async function loadUserRuntimeAt(
  revisionId: string,
  workspaceDirectory: string,
  options: LoadUserRuntimeOptions = {},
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
  if (options.rejectBuiltInConflicts) {
    const builtInNames = new Set(
      createIndicatorCalculators(availableTimeframes, true).map(
        ({ name }) => name,
      ),
    );
    for (const { name } of indicators) {
      if (builtInNames.has(name)) {
        throw new Error(
          `User indicator '${name}' conflicts with a built-in indicator`,
        );
      }
    }
  }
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
    ...(aggregatorTimeframes === undefined ? {} : { aggregatorTimeframes }),
  };
}

export function hashUserSources(
  indicatorsSource: string,
  strategySource: string,
  aggregatorTimeframes: readonly number[] = [5, 15, 60],
): string {
  return createHash("sha256")
    .update("backtest-user-code-v3\0")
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
    validateIndicatorVisual(calculator.visual, calculator.name);
    const key = `${calculator.name}:${timeframe}`;
    if (names.has(key)) {
      throw new Error(
        `Duplicate user indicator '${calculator.name}' for timeframe '${timeframe}'`,
      );
    }
    names.add(key);
  }
}

interface IndicatorCandidate {
  name: string;
  timeframe?: string;
  visual?: OhlcvIndicatorCalculator["visual"];
  update: OhlcvIndicatorCalculator["update"];
}

function validateIndicatorVisual(
  value: unknown,
  indicatorName: string,
): asserts value is OhlcvIndicatorCalculator["visual"] {
  if (value === undefined) return;
  if (!isRecord(value)) {
    throw new Error(`Indicator '${indicatorName}' has an invalid visual config`);
  }

  const allowedKeys = new Set([
    "kind",
    "color",
    "lineWidth",
    "layer",
    "priceTagColor",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `Indicator '${indicatorName}' visual option '${key}' is not supported`,
      );
    }
  }

  if (
    value.kind !== undefined &&
    value.kind !== "line" &&
    value.kind !== "step" &&
    value.kind !== "dots"
  ) {
    throw new Error(
      `Indicator '${indicatorName}' visual kind must be line, step or dots`,
    );
  }

  for (const key of ["color", "priceTagColor"] as const) {
    const color = value[key];
    if (
      color !== undefined &&
      (typeof color !== "string" ||
        color.length > 32 ||
        !/^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{1,24})$/i.test(
          color,
        ))
    ) {
      throw new Error(
        `Indicator '${indicatorName}' visual ${key} must be a CSS color keyword or hex color`,
      );
    }
  }

  if (
    value.lineWidth !== undefined &&
    (typeof value.lineWidth !== "number" ||
      !Number.isFinite(value.lineWidth) ||
      value.lineWidth < 0.5 ||
      value.lineWidth > 8)
  ) {
    throw new Error(
      `Indicator '${indicatorName}' visual lineWidth must be between 0.5 and 8`,
    );
  }

  if (
    value.layer !== undefined &&
    value.layer !== "background" &&
    value.layer !== "foreground"
  ) {
    throw new Error(
      `Indicator '${indicatorName}' visual layer must be background or foreground`,
    );
  }
}

function normalizeIndicators(
  value: IndicatorCandidate[],
  legacyTimeframe: string,
): OhlcvIndicatorCalculator[] {
  return value.map((calculator) => ({
    ...calculator,
    timeframe: calculator.timeframe ?? legacyTimeframe,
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
  const signals = value.update([]);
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
    jsonRoundTrip(result.state, `User indicator '${indicator.name}' state`);
  }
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
