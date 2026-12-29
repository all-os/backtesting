import { describe, expect, test } from "bun:test";
import { definition as rsi30mCross } from "../Strategy/rsi-30m-cross.ts";
import {
  evaluateStrategy,
  outputSnapshot,
  prepareStrategy,
  strategyIdentity,
  type PreparedStrategy,
} from "./strategy.ts";
import type {
  Candle,
  IndicatorOutput,
  Timeframe,
  TimeframeSnapshot,
} from "./types.ts";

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
        outputs: {
          fast: { kind: "series", values: [100, 200] },
          slow: { kind: "series", values: [80, 90] },
        },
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

    const previousIndices = new Map<Timeframe, number>();
    const first = outputSnapshot(indicators, candles, 60_000, previousIndices);
    expect(first.get("1m")).toEqual({
      candle: candles["1m"][0]!,
      isNewCandle: true,
      indicators: new Map([["minute", { current: { value: 10 }, previous: null }]]),
    });
    expect(first.get("30m")).toEqual({
      candle: null,
      isNewCandle: false,
      indicators: new Map([["half-hour", { current: null, previous: null }]]),
    });

    const at30m = outputSnapshot(indicators, candles, 30 * 60_000, previousIndices);
    expect(at30m.get("30m")).toEqual({
      candle: candles["30m"][0]!,
      isNewCandle: true,
      indicators: new Map([["half-hour", { current: { fast: 100, slow: 80 }, previous: null }]]),
    });

    const stillAtSame30m = outputSnapshot(indicators, candles, 31 * 60_000, previousIndices);
    expect(stillAtSame30m.get("30m")?.isNewCandle).toBe(false);

    const at1h = outputSnapshot(indicators, candles, 60 * 60_000, previousIndices);
    expect(at1h.get("30m")).toEqual({
      candle: candles["30m"][1]!,
      isNewCandle: true,
      indicators: new Map([
        [
          "half-hour",
          { current: { fast: 200, slow: 90 }, previous: { fast: 100, slow: 80 } },
        ],
      ]),
    });
    expect(at1h.get("1h")).toEqual({
      candle: candles["1h"][0]!,
      isNewCandle: true,
      indicators: new Map([["hour", { current: { value: 1000 }, previous: null }]]),
    });
  });

  test("RSI strategy emits only a new 30m threshold crossing", () => {
    const timeframes = (
      current: number | null,
      previous: number | null,
      isNewCandle = true,
    ): ReadonlyMap<Timeframe, TimeframeSnapshot> => new Map([
      ["30m", {
        candle: null,
        isNewCandle,
        indicators: new Map([
          ["rsi", {
            current: current === null ? null : { rsi: current },
            previous: previous === null ? null : { rsi: previous },
          }],
        ]),
      }],
    ]);

    expect(rsi30mCross.run({
      index: 0,
      candle: bars("1m", [0])[0]!,
      timeframes: timeframes(29, 31),
    })).toBe("BUY");
    expect(rsi30mCross.run({
      index: 1,
      candle: bars("1m", [60_000])[0]!,
      timeframes: timeframes(29, 31, false),
    })).toBeUndefined();
    expect(rsi30mCross.run({
      index: 2,
      candle: bars("1m", [120_000])[0]!,
      timeframes: timeframes(71, 69),
    })).toBe("SELL");
    expect(rsi30mCross.run({
      index: 3,
      candle: bars("1m", [180_000])[0]!,
      timeframes: timeframes(null, null),
    })).toBeUndefined();
  });

  test("evaluates a 30m RSI crossing once on the minute that closes the new 30m candle", async () => {
    const candles = {
      "1m": bars(
        "1m",
        Array.from({ length: 60 }, (_, index) => index * 60_000),
      ),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": [],
    };
    const indicators: IndicatorOutput[] = [{
      id: "rsi",
      version: "1",
      timeframe: "30m",
      parameters: {},
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: [31, 29] } },
      visual: {},
    }];

    const strategy = await prepareStrategy({
      strategy: {
        rules: [{ id: "rsi-30m-cross", version: "1.0.0" }],
      },
    });
    expect(await evaluateStrategy(candles, indicators, strategy)).toEqual([
      { index: 59, ruleId: "rsi-30m-cross", value: "BUY" },
    ]);
  });

  test("dispatches rules only on their declared closes and once when triggers coincide", async () => {
    const calls: string[] = [];
    const strategy: PreparedStrategy = {
      rules: [
        {
          evaluateOn: ["30m"],
          parameters: {},
          definition: {
            id: "count-30m-closes",
            version: "1.0.0",
            evaluateOn: ["30m"],
            run({ index }) {
              calls.push(`30m:${index}`);
            },
          },
        },
        {
          evaluateOn: ["1h"],
          parameters: {},
          definition: {
            id: "count-1h-closes",
            version: "1.0.0",
            evaluateOn: ["1h"],
            run({ index }) {
              calls.push(`1h:${index}`);
            },
          },
        },
      ],
      identity: [],
    };
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };

    expect(await evaluateStrategy(candles, [], strategy)).toEqual([]);
    expect(calls).toEqual(["30m:29", "30m:59", "1h:59"]);
  });

  test("loads only configured strategy rules", async () => {
    const defaultStrategy = await prepareStrategy({});
    expect(strategyIdentity(defaultStrategy)).toEqual([]);

    const configuredStrategy = await prepareStrategy({
      strategy: {
        rules: [{ id: "rsi-30m-cross", version: "1.0.0" }],
      },
    });
    expect(strategyIdentity(configuredStrategy)).toEqual([
      { id: "rsi-30m-cross", version: "1.0.0", parameters: {}, evaluateOn: ["30m"] },
    ]);
    const disabledStrategy = await prepareStrategy({ strategy: { rules: [] } });
    expect(strategyIdentity(disabledStrategy)).toEqual([]);
  });

  test("rejects configured strategy rules that do not exist", async () => {
    await expect(prepareStrategy({
      strategy: {
        rules: [{ id: "missing", version: "1.0.0" }],
      },
    })).rejects.toThrow("Unknown strategy rule 'missing'.");
  });
});
