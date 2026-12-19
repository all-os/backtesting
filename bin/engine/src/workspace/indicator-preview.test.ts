import assert from "node:assert/strict";
import test from "node:test";

import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type { UserRuntime } from "./runtime.js";
import { calculateIndicatorPreview } from "./indicator-preview.js";

test("preview calculates candidate outputs from the UI bars for the indicator timeframe", () => {
  const runtime = {
    revisionId: "preview",
    indicators: [
      {
        name: "30m-close",
        timeframe: "30m",
        update: (bar) => ({ value: bar.close * 2, state: null }),
      } satisfies OhlcvIndicatorCalculator,
    ],
    indicatorVisuals: [],
    strategy: {} as UserRuntime["strategy"],
    aggregatorTimeframes: [30],
  } satisfies UserRuntime;
  const preview = calculateIndicatorPreview(runtime, {
    cursor: 2,
    chart_bars: {
      "1m": [100, 110, 120].map((close, completedAtIndex) => ({
        completedAtIndex,
        bar: {
          time: 1_700_000_000 + completedAtIndex * 60,
          open: close,
          high: close + 1,
          low: close - 1,
          close,
          volume: 1,
        },
      })),
      "30m": [
        {
          completedAtIndex: 2,
          bar: {
            time: 1_700_000_000,
            open: 100,
            high: 150,
            low: 90,
            close: 140,
            volume: 3,
          },
        },
      ],
    },
  });

  assert.equal(preview.bars_processed, 3);
  assert.deepEqual(preview.indicators, [
    { name: "30m-close", timeframe: "30m" },
  ]);
  assert.deepEqual(preview.points, [
    {
      name: "30m-close",
      timeframe: "30m",
      value: 280,
      completedAtIndex: 2,
      time: 1_700_000_000,
    },
  ]);
});

test("preview rejects when the UI has no bars for a proposed timeframe", () => {
  const runtime = {
    revisionId: "preview",
    indicators: [
      {
        name: "30m-close",
        timeframe: "30m",
        update: (bar) => ({ value: bar.close, state: null }),
      } satisfies OhlcvIndicatorCalculator,
    ],
    indicatorVisuals: [],
    strategy: {} as UserRuntime["strategy"],
    aggregatorTimeframes: [30],
  } satisfies UserRuntime;

  assert.throws(
    () =>
      calculateIndicatorPreview(runtime, {
        cursor: 0,
        chart_bars: {
          "1m": [
            {
              completedAtIndex: 0,
              bar: {
                time: 1_700_000_000,
                open: 100,
                high: 101,
                low: 99,
                close: 100,
                volume: 1,
              },
            },
          ],
        },
      }),
    /does not have chart data for 30m/,
  );
});
