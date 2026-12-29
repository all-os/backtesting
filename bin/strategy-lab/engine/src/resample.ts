import type { Candle, Timeframe } from "./types.ts";

const WINDOWS = {
  "30m": { durationMs: 30 * 60_000, expectedBars: 30 },
  "1h": { durationMs: 60 * 60_000, expectedBars: 60 },
} as const;

export function resampleCandles(
  candles: readonly Candle[],
  timeframe: Exclude<Timeframe, "1m">,
): Candle[] {
  const { durationMs, expectedBars } = WINDOWS[timeframe];
  const groups = new Map<number, Candle[]>();

  for (const candle of candles) {
    const bucket = Math.floor(candle.time / durationMs) * durationMs;
    const group = groups.get(bucket);
    if (group) group.push(candle);
    else groups.set(bucket, [candle]);
  }

  const resampled: Candle[] = [];
  for (const [time, group] of groups) {
    if (group.length !== expectedBars || group[0]!.time !== time) continue;
    let complete = true;
    for (let offset = 0; offset < expectedBars; offset += 1) {
      if (group[offset]!.time !== time + offset * 60_000) {
        complete = false;
        break;
      }
    }
    if (!complete) continue;

    const first = group[0]!;
    const last = group[group.length - 1]!;
    const high = Math.max(...group.map((candle) => candle.high));
    const low = Math.min(...group.map((candle) => candle.low));
    const volume = group.reduce((sum, candle) => sum + candle.volume, 0);
    if (![high, low, volume].every(Number.isFinite)) {
      throw new RangeError(`Resampling ${timeframe} at ${time} produced a non-finite value.`);
    }
    resampled.push({
      index: resampled.length,
      time,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
    });
  }
  return resampled;
}
