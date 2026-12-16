import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Aggregator } from "../../engine/src/aggregator/aggregator.js";
import type { Candle } from "../../engine/src/aggregator/candle-aggregator.js";
import { Executor } from "../../engine/src/executor/executor.js";
import { createIndicatorCalculators } from "../../engine/src/indicators/catalog.js";
import { Indicators } from "../../engine/src/indicators/indicators.js";
import { createOnEventHandler } from "../../engine/src/pipeline/on-event.js";
import type { EngineState } from "../../engine/src/state/engine-state.js";
import type { UserRuntime } from "../../engine/src/workspace/runtime.js";
import { makeAdvanceEvent, nextRunnerBatchSize } from "./runner.js";

test("Runner advance events preserve ordered indexes and active backtest identity", () => {
  const candles = [4, 5].map((index) => ({
    index,
    candle: candle(index),
  }));
  const engineState = {
    schema_version: 1,
    backtest_id: "backtest-1",
    revision_id: "builtin",
    cursor_index: 3,
    dataset_sha256: "dataset-hash",
    config_hash: "config-hash",
    aggregator: {},
    indicator: {},
    executor: {},
  } as EngineState;
  const job = {
    finish_id: "finish-1",
    backtest_id: "backtest-1",
    revision_id: "builtin",
    symbol: "TEST",
    dataset_sha256: "dataset-hash",
    size: 6,
    cursor_index: 3,
    engine_state: engineState,
  };

  const event = makeAdvanceEvent(job, engineState, candles, 5);

  assert.equal(event.operation, "advance");
  assert.equal(event.base_engine_state, engineState);
  assert.deepEqual(
    event.candles.map(({ index }) => index),
    [4, 5],
  );
  assert.equal(event.state.index, 5);
  assert.equal(event.state.size, 6);
  assert.equal(event.state.backtest_id, "backtest-1");
  assert.equal(event.state.dataset_sha256, "dataset-hash");
  assert.equal(event.state.can_next, false);
  assert.deepEqual(event.state.candle, candle(5));
});

test("Runner halves chunks until outputs fit Master limits", () => {
  const outputs = (counts: {
    indicators?: number;
    signals?: number;
    executions?: number;
  }) => ({
    indicatorValues: Array.from(
      { length: counts.indicators ?? 0 },
      () => ({} as never),
    ),
    strategySignals: Array.from(
      { length: counts.signals ?? 0 },
      () => ({} as never),
    ),
    executionIntents: Array.from(
      { length: counts.executions ?? 0 },
      () => ({} as never),
    ),
  });

  assert.equal(nextRunnerBatchSize(5_000, outputs({ signals: 20_001 })), 2_500);
  assert.equal(nextRunnerBatchSize(5_000, outputs({ indicators: 120_001 })), 2_500);
  assert.equal(nextRunnerBatchSize(5_000, outputs({ executions: 25_001 })), 2_500);
  assert.equal(nextRunnerBatchSize(2_500, outputs({ signals: 10_000 })), 2_500);
  assert.throws(
    () => nextRunnerBatchSize(1, outputs({ signals: 20_001 })),
    /single candle exceeds Master Runner output limits/,
  );
});

test("Runner recalculates a selected EMA through the previous cursor", async () => {
  const revisionId = "a".repeat(64);
  const runtime: UserRuntime = {
    revisionId,
    indicatorVisuals: [
      {
        name: "EMA 55",
        timeframe: "1m",
        visual: { kind: "line", color: "#f59e0b", lineWidth: 2 },
      },
    ],
    indicators: [
      {
        name: "EMA 55",
        timeframe: "1m",
        update(bar, previousState) {
          const previous =
            typeof previousState === "number" ? previousState : bar.close;
          const value =
            previousState === null
              ? bar.close
              : (2 / 56) * bar.close + (54 / 56) * previous;
          return { value, state: value };
        },
      },
    ],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => null,
    },
  };
  const aggregator = new Aggregator();
  const aggregatorState = aggregator.getOldState();
  const indicatorState = new Indicators([
    ...createIndicatorCalculators([
      "1m",
      ...aggregatorState.timeframes.map(({ label }) => label),
    ]),
    ...runtime.indicators,
  ]).getOldState();
  const backtestId = "backtest-selected-ema";
  const baseState: EngineState = {
    schema_version: 1,
    backtest_id: backtestId,
    revision_id: revisionId,
    cursor_index: null,
    dataset_sha256: "dataset-hash",
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregatorState.timeframes))
      .update(revisionId)
      .digest("hex"),
    aggregator: aggregatorState,
    indicator: indicatorState,
    executor: new Executor().getOldState(),
    strategy: null,
  };
  const candles = [100, 102, 99].map((close, index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: close,
      high: close + 1,
      low: close - 1,
      close,
      volume: 10,
    },
  }));
  const job = {
    backtest_id: backtestId,
    revision_id: revisionId,
    symbol: "TEST",
    dataset_sha256: "dataset-hash",
    size: candles.length,
  };
  const handler = createOnEventHandler(runtime);
  const result = await handler.processSequentially(
    makeAdvanceEvent(job, baseState, candles, candles.length - 1),
  );

  assert.equal(result.engine_state.cursor_index, 2);
  assert.deepEqual(
    result.indicatorValues.map(({ name, completedAtIndex }) => [
      name,
      completedAtIndex,
    ]),
    [
      ["EMA 55", 0],
      ["EMA 55", 1],
      ["EMA 55", 2],
    ],
  );
  assert.equal(result.indicatorValues[0]?.value, 100);
});

function candle(index: number): Candle {
  return {
    timestamp: index * 60_000,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    volume: 10,
  };
}
