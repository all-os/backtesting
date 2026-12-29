import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  IndicatorResult,
  IndicatorTask,
  IndicatorTaskResult,
  ResampledSeries,
  Timeframe,
} from "./types";
import { runIndicatorTasks } from "./worker-pool";

export function validateIndicatorResult(
  value: unknown,
  expectedLength: number,
): IndicatorResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("indicator result must be an object");
  }
  const result = value as Record<string, unknown>;
  if (result.schemaVersion !== 1) {
    throw new RangeError("indicator result schemaVersion must be 1");
  }
  if (
    result.outputs === null ||
    typeof result.outputs !== "object" ||
    Array.isArray(result.outputs)
  ) {
    throw new TypeError("indicator result outputs must be a map");
  }

  const outputs: IndicatorResult["outputs"] = {};
  for (const [name, rawOutput] of Object.entries(result.outputs)) {
    if (!name || rawOutput === null || typeof rawOutput !== "object") {
      throw new TypeError("indicator output must be a named object");
    }
    const output = rawOutput as Record<string, unknown>;
    if (output.kind !== "series") {
      throw new TypeError(`indicator output "${name}" must have kind "series"`);
    }
    if (!Array.isArray(output.values) || output.values.length !== expectedLength) {
      throw new RangeError(
        `indicator output "${name}" must contain ${expectedLength} values`,
      );
    }
    const values: Array<number | null> = output.values.map((entry, index) => {
      if (entry === null) return null;
      if (typeof entry !== "number" || !Number.isFinite(entry)) {
        throw new TypeError(
          `indicator output "${name}" value ${index} must be finite or null`,
        );
      }
      return entry;
    });
    outputs[name] = { kind: "series", values };
  }

  return {
    schemaVersion: 1,
    outputs,
    ...(Object.hasOwn(result, "visual") ? { visual: result.visual } : {}),
  };
}

export function indicatorTaskId(timeframe: string, indicatorId: string): string {
  return `${timeframe}/${indicatorId}`;
}

export function createIndicatorTasks(
  seriesByTimeframe: ReadonlyMap<Timeframe, ResampledSeries>,
  configs: readonly { timeframe: Timeframe; indicators: readonly {
    id: string;
    module: string;
    config?: unknown;
  }[] }[],
): IndicatorTask[] {
  const tasks: IndicatorTask[] = [];
  for (const timeframeConfig of configs) {
    const series = seriesByTimeframe.get(timeframeConfig.timeframe);
    if (!series) {
      throw new Error(`missing resampled series for ${timeframeConfig.timeframe}`);
    }
    for (const indicator of timeframeConfig.indicators) {
      tasks.push({
        id: indicatorTaskId(timeframeConfig.timeframe, indicator.id),
        timeframe: timeframeConfig.timeframe,
        indicator,
        bars: series.bars,
      });
    }
  }
  return tasks;
}

export async function executeIndicators(
  tasks: readonly IndicatorTask[],
  maxWorkers: number,
): Promise<IndicatorTaskResult[]> {
  if (tasks.length === 0) return [];
  const workerTasks = tasks.map((task) => ({
    id: task.id,
    timeframe: task.timeframe,
    indicatorId: task.indicator.id,
    moduleSpecifier: resolveIndicatorModule(task.indicator.module),
    config: task.indicator.config,
    bars: task.bars,
  }));
  const rawResults = await runIndicatorTasks(workerTasks, maxWorkers);
  const resultById = new Map(rawResults.map((item) => [item.id, item.result]));

  // Validate and assemble in configuration order, never worker completion order.
  return tasks.map((task) => {
    const raw = resultById.get(task.id);
    if (raw === undefined) throw new Error(`worker returned no result for ${task.id}`);
    let result: IndicatorResult;
    try {
      result = validateIndicatorResult(raw, task.bars.length);
    } catch (error) {
      throw new Error(
        `indicator task ${task.id} failed (${task.timeframe} / ${task.indicator.id}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return {
      id: task.id,
      timeframe: task.timeframe,
      indicatorId: task.indicator.id,
      result,
    };
  });
}

function resolveIndicatorModule(module: string): string {
  if (/^(file|https?):/.test(module)) return module;
  const absolutePath = resolve(import.meta.dir, module);
  return pathToFileURL(absolutePath).href;
}
