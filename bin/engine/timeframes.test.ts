import { describe, expect, test } from "bun:test";
import { makeMarketData } from "./tests/helpers";
import { resampleTimeframe, timeframeSeconds } from "./timeframes";

describe("timeframe aggregation", () => {
  test("aligns bars to UTC epoch boundaries and aggregates OHLCV", () => {
    const data = makeMarketData(30, {
      priceAt: (index) => 100 + index,
      openAt: (index) => 99 + index,
    });
    const series = resampleTimeframe(data, "30m");
    expect(series.bars).toHaveLength(1);
    expect(series.bars[0]).toEqual({
      time: 0,
      open: 99,
      high: 130,
      low: 99.9,
      close: 129,
      volume: 30,
    });
    expect(series.completedAtIndex).toEqual([29]);
  });

  test("does not publish incomplete intervals or fill gaps", () => {
    expect(resampleTimeframe(makeMarketData(29), "30m").bars).toHaveLength(0);
    const data = makeMarketData(30);
    for (let index = 12; index < data.time.length; index += 1) {
      data.time[index] = data.time[index]! + 60;
    }
    expect(resampleTimeframe(data, "30m").bars).toHaveLength(0);
  });

  test("parses supported timeframes and rejects invalid ones", () => {
    expect(timeframeSeconds("1h")).toBe(3600);
    expect(() => timeframeSeconds("30s")).toThrow("unsupported timeframe");
  });
});
