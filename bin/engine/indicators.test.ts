import { describe, expect, test } from "bun:test";
import { executeIndicators, validateIndicatorResult } from "./indicators";
import type { IndicatorTask } from "./types";

const task = (id: string, close: number): IndicatorTask => ({
  id: `30m/${id}`,
  timeframe: "30m",
  indicator: { id, module: "./tests/fixtures/test-indicator.ts" },
  bars: [
    { time: 0, open: close, high: close, low: close, close, volume: 1 },
    { time: 1800, open: close + 1, high: close + 1, low: close + 1, close: close + 1, volume: 2 },
  ],
});

describe("indicator contract and worker pool", () => {
  test("validates schema, lengths, nulls and finite values", () => {
    expect(
      validateIndicatorResult(
        { schemaVersion: 1, outputs: { a: { kind: "series", values: [null, 2] } } },
        2,
      ).outputs.a?.values,
    ).toEqual([null, 2]);
    expect(() =>
      validateIndicatorResult({ schemaVersion: 2, outputs: {} }, 0),
    ).toThrow("schemaVersion");
    expect(() =>
      validateIndicatorResult(
        { schemaVersion: 1, outputs: { a: { kind: "series", values: [Number.NaN] } } },
        1,
      ),
    ).toThrow("finite or null");
  });

  test("returns configuration-ordered identical outputs at different worker limits", async () => {
    const tasks = [task("first", 10), task("second", 20)];
    const serial = await executeIndicators(tasks, 1);
    const parallel = await executeIndicators(tasks, 2);
    expect(serial.map((entry) => entry.result.outputs.close?.values)).toEqual([
      [10, 11],
      [20, 21],
    ]);
    expect(parallel.map((entry) => entry.result.outputs.close?.values)).toEqual(
      serial.map((entry) => entry.result.outputs.close?.values),
    );
  });

  test("adds task context to worker failures", async () => {
    const invalid = task("broken", 1);
    invalid.indicator.module = "./missing-indicator.ts";
    await expect(executeIndicators([invalid], 1)).rejects.toThrow(
      "30m/broken failed (30m / broken)",
    );
  });
});
