import assert from "node:assert/strict";
import test from "node:test";

import {
  CandleAggregator,
  parseTimeframes,
  type Candle,
} from "./candle-aggregator.js";

function candle(
  timestamp: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1,
): Candle {
  return { timestamp, open, high, low, close, volume };
}

test("resamples candles into UTC-aligned OHLCV bars and flushes the last bar", () => {
  const aggregator = new CandleAggregator([120_000]);

  assert.deepEqual(aggregator.update(candle(0, 10, 12, 9, 11), 0), []);
  assert.deepEqual(aggregator.update(candle(60_000, 11, 13, 10, 12), 1), []);

  const completed = aggregator.update(candle(120_000, 12, 14, 11, 13), 2);
  assert.deepEqual(completed, [
    {
      timeframe: "2m",
      bucketStart: 0,
      completedAtIndex: 2,
      candle: {
        timestamp: 0,
        open: 10,
        high: 13,
        low: 9,
        close: 12,
        volume: 2,
      },
    },
  ]);

  assert.deepEqual(aggregator.flush(2), [
    {
      timeframe: "2m",
      bucketStart: 120_000,
      completedAtIndex: 2,
      candle: {
        timestamp: 120_000,
        open: 12,
        high: 14,
        low: 11,
        close: 13,
        volume: 1,
      },
    },
  ]);
  assert.deepEqual(aggregator.flush(2), []);
});

test("snapshot and restore produce the same result as uninterrupted processing", () => {
  const first = new CandleAggregator([120_000, 300_000]);
  first.update(candle(0, 1, 2, 0, 1), 0);
  first.update(candle(60_000, 1, 3, 0, 2), 1);

  const restored = CandleAggregator.restore(first.snapshot());
  const next = candle(120_000, 2, 4, 1, 3);
  assert.deepEqual(restored.update(next, 2), first.update(next, 2));
  assert.deepEqual(restored.snapshot(), first.snapshot());
});

test("partial first buckets still use the UTC bucket start as candle timestamp", () => {
  const aggregator = new CandleAggregator([300_000]);
  aggregator.update(candle(60_000, 10, 12, 9, 11), 0);

  const [bar] = aggregator.flush(0);
  assert.equal(bar.bucketStart, 0);
  assert.equal(bar.candle.timestamp, 0);
});

test("timeframes are validated, unique, and sorted by duration", () => {
  assert.deepEqual(parseTimeframes("3600000,300000,900000"), [
    300_000,
    900_000,
    3_600_000,
  ]);
  assert.throws(() => parseTimeframes("60000"), /greater than 60000 ms/);
  assert.throws(() => parseTimeframes("300001"), /multiple of 60000 ms/);
  assert.throws(() => parseTimeframes("5m,900000"), /duration in milliseconds/);
  assert.throws(() => parseTimeframes("300000,300000"), /must be unique/);
});

test("constructor rejects invalid and duplicate numeric timeframes", () => {
  assert.throws(
    () => new CandleAggregator([60_000]),
    /Invalid aggregation timeframe/,
  );
  assert.throws(
    () => new CandleAggregator([300_000, 300_000]),
    /must be unique/,
  );
});

test("rejects candles with inconsistent OHLC values or negative volume", () => {
  const aggregator = new CandleAggregator([120_000]);
  assert.throws(
    () => aggregator.update(candle(0, 10, 9, 8, 10), 0),
    /inconsistent OHLCV/,
  );
  assert.throws(
    () => aggregator.update(candle(0, 10, 12, 8, 10, -1), 0),
    /inconsistent OHLCV/,
  );
});

test("restore rejects invalid positions and inconsistent open frames", () => {
  const aggregator = new CandleAggregator([120_000]);
  aggregator.update(candle(0, 10, 12, 8, 10), 0);
  const snapshot = aggregator.snapshot();

  assert.throws(
    () =>
      CandleAggregator.restore({
        ...snapshot,
        lastTimestamp: "invalid" as unknown as number,
      }),
    /snapshot position/,
  );

  const invalidFrame = {
    ...snapshot,
    frames: {
      ...snapshot.frames,
      "2m": {
        bucketStart: 0,
        candle: candle(0, 10, 9, 8, 10),
      },
    },
  };
  assert.throws(
    () => CandleAggregator.restore(invalidFrame),
    /inconsistent OHLCV/,
  );
});

test("configured aggregator reads timeframes from its environment", () => {
  const previous = process.env.AGGREGATOR_TIMEFRAMES;
  process.env.AGGREGATOR_TIMEFRAMES = "3600000,300000";

  try {
    assert.deepEqual(
      CandleAggregator.fromEnvironment().timeframes.map(({ label, minutes }) => ({
        label,
        minutes,
      })),
      [
      { label: "5m", minutes: 5 },
      { label: "1h", minutes: 60 },
      ],
    );
  } finally {
    if (previous === undefined) {
      delete process.env.AGGREGATOR_TIMEFRAMES;
    } else {
      process.env.AGGREGATOR_TIMEFRAMES = previous;
    }
  }
});
