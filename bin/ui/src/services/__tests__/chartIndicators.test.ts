import assert from "node:assert/strict";
import test from "node:test";

import {
  chartIndicatorSeriesId,
  isChartEmaSelected,
  readChartIndicatorSelections,
  updateChartIndicatorSelections,
} from "../chartIndicators";

const emptyTemplate = `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
}`;

const managedTemplate = `// user's code
const chartIndicators: BacktestIndicatorCalculator[] = [
  // BACKTEST_CHART_INDICATORS_START
  // BACKTEST_CHART_INDICATORS_END
];
export function createIndicators() {
  return chartIndicators;
}`;

test("chart indicator series IDs are valid CSS selectors", () => {
  const id = chartIndicatorSeriesId("EMA 55", "4h");
  assert.equal(id, "user-45_4d_41_20_35_35-34_68");
  assert.match(id, /^[a-z][a-zA-Z0-9_-]*$/);
});

test("chart EMAs are visible only when explicitly selected", () => {
  assert.equal(isChartEmaSelected("EMA 55", []), false);
  assert.equal(isChartEmaSelected("ema-55", []), false);
  assert.equal(isChartEmaSelected("starter-ema-200", []), false);
  assert.equal(isChartEmaSelected("EMA 200", [55]), false);
  assert.equal(isChartEmaSelected("EMA 55", [55]), true);
  assert.equal(isChartEmaSelected("ema-200", [200]), true);
  assert.equal(isChartEmaSelected("custom-indicator", []), true);
});

test("adds and reads selected chart EMAs without changing the rest of the draft", () => {
  const updated = updateChartIndicatorSelections(emptyTemplate, [
    { timeframe: "5m", period: 55 },
    { timeframe: "5m", period: 200 },
    { timeframe: "1h", period: 55 },
  ]);

  assert.deepEqual(readChartIndicatorSelections(updated), [
    { timeframe: "1h", period: 55 },
    { timeframe: "5m", period: 55 },
    { timeframe: "5m", period: 200 },
  ]);
  assert.match(updated, /return chartIndicators;/);
  assert.match(updated, /name: "EMA 55"/);

  const cleared = updateChartIndicatorSelections(updated, []);
  assert.deepEqual(readChartIndicatorSelections(cleared), []);
  assert.match(cleared, /return chartIndicators;/);
});

test("replaces only the chart-managed section and rejects missing markers", () => {
  const updated = updateChartIndicatorSelections(managedTemplate, [
    { timeframe: "15m", period: 200 },
  ]);

  assert.match(updated, /^\/\/ user's code/);
  assert.throws(
    () =>
      updateChartIndicatorSelections(
        "export function createIndicators() { return customIndicators; }",
        [{ timeframe: "15m", period: 200 }],
      ),
    /debe conservar createIndicators/,
  );
});
