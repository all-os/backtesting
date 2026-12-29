import { describe, expect, test } from "bun:test";
import { runBacktest } from "./backtest";
import { DEFAULT_CONFIG } from "./config";
import { makeMarketData } from "./tests/helpers";
import { resampleTimeframe } from "./timeframes";
import type { DatasetReference, IndicatorTaskResult } from "./types";

const dataset: DatasetReference = {
  id: "sha256:test",
  sha256: "test",
  source: "synthetic",
  rowCount: 90,
  startTime: 0,
  endTime: 5340,
};

function runFixture(
  data: ReturnType<typeof makeMarketData>,
  rsiValues: Array<number | null>,
) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.timeframes = [{ timeframe: "30m", indicators: [{ id: "rsi", module: "./unused.ts" }] }];
  const series = resampleTimeframe(data, "30m");
  const result: IndicatorTaskResult = {
    id: "30m/rsi",
    timeframe: "30m",
    indicatorId: "rsi",
    result: {
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: rsiValues } },
    },
  };
  return runBacktest({
    runId: "synthetic-run",
    config,
    dataset: { ...dataset, rowCount: data.time.length, endTime: data.time.at(-1)! },
    data,
    seriesByTimeframe: new Map([["30m", series]]),
    indicatorResults: [result],
  });
}

describe("chronological backtest execution", () => {
  test("fills next-minute opens after 30m decisions", () => {
    const result = runFixture(
      makeMarketData(90, {
        priceAt: (index) => (index >= 60 ? 110 : index >= 30 ? 105 : 100),
        openAt: (index) => (index >= 60 ? 109 : index >= 30 ? 104 : 99),
      }),
      [20, 80, 80],
    );
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.entryIndex).toBe(30);
    expect(result.trades[0]?.exitIndex).toBe(60);
    expect(result.trades[0]?.entryPrice).toBeCloseTo(104.052);
    expect(result.trades[0]?.exitPrice).toBeCloseTo(108.9455);
    expect(result.ledger.filter((event) => event.type === "decision").map((event) => event.index))
      .toEqual([29, 59, 89]);
  });

  test("applies protective stops, gap fills and no duplicate signal exit", () => {
    const stopped = runFixture(
      makeMarketData(60, {
        lowAt: (index) => (index === 31 ? 98 : 99.9),
      }),
      [20, 80],
    );
    expect(stopped.trades).toHaveLength(1);
    expect(stopped.trades[0]?.exitReason).toBe("stop");
    expect(stopped.trades[0]?.exitIndex).toBe(31);
    expect(stopped.ledger.filter((event) => event.type === "fill" && event.reason === "signal"))
      .toHaveLength(1);

    const gap = runFixture(
      makeMarketData(60, {
        openAt: (index) => (index === 31 ? 98 : 100),
        lowAt: (index) => (index === 31 ? 97 : 99.9),
      }),
      [20, 80],
    );
    expect(gap.trades[0]?.exitPrice).toBeCloseTo(97.951);
  });

  test("gives a protective stop priority over a queued SELL", () => {
    const result = runFixture(
      makeMarketData(61, {
        lowAt: (index) => (index === 60 ? 98 : 99.9),
      }),
      [20, 80, 80],
    );
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.exitReason).toBe("stop");
    expect(
      result.ledger.some(
        (event) =>
          event.type === "order" &&
          event.status === "cancelled" &&
          event.reason.includes("protective stop"),
      ),
    ).toBe(true);
    expect(
      result.ledger.filter(
        (event) => event.type === "fill" && event.side === "SELL",
      ),
    ).toHaveLength(1);
  });

  test("does not fill an order without a later minute candle", () => {
    const result = runFixture(makeMarketData(30), [20]);
    expect(result.trades).toHaveLength(0);
    expect(result.ledger.some((event) => event.type === "fill")).toBe(false);
    expect(result.ledger.some((event) => event.type === "order" && event.status === "expired")).toBe(
      true,
    );
  });

  test("is deterministic for identical inputs and a fixed run ID", () => {
    const data = makeMarketData(90);
    expect(runFixture(data, [20, 50, 80])).toEqual(runFixture(data, [20, 50, 80]));
  });
});
