import { describe, expect, test } from "bun:test";
import { normalizeRows } from "./data";

const row = (timestamp: number, overrides: Record<string, unknown> = {}) => ({
  timestamp,
  open: 100,
  high: 102,
  low: 99,
  close: 101,
  volume: 4,
  ...overrides,
});

describe("market data validation", () => {
  test("normalizes millisecond timestamps to UTC seconds", () => {
    const data = normalizeRows([row(1_700_000_040_000)]);
    expect(data.time[0]).toBe(1_700_000_040);
  });

  test("rejects duplicated and out-of-order timestamps", () => {
    expect(() => normalizeRows([row(0), row(0)])).toThrow("duplicate timestamp");
    expect(() => normalizeRows([row(60), row(0)])).toThrow("chronological order");
  });

  test("rejects invalid OHLCV values and timestamp alignment", () => {
    expect(() => normalizeRows([row(0, { close: Number.NaN })])).toThrow("finite");
    expect(() => normalizeRows([row(0, { high: 98 })])).toThrow("invalid OHLC range");
    expect(() => normalizeRows([row(0, { volume: -1 })])).toThrow("negative");
    expect(() => normalizeRows([row(30)])).toThrow("aligned");
  });
});
