import assert from "node:assert/strict";
import test from "node:test";

import { replayChunkThrough } from "./replay-runner.js";

test("cursor replay chunks stop exactly at the requested index", () => {
  assert.equal(replayChunkThrough(0, 2), 2);
  assert.equal(replayChunkThrough(5_000, 7_000), 7_000);
});

test("cursor replay chunks are capped at 5000 candles", () => {
  assert.equal(replayChunkThrough(0, 9_999), 4_999);
  assert.equal(replayChunkThrough(5_000, 9_999), 9_999);
});

test("cursor replay chunk rejects invalid ranges", () => {
  assert.throws(() => replayChunkThrough(-1, 5), RangeError);
  assert.throws(() => replayChunkThrough(5, 4), RangeError);
});
