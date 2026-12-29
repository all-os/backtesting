import { describe, expect, test } from "bun:test";
import { outputSnapshot } from "./strategy.ts";
import type { Candle, IndicatorOutput, Timeframe } from "./types.ts";

function bars(timeframe: Timeframe, times: number[]): Candle[] {
  return times.map((time, index) => ({
    index,
    time,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume: 1,
  }));
}

describe("causal output availability", () => {
  test("makes only closed candles available and includes exact close times", () => {
    const candles = {
      "1m": bars("1m", [0, 60_000, 120_000]),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };
    const indicators: IndicatorOutput[] = [
      {
        id: "minute",
        version: "1",
        timeframe: "1m",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: { kind: "series", values: [10, 20, 30] } },
        visual: {},
      },
      {
        id: "half-hour",
        version: "1",
        timeframe: "30m",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: { kind: "series", values: [100, 200] } },
        visual: {},
      },
      {
        id: "hour",
        version: "1",
        timeframe: "1h",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: { kind: "series", values: [1000] } },
        visual: {},
      },
    ];

    expect(outputSnapshot(indicators, candles, 60_000)).toEqual({
      "1m": { minute: { value: 10 } },
      "30m": null,
      "1h": null,
    });
    expect(outputSnapshot(indicators, candles, 30 * 60_000)).toEqual({
      "1m": { minute: { value: 30 } },
      "30m": { "half-hour": { value: 100 } },
      "1h": null,
    });
    expect(outputSnapshot(indicators, candles, 60 * 60_000)).toEqual({
      "1m": { minute: { value: 30 } },
      "30m": { "half-hour": { value: 200 } },
      "1h": { hour: { value: 1000 } },
    });
  });
});
