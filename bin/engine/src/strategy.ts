import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type Candle,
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
}

async function discoverRules(): Promise<LoadedRule[]> {
  const entries = await readdir(STRATEGY_ROOT, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && /\.(ts|js)$/.test(entry.name) && entry.name !== "index.ts")
    .map((entry) => fileURLToPath(new URL(entry.name, STRATEGY_ROOT)))
    .sort();
  const rules: LoadedRule[] = [];
  for (const file of files) {
    const module = await import(file) as { definition?: StrategyRuleDefinition };
    if (!module.definition) continue;
    if (
      typeof module.definition.run !== "function" ||
      typeof module.definition.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(module.definition.id) ||
      typeof module.definition.version !== "string" ||
      module.definition.version.length === 0
    ) {
      throw new TypeError(`Strategy rule ${file} has invalid stable metadata.`);
    }
    rules.push({ definition: module.definition });
  }
  const ids = rules.map((rule) => rule.definition.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("Duplicate strategy rule ids are not allowed.");
  }
  return rules;
}

function selectedRules(config: BacktestConfig, rules: readonly LoadedRule[]): Array<{
  definition: StrategyRuleDefinition;
  parameters: unknown;
}> {
  const requested = config.strategy?.rules;
  if (requested === undefined) {
    return rules.map(({ definition }) => ({ definition, parameters: {} }));
  }
  const seen = new Set<string>();
  return requested.map((item) => {
    if (seen.has(item.id)) throw new Error(`Duplicate strategy rule id '${item.id}'.`);
    seen.add(item.id);
    const rule = rules.find((candidate) => candidate.definition.id === item.id);
    if (!rule) throw new Error(`Unknown strategy rule '${item.id}'.`);
    if (item.version !== rule.definition.version) {
      throw new Error(`Strategy rule '${item.id}' version mismatch.`);
    }
    return {
      definition: rule.definition,
      parameters: item.parameters === undefined ? {} : item.parameters,
    };
  });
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
    const previousIndex = latestIndex - 1;
    const timeframeIndicators = new Map<string, {
      current: Record<string, unknown> | null;
      previous: Record<string, unknown> | null;
    }>();

    for (const indicator of indicators) {
      if (indicator.timeframe !== timeframe) continue;
      const current = latestIndex < 0
        ? null
        : valueAtIndex(indicator.outputs, latestIndex, available.length) as Record<string, unknown>;
      const previous = previousIndex < 0
        ? null
        : valueAtIndex(indicator.outputs, previousIndex, available.length) as Record<string, unknown>;
      timeframeIndicators.set(indicator.id, { current, previous });
    }

    result.set(timeframe, {
      candle: latestIndex < 0 ? null : available[latestIndex]!,
      isNewCandle: latestIndex >= 0 && previousIndices.get(timeframe) !== latestIndex,
      indicators: timeframeIndicators,
    });
    previousIndices.set(timeframe, latestIndex);
  }

  return result;
}

export async function evaluateStrategy(
  candles: Record<Timeframe, Candle[]>,
  indicators: readonly IndicatorOutput[],
  config: BacktestConfig,
): Promise<Array<{ index: number; ruleId: string; value: unknown }>> {
  if (config.strategy?.rules?.length === 0) return [];
  const rules = selectedRules(config, await discoverRules());
  const decisions: Array<{ index: number; ruleId: string; value: unknown }> = [];
  const previousIndices = new Map<Timeframe, number>();
  for (const candle of candles["1m"]) {
    const timeframes = outputSnapshot(
      indicators,
      candles,
      candle.time + TIMEFRAME_MS["1m"],
      previousIndices,
    );
    for (const { definition, parameters } of rules) {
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

export async function strategyIdentity(config: BacktestConfig): Promise<unknown> {
  const rules = selectedRules(config, await discoverRules());
  return rules.map(({ definition, parameters }) => ({
    id: definition.id,
    version: definition.version,
    parameters,
  }));
}
