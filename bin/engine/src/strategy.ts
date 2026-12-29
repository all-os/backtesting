import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type Candle,
  type IndicatorSnapshot,
  type IndicatorOutput,
  type StrategyRuleDefinition,
  type Timeframe,
  type TimeframeSnapshot,
} from "./types.ts";
import { valueAtIndex } from "./indicators.ts";
import { canonicalJson } from "./canonical.ts";

const STRATEGY_ROOT = new URL("../Strategy/", import.meta.url);

interface LoadedRule {
  definition: StrategyRuleDefinition;
  evaluateOn: readonly Timeframe[];
}

export interface PreparedStrategyRule {
  definition: StrategyRuleDefinition;
  evaluateOn: readonly Timeframe[];
  parameters: unknown;
}

export interface StrategyIdentityEntry {
  id: string;
  version: string;
  parameters: unknown;
  evaluateOn: readonly Timeframe[];
}

export interface PreparedStrategy {
  rules: readonly PreparedStrategyRule[];
  identity: readonly StrategyIdentityEntry[];
}

async function loadConfiguredRule(id: string): Promise<LoadedRule> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error(`Unknown strategy rule '${id}'.`);
  }
  for (const extension of [".ts", ".js"]) {
    const file = fileURLToPath(new URL(`${id}${extension}`, STRATEGY_ROOT));
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    const module = await import(file) as { definition?: StrategyRuleDefinition };
    const definition = module.definition;
    if (
      !definition ||
      typeof definition.run !== "function" ||
      typeof definition.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(definition.id) ||
      typeof definition.version !== "string" ||
      definition.version.length === 0
    ) {
      throw new TypeError(`Strategy rule ${file} has invalid stable metadata.`);
    }
    if (definition.id !== id) {
      throw new Error(`Configured strategy rule '${id}' does not match module id '${definition.id}'.`);
    }

    const requestedSchedule: unknown = definition.evaluateOn;
    const evaluateOn = requestedSchedule === undefined ? ["1m"] : requestedSchedule;
    if (
      !Array.isArray(evaluateOn) ||
      evaluateOn.length === 0 ||
      evaluateOn.some((timeframe) => !TIMEFRAMES.includes(timeframe as Timeframe)) ||
      new Set(evaluateOn).size !== evaluateOn.length
    ) {
      throw new TypeError(
        `Strategy rule ${file} must declare a non-empty evaluateOn list of unique supported timeframes.`,
      );
    }
    return { definition, evaluateOn: [...evaluateOn] as Timeframe[] };
  }
  throw new Error(`Unknown strategy rule '${id}'.`);
}

async function selectedRules(config: BacktestConfig): Promise<PreparedStrategyRule[]> {
  const requested = config.strategy?.rules;
  if (requested === undefined) return [];
  const seen = new Set<string>();
  const selected: PreparedStrategyRule[] = [];
  for (const item of requested) {
    if (seen.has(item.id)) throw new Error(`Duplicate strategy rule id '${item.id}'.`);
    seen.add(item.id);
    const rule = await loadConfiguredRule(item.id);
    if (item.version !== rule.definition.version) {
      throw new Error(`Strategy rule '${item.id}' version mismatch.`);
    }
    selected.push({
      definition: rule.definition,
      evaluateOn: rule.evaluateOn,
      parameters: item.parameters === undefined ? {} : item.parameters,
    });
  }
  return selected;
}

export async function prepareStrategy(config: BacktestConfig): Promise<PreparedStrategy> {
  const rules = await selectedRules(config);
  const identity = rules.map(({ definition, evaluateOn, parameters }) => ({
    id: definition.id,
    version: definition.version,
    parameters,
    evaluateOn,
  }));
  return { rules, identity };
}

export function strategyIdentity(strategy: PreparedStrategy): unknown {
  return strategy.identity;
}

function indicatorSnapshotsAtIndex(
  indicators: readonly IndicatorOutput[],
  candles: readonly Candle[],
  timeframe: Timeframe,
  latestIndex: number,
): ReadonlyMap<string, IndicatorSnapshot> {
  const result = new Map<string, IndicatorSnapshot>();
  const previousIndex = latestIndex - 1;
  for (const indicator of indicators) {
    if (indicator.timeframe !== timeframe) continue;
    const current = latestIndex < 0
      ? null
      : valueAtIndex(indicator.outputs, latestIndex, candles.length) as Record<string, unknown>;
    const previous = previousIndex < 0
      ? null
      : valueAtIndex(indicator.outputs, previousIndex, candles.length) as Record<string, unknown>;
    result.set(indicator.id, { current, previous });
  }
  return result;
}

export function outputSnapshot(
  indicators: readonly IndicatorOutput[],
  candles: Record<Timeframe, Candle[]>,
  decisionTime: number,
  previousIndices: Map<Timeframe, number>,
): ReadonlyMap<Timeframe, TimeframeSnapshot> {
  const result = new Map<Timeframe, TimeframeSnapshot>();

  for (const timeframe of TIMEFRAMES) {
    const available = candles[timeframe];
    // Upper-bound search keeps decisions O(log n) on long minute histories.
    // Close is inclusive: an output is visible at exactly its candle close.
    let low = 0;
    let high = available.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (available[middle]!.time + TIMEFRAME_MS[timeframe] <= decisionTime) low = middle + 1;
      else high = middle;
    }
    const latestIndex = low - 1;

    result.set(timeframe, {
      candle: latestIndex < 0 ? null : available[latestIndex]!,
      isNewCandle: latestIndex >= 0 && previousIndices.get(timeframe) !== latestIndex,
      indicators: indicatorSnapshotsAtIndex(indicators, available, timeframe, latestIndex),
    });
    previousIndices.set(timeframe, latestIndex);
  }

  return result;
}

interface SnapshotCursorState {
  nextIndex: number;
  latestIndex: number;
  observedIndex: number;
  candle: Candle | null;
  indicators: ReadonlyMap<string, IndicatorSnapshot>;
}

function createSnapshotCursor(
  candles: Record<Timeframe, Candle[]>,
  indicators: readonly IndicatorOutput[],
): {
  advance(decisionTime: number): Set<Timeframe>;
  snapshot(newlyClosed: ReadonlySet<Timeframe>): ReadonlyMap<Timeframe, TimeframeSnapshot>;
} {
  const states = new Map<Timeframe, SnapshotCursorState>();
  for (const timeframe of TIMEFRAMES) {
    states.set(timeframe, {
      nextIndex: 0,
      latestIndex: -1,
      observedIndex: -1,
      candle: null,
      indicators: indicatorSnapshotsAtIndex(indicators, candles[timeframe], timeframe, -1),
    });
  }

  return {
    advance(decisionTime) {
      const newlyClosed = new Set<Timeframe>();
      for (const timeframe of TIMEFRAMES) {
        const available = candles[timeframe];
        const state = states.get(timeframe)!;
        // Move forward through each timeframe once instead of searching its
        // full candle array for every 1m decision.
        while (
          state.nextIndex < available.length &&
          available[state.nextIndex]!.time + TIMEFRAME_MS[timeframe] <= decisionTime
        ) {
          state.latestIndex = state.nextIndex;
          state.nextIndex += 1;
        }

        if (state.latestIndex === state.observedIndex) continue;
        state.observedIndex = state.latestIndex;
        if (state.latestIndex < 0) continue;

        state.candle = available[state.latestIndex]!;
        state.indicators = indicatorSnapshotsAtIndex(
          indicators,
          available,
          timeframe,
          state.latestIndex,
        );
        newlyClosed.add(timeframe);
      }
      return newlyClosed;
    },
    snapshot(newlyClosed) {
      return new Map(TIMEFRAMES.map((timeframe) => {
        const state = states.get(timeframe)!;
        return [timeframe, {
          candle: state.candle,
          isNewCandle: newlyClosed.has(timeframe),
          indicators: state.indicators,
        }] as const;
      }));
    },
  };
}

function createDispatchSchedule(
  rules: readonly PreparedStrategyRule[],
): ReadonlyMap<number, readonly number[]> {
  const schedule = new Map<number, readonly number[]>();
  // There are only seven non-empty combinations of the three supported
  // timeframe closes, so precompute ordered rule lists for constant-time dispatch.
  const maskLimit = 1 << TIMEFRAMES.length;
  for (let closeMask = 1; closeMask < maskLimit; closeMask += 1) {
    const ruleIndices: number[] = [];
    for (let index = 0; index < rules.length; index += 1) {
      if (rules[index]!.evaluateOn.some((timeframe) => {
        const bit = 1 << TIMEFRAMES.indexOf(timeframe);
        return (closeMask & bit) !== 0;
      })) {
        ruleIndices.push(index);
      }
    }
    schedule.set(closeMask, ruleIndices);
  }
  return schedule;
}

export async function evaluateStrategy(
  candles: Record<Timeframe, Candle[]>,
  indicators: readonly IndicatorOutput[],
  strategy: PreparedStrategy,
): Promise<Array<{ index: number; ruleId: string; value: unknown }>> {
  if (strategy.rules.length === 0) return [];
  const dispatchSchedule = createDispatchSchedule(strategy.rules);
  const snapshotCursor = createSnapshotCursor(candles, indicators);
  const decisions: Array<{ index: number; ruleId: string; value: unknown }> = [];
  for (const candle of candles["1m"]) {
    const decisionTime = candle.time + TIMEFRAME_MS["1m"];
    const newlyClosed = snapshotCursor.advance(decisionTime);
    let closeMask = 0;
    for (const timeframe of newlyClosed) {
      closeMask |= 1 << TIMEFRAMES.indexOf(timeframe);
    }
    const ruleIndices = dispatchSchedule.get(closeMask);
    if (!ruleIndices?.length) continue;

    const timeframes = snapshotCursor.snapshot(newlyClosed);
    for (const ruleIndex of ruleIndices) {
      const { definition, parameters } = strategy.rules[ruleIndex]!;
      const value = await definition.run({ index: candle.index, candle, timeframes, parameters });
      if (value !== undefined && value !== null && value !== false) {
        decisions.push({
          index: candle.index,
          ruleId: definition.id,
          value: JSON.parse(canonicalJson(value)) as unknown,
        });
      }
    }
  }
  return decisions;
}
