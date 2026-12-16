import assert from "node:assert/strict";
import test from "node:test";

import { Aggregator } from "./aggregator.js";
import {
  CandleAggregator,
  parseTimeframes,
  type Candle,
} from "./candle-aggregator.js";

const candle: Candle = {
  timestamp: 0,
  open: 10,
  high: 12,
  low: 8,
  close: 10,
  volume: 1,
};

test("cursor updates continue from the restored state", () => {
  const processor = new Aggregator();

  const seeded = CandleAggregator.restore(processor.getOldState());
  seeded.update(candle, 0);
  processor.applyOldState(seeded.snapshot());

  const completedBars = processor.updateCursor({
    index: 1,
    candle: { ...candle, timestamp: 60_000, close: 11 },
    size: 10,
  });

  assert.deepEqual(completedBars, []);
  assert.equal(processor.getOldState().lastIndex, 1);
  assert.equal(processor.getOldState().lastTimestamp, 60_000);
});

test("restoring rejects snapshots with a different timeframe configuration", () => {
  const processor = new Aggregator();
  const snapshot = new CandleAggregator(
    parseTimeframes("120000"),
  ).snapshot();

  assert.throws(
    () => processor.applyOldState(snapshot),
    /different timeframe configuration/,
  );
});

test("replay pages share state and flush only at the end of the dataset", () => {
  const processor = new Aggregator();
  const first = processor.getOldState();
  const smallestTimeframeMs = first.timeframes[0]!.minutes * 60_000;

  assert.deepEqual(
    processor.updateReplayPage([{ index: 0, candle }], 1, 2),
    [],
  );

  const completedBars = processor.updateReplayPage(
    [
      {
        index: 1,
        candle: { ...candle, timestamp: smallestTimeframeMs },
      },
    ],
    1,
    2,
  );

  assert.equal(completedBars.length, first.timeframes.length + 1);
  assert.equal(processor.getOldState().lastIndex, 1);
  assert.equal(processor.getOldState().flushed, true);
});
