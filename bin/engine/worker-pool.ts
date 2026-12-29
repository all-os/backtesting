import { availableParallelism } from "node:os";
import type { IndicatorResult, OHLCVBar, Timeframe } from "./types";

interface WorkerTask {
  id: string;
  timeframe: Timeframe;
  indicatorId: string;
  moduleSpecifier: string;
  config?: unknown;
  bars: OHLCVBar[];
}

interface WorkerResponse {
  id: string;
  result?: IndicatorResult;
  error?: string;
  stack?: string;
}

interface WorkerState {
  worker: Worker;
  currentIndex: number | null;
}

export async function runIndicatorTasks(
  tasks: readonly WorkerTask[],
  maxWorkers: number,
): Promise<Array<{ id: string; result: IndicatorResult }>> {
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) {
    throw new RangeError("maxWorkers must be a positive integer");
  }
  if (tasks.length === 0) return [];

  const results: Array<{ id: string; result: IndicatorResult } | undefined> =
    new Array(tasks.length);
  const workerCount = Math.min(maxWorkers, tasks.length, availableParallelism());
  const workers: WorkerState[] = [];
  let nextIndex = 0;
  let completed = 0;
  let settled = false;

  return await new Promise((resolve, reject) => {
    const stopWorkers = (): void => {
      for (const state of workers) state.worker.terminate();
    };
    const fail = (index: number, message: string, stack?: string): void => {
      if (settled) return;
      settled = true;
      const task = tasks[index];
      stopWorkers();
      reject(
        new Error(
          `indicator task ${task?.id ?? "unknown"} failed (${task?.timeframe ?? "unknown"} / ${task?.indicatorId ?? "unknown"}): ${message}${stack ? `\n${stack}` : ""}`,
        ),
      );
    };
    const dispatch = (state: WorkerState): void => {
      if (settled) return;
      if (nextIndex >= tasks.length) {
        state.currentIndex = null;
        state.worker.terminate();
        return;
      }
      const index = nextIndex++;
      state.currentIndex = index;
      try {
        state.worker.postMessage(tasks[index]);
      } catch (error) {
        fail(index, error instanceof Error ? error.message : String(error));
      }
    };

    const finishIfDone = (): void => {
      if (completed !== tasks.length || settled) return;
      settled = true;
      stopWorkers();
      resolve(results as Array<{ id: string; result: IndicatorResult }>);
    };

    try {
      for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
        const worker = new Worker(new URL("./worker.ts", import.meta.url), {
          name: `indicator-worker-${workerIndex + 1}`,
          ref: true,
        });
        const state: WorkerState = { worker, currentIndex: null };
        workers.push(state);
        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
          const index = state.currentIndex;
          if (index === null || settled) return;
          const task = tasks[index]!;
          const response = event.data;
          if (response.id !== task.id) {
            fail(index, `worker response ID mismatch (received ${response.id})`);
            return;
          }
          if (response.error !== undefined || response.result === undefined) {
            fail(index, response.error ?? "worker returned an empty result", response.stack);
            return;
          }
          results[index] = { id: task.id, result: response.result };
          state.currentIndex = null;
          completed += 1;
          dispatch(state);
          finishIfDone();
        };
        worker.onerror = (event: ErrorEvent) => {
          if (state.currentIndex === null) return;
          const index = state.currentIndex;
          fail(index, event.message || "worker runtime error");
        };
      }
      for (const state of workers) dispatch(state);
    } catch (error) {
      settled = true;
      stopWorkers();
      reject(error);
    }
  });
}
