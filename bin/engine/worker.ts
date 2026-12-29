import type { IndicatorResult, OHLCVBar } from "./types";

type ChartGeneratorConstructor = new (...args: never[]) => unknown;

interface WorkerTaskMessage {
  id: string;
  moduleSpecifier: string;
  config?: unknown;
  bars: OHLCVBar[];
}

interface WorkerSuccess {
  id: string;
  result: IndicatorResult;
}

interface WorkerFailure {
  id: string;
  error: string;
  stack?: string;
}

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerTaskMessage>) => void) | null;
  postMessage(message: WorkerSuccess | WorkerFailure): void;
};

async function loadChartGenerator(): Promise<ChartGeneratorConstructor> {
  const packageEntry = "open-charts/generator";
  const sourceEntry = "../open-charts/src/generator/index.ts";
  const builtEntry = new URL("../open-charts/dist/generator/index.js", import.meta.url);
  const loaded = await (await Bun.file(builtEntry).exists()
    ? import(packageEntry)
    : import(sourceEntry));
  if (typeof loaded.ChartGenerator !== "function") {
    throw new TypeError("open-charts/generator does not export ChartGenerator");
  }
  return loaded.ChartGenerator as ChartGeneratorConstructor;
}

const ChartGenerator = await loadChartGenerator();

workerScope.onmessage = async (event: MessageEvent<WorkerTaskMessage>) => {
  const task = event.data;
  try {
    const loaded = (await import(task.moduleSpecifier)) as {
      run?: (input: {
        ChartGenerator: ChartGeneratorConstructor;
        ohlcvData: OHLCVBar[];
        config?: unknown;
      }) => IndicatorResult | Promise<IndicatorResult>;
    };
    if (typeof loaded.run !== "function") {
      throw new TypeError(`indicator module "${task.moduleSpecifier}" must export run()`);
    }
    const result = await loaded.run({
      ChartGenerator,
      ohlcvData: task.bars,
      config: task.config,
    });
    workerScope.postMessage({ id: task.id, result } satisfies WorkerSuccess);
  } catch (error) {
    workerScope.postMessage({
      id: task.id,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    } satisfies WorkerFailure);
  }
};
