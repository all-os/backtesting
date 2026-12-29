import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "./canonical.ts";
import { toOhlcvData } from "./dataset.ts";
import { INDICATOR_METADATA } from "./indicator-metadata.ts";
import {
  TIMEFRAMES,
  type BacktestConfig,
  type IndicatorMetadata,
  type IndicatorModule,
  type IndicatorOutput,
  type Timeframe,
} from "./types.ts";

const INDICATOR_ROOT = new URL("../Timeframes/", import.meta.url);

interface LoadedIndicator {
  timeframe: Timeframe;
  metadata: IndicatorMetadata;
  run: IndicatorModule["run"];
}

async function loadDefinition(
  timeframe: Timeframe,
  path: string,
): Promise<LoadedIndicator> {
  const module = (await import(path)) as IndicatorModule;
  if (typeof module.run !== "function") {
    throw new TypeError(`Indicator ${path} must export run().`);
  }
  const fallbackId = basename(path).replace(/\.(ts|js)$/, "");
  const declaredMetadata = module.definition;
  const fallbackMetadata = INDICATOR_METADATA[timeframe]?.[fallbackId];
  const metadata: IndicatorMetadata = {
    id: declaredMetadata?.id ?? fallbackMetadata?.id ?? fallbackId,
    version: declaredMetadata?.version ?? fallbackMetadata?.version ?? "0.0.0",
    parameters: declaredMetadata?.parameters ?? fallbackMetadata?.parameters ?? {},
    outputNullability: declaredMetadata?.outputNullability ?? fallbackMetadata?.outputNullability ?? {},
    visualAllowsNull: declaredMetadata?.visualAllowsNull ?? fallbackMetadata?.visualAllowsNull ?? false,
  };
  if (
    typeof metadata.id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(metadata.id) ||
    typeof metadata.version !== "string" ||
    metadata.version.length === 0
  ) {
    throw new TypeError(`Indicator ${path} has invalid stable metadata.`);
  }
  return { timeframe, metadata, run: module.run };
}

export async function discoverIndicators(): Promise<LoadedIndicator[]> {
  const loaded: LoadedIndicator[] = [];
  for (const timeframe of TIMEFRAMES) {
    const directory = new URL(`${timeframe}/Indicators/`, INDICATOR_ROOT);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const files = entries
      .filter((entry) => entry.isFile() && /\.(ts|js)$/.test(entry.name) && !entry.name.endsWith(".test.ts"))
      .map((entry) => fileURLToPath(new URL(`${timeframe}/Indicators/${entry.name}`, INDICATOR_ROOT)))
      .sort();
    for (const file of files) {
      loaded.push(await loadDefinition(timeframe, file));
    }
    const ids = loaded.filter((item) => item.timeframe === timeframe)
      .map((item) => item.metadata.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error(`Duplicate indicator ids are not allowed in ${timeframe}.`);
    }
  }
  return loaded;
}

function requestedIndicators(
  config: BacktestConfig,
  discovered: readonly LoadedIndicator[],
): Array<{ indicator: LoadedIndicator; parameters: unknown }> {
  const requested = config.indicators;
  const selected: Array<{ indicator: LoadedIndicator; parameters: unknown }> = [];
  for (const timeframe of TIMEFRAMES) {
    const available = discovered.filter((item) => item.timeframe === timeframe);
    const entries = requested?.[timeframe];
    if (entries === undefined) {
      selected.push(...available.map((indicator) => ({
        indicator,
        parameters: indicator.metadata.parameters ?? {},
      })));
      continue;
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.id)) throw new Error(`Duplicate indicator id '${entry.id}' for ${timeframe}.`);
      seen.add(entry.id);
      const indicator = available.find((item) => item.metadata.id === entry.id);
      if (!indicator) throw new Error(`Unknown indicator '${entry.id}' for ${timeframe}.`);
      const parameters = entry.parameters === undefined
        ? indicator.metadata.parameters ?? {}
        : entry.parameters;
      if (canonicalJson(parameters) !== canonicalJson(indicator.metadata.parameters ?? {})) {
        throw new Error(
          `Indicator '${entry.id}' does not accept runtime parameter overrides; parameters must match its metadata.`,
        );
      }
      selected.push({
        indicator,
        parameters,
      });
    }
  }
  for (const timeframe of TIMEFRAMES) {
    const ids = selected.filter((item) => item.indicator.timeframe === timeframe)
      .map((item) => item.indicator.metadata.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error(`Duplicate indicator ids are not allowed in ${timeframe}.`);
    }
  }
  return selected.sort((left, right) => {
    const timeframeDifference =
      TIMEFRAMES.indexOf(left.indicator.timeframe) - TIMEFRAMES.indexOf(right.indicator.timeframe);
    if (timeframeDifference !== 0) return timeframeDifference;
    const leftId = left.indicator.metadata.id;
    const rightId = right.indicator.metadata.id;
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

function validateJson(
  value: unknown,
  path: string,
  allowNull: boolean,
  seen = new Set<object>(),
): void {
  if (value === null) {
    if (!allowNull) throw new TypeError(`${path} contains null without a nullable schema.`);
    return;
  }
  if (typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains NaN or infinity.`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`${path} is not JSON serializable.`);
  if (seen.has(value)) throw new TypeError(`${path} contains a circular reference.`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      validateJson(value[index], `${path}[${index}]`, allowNull, seen);
    }
  } else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError(`${path} must contain plain JSON objects.`);
    }
    for (const [key, item] of Object.entries(value)) {
      validateJson(item, `${path}.${key}`, allowNull, seen);
    }
  }
  seen.delete(value);
}

function validateAlignedSeries(
  value: unknown,
  length: number,
  path: string,
): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (value.length !== length) {
      throw new RangeError(`${path} must align with all ${length} candles.`);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "series" && Array.isArray(record.values)) {
    if (record.values.length !== length) {
      throw new RangeError(`${path} must align with all ${length} candles.`);
    }
    return;
  }
  for (const [key, item] of Object.entries(record)) {
    validateAlignedSeries(item, length, `${path}.${key}`);
  }
}

function canonicalizeOutput(result: unknown, indicator: LoadedIndicator, length: number): IndicatorOutput {
  if (!result || typeof result !== "object") throw new TypeError(`Indicator ${indicator.metadata.id} returned no result.`);
  const output = result as Record<string, unknown>;
  if (output.schemaVersion !== 1 || !output.outputs || typeof output.outputs !== "object" || Array.isArray(output.outputs)) {
    throw new TypeError(`Indicator ${indicator.metadata.id} returned an invalid result schema.`);
  }
  const outputs = output.outputs as Record<string, unknown>;
  if (Object.getPrototypeOf(outputs) !== Object.prototype && Object.getPrototypeOf(outputs) !== null) {
    throw new TypeError(`Indicator ${indicator.metadata.id} outputs must be a plain JSON object.`);
  }
  for (const [name, value] of Object.entries(outputs)) {
    const nullable = indicator.metadata.outputNullability?.[name] === true;
    validateJson(value, `outputs.${name}`, nullable);
    validateAlignedSeries(value, length, `outputs.${name}`);
  }
  validateJson(output.visual, "visual", indicator.metadata.visualAllowsNull === true);
  // A JSON roundtrip ensures that what is persisted is exactly the validated value.
  const serialized = JSON.stringify(output.visual);
  if (serialized === undefined) throw new TypeError(`Indicator ${indicator.metadata.id} visual is not JSON serializable.`);
  return {
    id: indicator.metadata.id,
    version: indicator.metadata.version,
    timeframe: indicator.timeframe,
    parameters: {},
    schemaVersion: 1,
    outputs: JSON.parse(JSON.stringify(outputs)) as Record<string, unknown>,
    visual: JSON.parse(serialized) as unknown,
  };
}

export function valueAtIndex(value: unknown, index: number, length: number): unknown {
  if (Array.isArray(value)) {
    if (value.length === length) return value[index];
    return value.map((item) => valueAtIndex(item, index, length));
  }
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (record.kind === "series" && Array.isArray(record.values)) return record.values[index];
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, valueAtIndex(item, index, length)]),
  );
}

export async function runIndicators(
  candles: Record<Timeframe, import("./types.ts").Candle[]>,
  config: BacktestConfig,
): Promise<IndicatorOutput[]> {
  const selected = requestedIndicators(config, await discoverIndicators());
  // Keep the chart library as a runtime dependency here so engine typechecking
  // does not pull the library's separate source tree into this package.
  const chartModulePath = new URL("../../open-charts/src/generator/index.ts", import.meta.url).href;
  const { ChartGenerator } = await import(chartModulePath) as { ChartGenerator: unknown };
  const results: IndicatorOutput[] = [];
  for (const { indicator, parameters } of selected) {
    const timeframeCandles = candles[indicator.timeframe];
    const raw = await indicator.run({
      ChartGenerator,
      ohlcvData: toOhlcvData(timeframeCandles),
    });
    const canonical = canonicalizeOutput(raw, indicator, timeframeCandles.length);
    canonical.parameters = JSON.parse(canonicalJson(parameters)) as unknown;
    results.push(canonical);
  }
  return results;
}

export function indicatorIdentity(indicators: readonly IndicatorOutput[]): unknown {
  return indicators.map(({ id, version, timeframe, parameters, schemaVersion, outputs }) => ({
    id,
    version,
    timeframe,
    parameters,
    schemaVersion,
    outputKeys: Object.keys(outputs).sort(),
  }));
}

export function assertSerializableConfig(config: BacktestConfig): void {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("Backtest configuration must be a JSON object.");
  }
  const configRecord = config as Record<string, unknown>;
  for (const key of Object.keys(configRecord)) {
    if (key !== "dataset" && key !== "indicators" && key !== "strategy") {
      throw new TypeError(`Unknown backtest configuration field '${key}'.`);
    }
  }
  if (
    configRecord.dataset !== undefined &&
    (typeof configRecord.dataset !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(configRecord.dataset))
  ) {
    throw new TypeError("config.dataset must be a filename without a path or extension.");
  }
  if (configRecord.indicators !== undefined) {
    const indicators = configRecord.indicators;
    if (!indicators || typeof indicators !== "object" || Array.isArray(indicators)) {
      throw new TypeError("config.indicators must be an object keyed by timeframe.");
    }
    for (const [timeframe, entries] of Object.entries(indicators)) {
      if (!TIMEFRAMES.includes(timeframe as Timeframe)) {
        throw new TypeError(`Unknown indicator timeframe '${timeframe}'.`);
      }
      if (!Array.isArray(entries)) {
        throw new TypeError(`config.indicators.${timeframe} must be an array.`);
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new TypeError(`Indicators configured for ${timeframe} must be objects.`);
        }
        const record = entry as Record<string, unknown>;
        if (typeof record.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(record.id)) {
          throw new TypeError(`Indicators configured for ${timeframe} need a stable id.`);
        }
        if (Object.keys(record).some((key) => key !== "id" && key !== "parameters")) {
          throw new TypeError(`Indicator '${record.id}' has an unknown configuration field.`);
        }
      }
    }
  }
  if (configRecord.strategy !== undefined) {
    const strategy = configRecord.strategy;
    if (!strategy || typeof strategy !== "object" || Array.isArray(strategy)) {
      throw new TypeError("config.strategy must be an object.");
    }
    const strategyRecord = strategy as Record<string, unknown>;
    if (Object.keys(strategyRecord).some((key) => key !== "rules")) {
      throw new TypeError("config.strategy only supports the rules field.");
    }
    if (strategyRecord.rules !== undefined) {
      if (!Array.isArray(strategyRecord.rules)) {
        throw new TypeError("config.strategy.rules must be an array.");
      }
      const ruleIds = new Set<string>();
      for (const rule of strategyRecord.rules) {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
          throw new TypeError("Strategy rules must be objects.");
        }
        const record = rule as Record<string, unknown>;
        if (
          typeof record.id !== "string" ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(record.id) ||
          typeof record.version !== "string" ||
          record.version.length === 0
        ) {
          throw new TypeError("Strategy rules need a stable id and version.");
        }
        if (ruleIds.has(record.id)) throw new Error(`Duplicate strategy rule id '${record.id}'.`);
        ruleIds.add(record.id);
        if (Object.keys(record).some((key) => !["id", "version", "parameters"].includes(key))) {
          throw new TypeError(`Strategy rule '${record.id}' has an unknown configuration field.`);
        }
      }
    }
  }
  canonicalJson(config);
}
