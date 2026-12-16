import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Aggregator } from "../aggregator/aggregator.js";
import type { CompletedBar } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "../executor/executor.js";
import { Indicators, type IndicatorUpdater } from "../indicators/indicators.js";
import { createEmaCalculator, EmaSeries } from "../indicators/series/emaSeries.js";
import type { OhlcvBar } from "../indicators/series/types.js";
import { parseEngineState, type EngineState } from "../state/engine-state.js";
import type { UserRuntime } from "../workspace/runtime.js";
import { createOnEventHandler } from "./on-event.js";

const backtestId = "backtest-1";
const datasetHash = "dataset-hash";

function initialState(revisionId = "builtin"): EngineState {
  const aggregator = new Aggregator().getOldState();
  return {
    schema_version: 1,
    backtest_id: backtestId,
    revision_id: revisionId,
    cursor_index: null,
    dataset_sha256: datasetHash,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(revisionId === "builtin" ? "" : revisionId)
      .digest("hex"),
    aggregator,
    indicator: new Indicators().getOldState(),
    executor: new Executor().getOldState(),
    strategy: null,
  };
}

function nextEvent(base: EngineState = initialState()): CursorEvent {
  const candle = {
    timestamp: 0,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 10,
  };
  return {
    schema_version: 3,
    event_id: "event-1",
    op_seq: 1,
    event_type: "cursor.changed",
    operation: "advance",
    base_engine_state: base,
    candles: [{ index: 0, candle }],
    state: {
      status: "ready",
      backtest_id: backtestId,
      revision_id: base.revision_id ?? "builtin",
      symbol: "TEST",
      dataset_sha256: datasetHash,
      index: 0,
      size: 1,
      can_prev: false,
      can_next: false,
      candle,
    },
  };
}

test("preserves reusable processor instances and produces a recoverable engine_state", async () => {
  const handler = createOnEventHandler();
  const first = await handler(nextEvent());

  assert.equal(first.engine_state.cursor_index, 0);
  assert.equal(first.engine_state.backtest_id, backtestId);
  assert.equal(first.engine_state.aggregator.lastIndex, 0);
  assert.deepEqual(first.indicatorValues, []);
  assert.deepEqual(
    first.engine_state.indicator.latestByIndicatorAndTimeframe,
    {},
  );
  assert.equal(first.completedBars.length, 3);
  assert.deepEqual(first.strategySignals, []);
  assert.deepEqual(first.executionIntents, []);

  const oldState = structuredClone(first.engine_state);
  oldState.indicator.latestByIndicatorAndTimeframe["bar-change-percent"] = {
    "1m": {
      name: "bar-change-percent",
      timeframe: "1m",
      value: 1,
      completedAtIndex: 0,
    },
  };
  const recoveredHandler = createOnEventHandler();
  recoveredHandler.applyOldState(parseEngineState(oldState));
  const restored = await recoveredHandler({
    ...nextEvent(oldState),
    event_id: "event-2",
    op_seq: 2,
    operation: "restore",
    state: { ...nextEvent().state, index: 0, can_prev: false, can_next: false },
  });

  assert.deepEqual(restored.engine_state, first.engine_state);
  assert.deepEqual(restored.completedBars, []);
});

test("processes every candle in an advance batch in order", async () => {
  const strategyIndexes: number[] = [];
  const handler = createOnEventHandler({
    revisionId: "builtin",
    indicatorVisuals: [],
    indicators: [
      {
        name: "batch-close",
        timeframe: "1m",
        update(bar, previousState) {
          return {
            value: bar.close,
            state: ((previousState as number | null) ?? 0) + 1,
          };
        },
      },
    ],
    strategy: {
      update(values) {
        const indicator = values.find(({ name }) => name === "batch-close");
        if (indicator === undefined || indicator.value === null) return [];
        strategyIndexes.push(indicator.completedAtIndex);
        return [
          {
            id: `batch:${indicator.completedAtIndex}`,
            strategy: "batch",
            action: "buy",
            timeframe: indicator.timeframe,
            completedAtIndex: indicator.completedAtIndex,
            fastValue: indicator.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const event = nextEvent();
  const candles = [0, 1, 2].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  event.state.index = 2;
  event.state.size = 3;
  event.state.can_prev = true;
  event.state.can_next = false;
  event.state.candle = candles[2]!.candle;
  event.candles = candles;

  const result = await handler(event);
  assert.deepEqual(
    result.indicatorValues.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.deepEqual(strategyIndexes, [0, 1, 2]);
  assert.deepEqual(
    result.strategySignals.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.equal(result.engine_state.cursor_index, 2);
  assert.equal(result.engine_state.aggregator.lastIndex, 2);
});

test("processing a dataset in consecutive Runner batches matches one complete batch", async () => {
  const candles = Array.from({ length: 6 }, (_, index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const makeRuntime = (): UserRuntime => {
    let strategyUpdates = 0;
    return {
      revisionId: "builtin",
      indicatorVisuals: [],
      indicators: [
        {
          name: "runner-close",
          timeframe: "1m",
          update(bar, previousState) {
            return {
              value: bar.close,
              state: ((previousState as number | null) ?? 0) + 1,
            };
          },
        },
      ],
      strategy: {
        update(values) {
          const value = values.find(({ name }) => name === "runner-close");
          if (value === undefined || value.value === null) return [];
          strategyUpdates++;
          return [
            {
              id: `runner:${value.completedAtIndex}`,
              strategy: "runner-test",
              action: strategyUpdates % 2 === 1 ? "buy" : "sell",
              timeframe: value.timeframe,
              completedAtIndex: value.completedAtIndex,
              fastValue: value.value,
              slowValue: 0,
            },
          ];
        },
        applyOldState(state) {
          if (typeof state === "object" && state !== null && "updates" in state) {
            const updates = (state as { updates?: unknown }).updates;
            strategyUpdates = Number.isSafeInteger(updates)
              ? (updates as number)
              : 0;
          } else {
            strategyUpdates = 0;
          }
        },
        getOldState: () => ({ updates: strategyUpdates }),
      },
    };
  };
  const fullEvent = nextEvent(initialState());
  fullEvent.candles = candles;
  fullEvent.state.size = candles.length;
  fullEvent.state.index = candles.length - 1;
  fullEvent.state.candle = candles[candles.length - 1]!.candle;
  fullEvent.state.can_prev = true;
  fullEvent.state.can_next = false;
  const fullResult = await createOnEventHandler(makeRuntime())(fullEvent);

  const chunkHandler = createOnEventHandler(makeRuntime());
  const firstEvent = nextEvent(initialState());
  firstEvent.event_id = "runner-chunk-1";
  firstEvent.candles = candles.slice(0, 3);
  firstEvent.state.size = candles.length;
  firstEvent.state.index = 2;
  firstEvent.state.candle = candles[2]!.candle;
  firstEvent.state.can_prev = true;
  firstEvent.state.can_next = true;
  const firstResult = await chunkHandler.processSequentially(firstEvent);

  const secondEvent = nextEvent(firstResult.engine_state);
  secondEvent.event_id = "runner-chunk-2";
  secondEvent.candles = candles.slice(3);
  secondEvent.state.size = candles.length;
  secondEvent.state.index = 5;
  secondEvent.state.candle = candles[5]!.candle;
  secondEvent.state.can_prev = true;
  secondEvent.state.can_next = false;
  secondEvent.base_engine_state = firstResult.engine_state;
  const secondResult = await chunkHandler.processSequentially(secondEvent);

  assert.deepEqual(
    [...firstResult.indicatorValues, ...secondResult.indicatorValues],
    fullResult.indicatorValues,
  );
  assert.deepEqual(
    [...firstResult.strategySignals, ...secondResult.strategySignals],
    fullResult.strategySignals,
  );
  assert.deepEqual(secondResult.engine_state, fullResult.engine_state);
  assert.deepEqual(
    [...firstResult.executionIntents, ...secondResult.executionIntents].map(
      ({ payload }) => payload,
    ),
    fullResult.executionIntents.map(({ payload }) => payload),
  );
});

test("uses timeframe choices from the active user revision", async () => {
  const revisionId = "e".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => ({}),
    },
    aggregatorTimeframes: [2, 15],
  });
  const event = nextEvent();
  event.operation = "reset";
  event.base_engine_state = null;
  event.state.revision_id = revisionId;

  const result = await handler(event);
  assert.deepEqual(result.engine_state.aggregator.timeframes, [
    { label: "2m", minutes: 2 },
    { label: "15m", minutes: 15 },
  ]);
});

test("runs a user revision through indicators, strategy and snapshots", async () => {
  const revisionId = "a".repeat(64);
  const runtime: UserRuntime = {
    revisionId,
    indicatorVisuals: [],
    indicators: [
      {
        name: "custom-double-close",
        timeframe: "1m",
        update(bar, previous) {
          assert.equal(previous, null);
          const value = bar.close * 2;
          return { value, state: value };
        },
      },
    ],
    strategy: {
      update(values) {
        const custom = values.find(({ name }) => name === "custom-double-close");
        if (custom?.value == null) return [];
        return [
          {
            id: `custom:${custom.completedAtIndex}`,
            strategy: "custom",
            action: "buy",
            timeframe: custom.timeframe,
            completedAtIndex: custom.completedAtIndex,
            fastValue: custom.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState() {
        return null;
      },
    },
  };
  const handler = createOnEventHandler(runtime);
  const result = await handler(nextEvent(initialState(revisionId)));

  assert.equal(result.engine_state.revision_id, revisionId);
  assert.equal(
    result.indicatorValues.find(({ name }) => name === "custom-double-close")
      ?.value,
    202,
  );
  assert.ok(result.strategySignals.some(({ strategy }) => strategy === "custom"));
  assert.equal(result.executionIntents.length, 1);
  assert.equal(result.executionIntents[0]?.payload.action, "buy");
  assert.equal(result.executionIntents[0]?.payload.price, 101);
  assert.equal(result.executionIntents[0]?.payload.equity, 10_000);
  assert.equal(result.engine_state.executor.cash, 0);
  assert.equal(result.engine_state.strategy, null);
});

test("keeps all strategy signals for Runner adaptive chunking", async () => {
  const revisionId = "9".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update() {
        return Array.from({ length: 5 }, (_, index) => ({
          id: `too-many:${index}`,
          strategy: "too-many-signals",
          action: "buy" as const,
          timeframe: "1m",
          completedAtIndex: 0,
          fastValue: 1,
          slowValue: 0,
        }));
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const result = await handler(nextEvent(initialState(revisionId)));
  assert.equal(result.strategySignals.length, 5);
});

test("rewinds sequential processors to retry a smaller Runner chunk", async () => {
  const revisionId = "8".repeat(64);
  const makeRuntime = (): UserRuntime => {
    let updates = 0;
    return {
      revisionId,
      indicators: [],
      indicatorVisuals: [],
      strategy: {
        update() {
          updates++;
          return Array.from({ length: 5 }, (_, signalIndex) => ({
            id: `retry:${updates}:${signalIndex}`,
            strategy: "retry",
            action: "buy" as const,
            timeframe: "1m",
            completedAtIndex: updates - 1,
            fastValue: 1,
            slowValue: 0,
          }));
        },
        applyOldState(state) {
          updates =
            typeof state === "object" &&
            state !== null &&
            "updates" in state &&
            Number.isSafeInteger((state as { updates: unknown }).updates)
              ? ((state as { updates: number }).updates ?? 0)
              : 0;
        },
        getOldState: () => ({ updates }),
      },
    };
  };
  const base = initialState(revisionId);
  const candleEvents = [0, 1].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const eventFor = (
    state: EngineState,
    candles: typeof candleEvents,
  ): CursorEvent => {
    const event = nextEvent(state);
    const last = candles[candles.length - 1]!;
    event.candles = candles;
    event.state.size = 2;
    event.state.index = last.index;
    event.state.candle = last.candle;
    event.state.can_prev = last.index > 0;
    event.state.can_next = last.index < 1;
    return event;
  };

  const full = await createOnEventHandler(makeRuntime()).processSequentially(
    eventFor(base, candleEvents),
  );
  const handler = createOnEventHandler(makeRuntime());
  const oversized = await handler.processSequentially(
    eventFor(base, candleEvents),
  );
  handler.rewindSequential(base);
  const first = await handler.processSequentially(
    eventFor(base, candleEvents.slice(0, 1)),
  );
  const second = await handler.processSequentially(
    eventFor(first.engine_state, candleEvents.slice(1)),
  );

  assert.equal(oversized.strategySignals.length, 10);
  assert.deepEqual(
    [...first.strategySignals, ...second.strategySignals],
    full.strategySignals,
  );
  assert.deepEqual(second.engine_state, full.engine_state);
});

test("one strategy consumes indicator updates from multiple timeframes", async () => {
  const revisionId = "d".repeat(64);
  const aggregator = new Aggregator([120_000]).getOldState();
  const base: EngineState = {
    ...initialState(revisionId),
    aggregator,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(revisionId)
      .digest("hex"),
  };
  const strategyInputs: string[][] = [];
  const handler = createOnEventHandler({
    revisionId,
    aggregatorTimeframes: [2],
    indicatorVisuals: [],
    indicators: [
      {
        name: "source-close",
        timeframe: "1m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
      {
        name: "two-minute-close",
        timeframe: "2m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
    ],
    strategy: {
      update(values) {
        strategyInputs.push(
          values
            .filter(({ name }) => name.endsWith("-close"))
            .map(({ name, timeframe }) => `${name}:${timeframe}`)
            .sort(),
        );
        return [];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const firstEvent = nextEvent(base);
  firstEvent.state.size = 3;
  const first = await handler(firstEvent);
  const secondCandle = {
    ...firstEvent.state.candle!,
    timestamp: 120_000,
    close: 102,
  };
  const secondEvent: CursorEvent = {
    ...firstEvent,
    event_id: "event-2",
    op_seq: 2,
    base_engine_state: first.engine_state,
    candles: [{ index: 1, candle: secondCandle }],
    state: {
      ...firstEvent.state,
      index: 1,
      candle: secondCandle,
    },
  };
  await handler(secondEvent);

  assert.deepEqual(strategyInputs, [
    ["source-close:1m"],
    ["source-close:1m", "two-minute-close:2m"],
  ]);
});

test("restores component state through applyOldState", () => {
  const old = initialState();
  const aggregator = new Aggregator();
  const indicators = new Indicators();
  const executor = new Executor();

  aggregator.applyOldState(old.aggregator);
  indicators.applyOldState(old.indicator);
  executor.applyOldState(old.executor);

  assert.deepEqual(aggregator.getOldState(), old.aggregator);
  assert.deepEqual(indicators.getOldState(), old.indicator);
  assert.deepEqual(executor.getOldState(), old.executor);
});

test("drops the removed metric from the previous indicator snapshot format", () => {
  const indicators = new Indicators();
  indicators.applyOldState({
    version: 1,
    latestByTimeframe: {
      "5m": {
        name: "bar-change-percent",
        timeframe: "5m",
        value: 1,
        completedAtIndex: 4,
      },
    },
  });

  assert.deepEqual(indicators.getOldState(), {
    version: 2,
    latestByIndicatorAndTimeframe: {},
    updaterStates: {},
  });
});

test("drops unregistered indicator values from version 2 snapshots", () => {
  const indicators = new Indicators([
    createEmaCalculator({
      id: "ema-55",
      label: "EMA 55",
      color: "orange",
      layer: "foreground",
      priceTagColor: "orange",
    }),
  ]);
  indicators.applyOldState({
    version: 2,
    latestByIndicatorAndTimeframe: {
      "bar-change-percent": {
        "1m": {
          name: "bar-change-percent",
          timeframe: "1m",
          value: 1,
          completedAtIndex: 4,
        },
      },
      "ema-55": {
        "1m": {
          name: "ema-55",
          timeframe: "1m",
          value: 101,
          completedAtIndex: 4,
        },
      },
    },
    updaterStates: {},
  });

  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe),
    ["ema-55"],
  );
});

test("Indicators.update runs only the updaters owned by a completed bar timeframe", () => {
  const calls: string[] = [];
  const makeUpdater = (name: string): IndicatorUpdater => ({
    name,
    timeframe: "5m",
    update(bar: OhlcvBar, previousState: unknown) {
      calls.push(`${name}:${bar.time}`);
      return { value: bar.close, state: previousState };
    },
  });
  const indicators = new Indicators([
    makeUpdater("first"),
    makeUpdater("second"),
  ]);
  const bar: CompletedBar = {
    timeframe: "5m",
    bucketStart: 0,
    completedAtIndex: 4,
    candle: {
      timestamp: 0,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      volume: 10,
    },
  };

  const values = indicators.update([bar]);

  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(values.map(({ name }) => name), ["first", "second"]);
  assert.deepEqual(
    indicators.update([{ ...bar, timeframe: "1h" }]),
    [],
  );
  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe).sort(),
    ["first", "second"],
  );
});

test("EMA batch, incremental, and restored engine calculations match", () => {
  const bars: OhlcvBar[] = [
    { time: 0, open: 100, high: 102, low: 99, close: 101, volume: 10 },
    { time: 60, open: 101, high: 104, low: 100, close: 103, volume: 12 },
    { time: 120, open: 103, high: 105, low: 102, close: 104, volume: 11 },
  ];
  const definition = EmaSeries({
    id: "ema-55",
    label: "EMA 55",
    color: "orange",
    layer: "foreground",
    priceTagColor: "orange",
    params: { period: 3 },
  });
  const chartValues = definition.compute(bars, definition.params);
  const calculator = createEmaCalculator({
    id: "ema-55",
    label: "EMA 55",
    color: "orange",
    layer: "foreground",
    priceTagColor: "orange",
    params: { period: 3 },
  }, "1h");

  let state: unknown = null;
  const engineValues = bars.map((bar) => {
    const result = calculator.update(bar, state);
    state = result.state;
    return result.value;
  });

  let restoredState: unknown = null;
  const restoredValues = bars.map((bar, index) => {
    if (index === 2) {
      restoredState = engineValues[index - 1] ?? null;
    }
    const result = calculator.update(bar, restoredState);
    restoredState = result.state;
    return result.value;
  });

  const incrementalValues: Array<{ time: number; value: number }> = [];
  bars.forEach((bar, index) => {
    definition.updateIncremental?.(
      bars.slice(0, index + 1),
      incrementalValues,
      true,
      definition.params,
    );
  });

  assert.deepEqual(
    engineValues,
    chartValues.map(({ value }) => value),
  );
  assert.deepEqual(restoredValues, engineValues);
  assert.deepEqual(incrementalValues, chartValues);
});

test("persisted EMA state resumes identically after an engine restore", () => {
  const completedBars: CompletedBar[] = [101, 103, 104].map(
    (close, completedAtIndex) => ({
      timeframe: "1h",
      bucketStart: completedAtIndex * 3_600_000,
      completedAtIndex,
      candle: {
        timestamp: completedAtIndex * 3_600_000,
        open: close - 1,
        high: close + 1,
        low: close - 2,
        close,
        volume: 10,
      },
    }),
  );
  const uninterrupted = new Indicators([createEmaCalculator({
    id: "ema-55",
    label: "EMA 55",
    color: "orange",
    layer: "foreground",
    priceTagColor: "orange",
  }, "1h")]);
  uninterrupted.update(completedBars);

  const timeframeEma = createEmaCalculator({
    id: "ema-55",
    label: "EMA 55",
    color: "orange",
    layer: "foreground",
    priceTagColor: "orange",
  }, "1h");
  const firstPass = new Indicators([timeframeEma]);
  firstPass.update(completedBars.slice(0, 1));
  const restored = new Indicators([timeframeEma]);
  restored.applyOldState(firstPass.getOldState());
  restored.update(completedBars.slice(1));

  assert.deepEqual(restored.getOldState(), uninterrupted.getOldState());
});

test("replays old cursor history from Master-owned candles", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        {
          index: 0,
          candle: {
            timestamp: 0,
            open: 100,
            high: 102,
            low: 99,
            close: 101,
            volume: 10,
          },
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const event = nextEvent();
    const replayed = await createOnEventHandler()({
      ...event,
      operation: "replay",
      base_engine_state: null,
    });
    assert.equal(replayed.engine_state.cursor_index, 0);
    assert.equal(replayed.engine_state.aggregator.lastIndex, 0);
    assert.deepEqual(replayed.completedBars, []);
    assert.deepEqual(replayed.indicatorValues, []);
    assert.deepEqual(replayed.executionIntents, []);
    assert.equal(
      "bar-change-percent" in
        replayed.engine_state.indicator.latestByIndicatorAndTimeframe,
      false,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});
