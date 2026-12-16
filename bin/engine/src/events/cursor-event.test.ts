import assert from "node:assert/strict";
import test from "node:test";

import { parseCursorEvent } from "./cursor-event.js";

function payload(fields: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      event_id: "event-1",
      event_type: "cursor.changed",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: null,
        size: 2,
        can_prev: false,
        can_next: true,
        candle: null,
      },
      ...fields,
    }),
  );
}

test("parses cursor envelopes with an explicit operation", () => {
  assert.equal(
    parseCursorEvent(
      payload({ schema_version: 1, op_seq: 10, operation: "reset" }),
    ).op_seq,
    10,
  );
  assert.equal(
    parseCursorEvent(payload({ operation: "reset" }), "11").op_seq,
    11,
  );
  assert.equal(parseCursorEvent(payload({ operation: "reset" })).op_seq, null);
  assert.equal(
    parseCursorEvent(payload({ operation: "reset" }), "").op_seq,
    null,
  );
  const current = parseCursorEvent(
    payload({
      schema_version: 2,
      op_seq: 12,
      operation: "reset",
      base_engine_state: null,
    }),
  );
  assert.equal(current.operation, "reset");
});

test("rejects cursor events without an operation", () => {
  assert.throws(() => parseCursorEvent(payload()), /missing operation/);
});

test("rejects disagreement between the event and publisher sequence", () => {
  assert.throws(
    () => parseCursorEvent(payload({ operation: "reset", op_seq: 10 }), "11"),
    /does not match/,
  );
});

test("parses a batch advance and normalizes legacy single-candle advances", () => {
  const candle = {
    timestamp: 1,
    open: 1,
    high: 2,
    low: 1,
    close: 2,
    volume: 3,
  };
  const batch = parseCursorEvent(
    payload({
      schema_version: 3,
      operation: "advance",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: 0,
        size: 2,
        can_prev: false,
        can_next: true,
        candle,
      },
      candles: [{ index: 0, candle }],
    }),
  );
  assert.deepEqual(batch.candles, [{ index: 0, candle }]);

  const legacy = parseCursorEvent(
    payload({
      schema_version: 2,
      operation: "advance",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: 0,
        size: 2,
        can_prev: false,
        can_next: true,
        candle,
      },
    }),
  );
  assert.deepEqual(legacy.candles, [{ index: 0, candle }]);
});

test("accepts batches up to 100000 candles and rejects larger batches", () => {
  const candles = Array.from({ length: 100_000 }, (_, index) => ({
    index,
    candle: {
      timestamp: index,
      open: 1,
      high: 2,
      low: 1,
      close: 2,
      volume: 3,
    },
  }));
  const last = candles.at(-1)!;
  const event = {
    schema_version: 3,
    operation: "advance",
    state: {
      status: "ready",
      backtest_id: "backtest-1",
      symbol: "TEST",
      index: last.index,
      size: candles.length,
      can_prev: true,
      can_next: false,
      candle: last.candle,
    },
    candles,
  };
  assert.equal(parseCursorEvent(payload(event)).candles.length, 100_000);

  const extra = {
    index: 100_000,
    candle: { ...last.candle, timestamp: 100_000 },
  };
  assert.throws(
    () =>
      parseCursorEvent(
        payload({
          ...event,
          state: {
            ...event.state,
            index: extra.index,
            size: 100_001,
            candle: extra.candle,
          },
          candles: [...candles, extra],
        }),
      ),
    /between 1 and 100000 candles/,
  );
});

test("rejects unordered candle batches", () => {
  const candle = {
    timestamp: 1,
    open: 1,
    high: 2,
    low: 1,
    close: 2,
    volume: 3,
  };
  assert.throws(
    () =>
      parseCursorEvent(
        payload({
          schema_version: 3,
          operation: "advance",
          state: {
            status: "ready",
            backtest_id: "backtest-1",
            symbol: "TEST",
            index: 2,
            size: 3,
            can_prev: true,
            can_next: false,
            candle,
          },
          candles: [
            { index: 0, candle },
            { index: 2, candle: { ...candle, timestamp: 2 } },
          ],
        }),
      ),
    /contiguous and ordered/,
  );
});
