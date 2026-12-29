import { describe, expect, test } from "bun:test";
import { assertSerializableConfig, runIndicators, valueAtIndex } from "./indicators.ts";
import type { Candle } from "./types.ts";

function candles(count: number, timeframeMs: number): Candle[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    time: index * timeframeMs,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    volume: 1,
  }));
}

describe("indicator contract", () => {
  test("accepts a dataset filename without a path or extension", () => {
    expect(() => assertSerializableConfig({ dataset: "binance-futures-BTCUSDT-1m" })).not.toThrow();
  });

  test("rejects dataset paths and extensions", () => {
    expect(() => assertSerializableConfig({ dataset: "../dataset/data.parquet" })).toThrow(
      "config.dataset must be a filename without a path or extension.",
    );
  });

  test("runs timeframes in stable order and preserves aligned RSI outputs", async () => {
    const result = await runIndicators({
      "1m": candles(4, 60_000),
      "30m": candles(16, 30 * 60_000),
      "1h": candles(16, 60 * 60_000),
    }, {
      indicators: {
        "30m": [{ id: "rsi" }],
        "1h": [{ id: "rsi" }],
      },
    });

    expect(result.map(({ timeframe, id }) => `${timeframe}/${id}`)).toEqual([
      "30m/rsi",
      "1h/rsi",
    ]);
    for (const indicator of result) {
      const series = indicator.outputs.rsi as { kind: string; values: unknown[] };
      expect(series.kind).toBe("series");
      expect(series.values).toHaveLength(16);
      expect(indicator.visual).toBeTruthy();
      expect(indicator.parameters).toEqual({
        period: 14,
        overboughtLevel: 70,
        oversoldLevel: 30,
      });
    }
  });

  test("rejects unknown configured indicators", async () => {
    await expect(runIndicators({
      "1m": [],
      "30m": [],
      "1h": [],
    }, {
      indicators: { "30m": [{ id: "missing" }] },
    })).rejects.toThrow("Unknown indicator");
  });

  test("does not load indicators that are not configured", async () => {
    const result = await runIndicators({
      "1m": candles(4, 60_000),
      "30m": candles(16, 30 * 60_000),
      "1h": candles(16, 60 * 60_000),
    }, {});

    expect(result).toEqual([]);
  });

  test("rejects runtime parameter changes not supported by indicator contracts", async () => {
    await expect(runIndicators({
      "1m": [],
      "30m": [],
      "1h": [],
    }, {
      indicators: { "30m": [{ id: "rsi", parameters: { period: 10 } }] },
    })).rejects.toThrow("does not accept runtime parameter overrides");
  });

  test("configured indicator outputs do not change when future candles are appended", async () => {
    const fullCandles = {
      "1m": candles(20, 60_000),
      "30m": candles(20, 30 * 60_000),
      "1h": candles(20, 60 * 60_000),
    };
    const prefixLength = 16;
    const prefixCandles = {
      "1m": fullCandles["1m"].slice(0, prefixLength),
      "30m": fullCandles["30m"].slice(0, prefixLength),
      "1h": fullCandles["1h"].slice(0, prefixLength),
    };
    const config = {
      indicators: {
        "30m": [{ id: "rsi" }],
        "1h": [{ id: "rsi" }],
      },
    };
    const fullResults = await runIndicators(fullCandles, config);
    const prefixResults = await runIndicators(prefixCandles, config);

    expect(prefixResults.map(({ timeframe, id }) => `${timeframe}/${id}`)).toEqual(
      fullResults.map(({ timeframe, id }) => `${timeframe}/${id}`),
    );
    for (const prefixResult of prefixResults) {
      const fullResult = fullResults.find(
        (item) => item.timeframe === prefixResult.timeframe && item.id === prefixResult.id,
      )!;
      for (let index = 0; index < prefixLength; index += 1) {
        expect(valueAtIndex(prefixResult.outputs, index, prefixLength)).toEqual(
          valueAtIndex(fullResult.outputs, index, 20),
        );
      }
    }
  });
});
