import assert from "node:assert/strict";
import test from "node:test";

import {
  createChartSeries,
  createIndicatorCalculators,
  type OhlcvBar,
} from "./catalog.js";

const bars: OhlcvBar[] = [
  { time: 0, open: 100, high: 102, low: 99, close: 101, volume: 10 },
  { time: 60, open: 101, high: 104, low: 100, close: 103, volume: 12 },
  { time: 120, open: 103, high: 105, low: 102, close: 104, volume: 11 },
];

test("default engine and UI enable only OHLC while retaining optional indicators", () => {
  const calculators = createIndicatorCalculators();
  const chartSeries = createChartSeries();

  assert.deepEqual(calculators, []);
  assert.deepEqual(chartSeries.map(({ id, timeframe }) => ({ id, timeframe })), [
    { id: "ohlc-1m", timeframe: "1m" },
  ]);
  assert.equal(createIndicatorCalculators(["1m"], true).length, 2);
});

test("built-in calculators are registered independently for each timeframe", () => {
  const calculators = createIndicatorCalculators(["2m", "5m"], true);

  assert.equal(calculators.length, 4);
  assert.deepEqual(
    calculators.map(({ name, timeframe }) => `${name}:${timeframe}`).sort(),
    [
      "ema-55:2m",
      "ema-55:5m",
      "ema-200:2m",
      "ema-200:5m",
    ].sort(),
  );
});

test("OHLC chart values can append and replace the latest bar incrementally", () => {
  const definition = createChartSeries()[0]!.definition;
  const values = definition.compute([], definition.params);
  const firstBar = bars[0]!;
  const correctedBar = { ...firstBar, close: 99 };

  definition.updateIncremental?.(
    [firstBar],
    values,
    true,
    definition.params,
  );
  definition.updateIncremental?.(
    [correctedBar],
    values,
    false,
    definition.params,
  );

  assert.deepEqual(values, [correctedBar]);
});
