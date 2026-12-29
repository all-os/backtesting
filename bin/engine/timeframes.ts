import type { MarketData, OHLCVBar, ResampledSeries, Timeframe } from "./types";

const MINUTE_SECONDS = 60;

export function timeframeSeconds(timeframe: string): number {
  const match = /^([1-9]\d*)(m|h)$/.exec(timeframe);
  if (!match) {
    throw new RangeError(`unsupported timeframe "${timeframe}" (use e.g. 30m or 1h)`);
  }
  const amount = Number(match[1]);
  const seconds = amount * (match[2] === "h" ? 3600 : MINUTE_SECONDS);
  if (!Number.isSafeInteger(seconds) || seconds < MINUTE_SECONDS) {
    throw new RangeError(`invalid timeframe "${timeframe}"`);
  }
  return seconds;
}

export function resampleTimeframe(
  data: MarketData,
  timeframe: Timeframe,
): ResampledSeries {
  const durationSeconds = timeframeSeconds(timeframe);
  if (durationSeconds <= MINUTE_SECONDS) {
    throw new RangeError("resampled timeframe must be greater than the 1m base timeframe");
  }
  const expectedBars = durationSeconds / MINUTE_SECONDS;
  const bars: OHLCVBar[] = [];
  const completedAtIndex: number[] = [];

  let bucketStart: number | null = null;
  let count = 0;
  let previousTime = -Infinity;
  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let volume = 0;

  const publishBucket = (lastIndex: number): void => {
    if (bucketStart === null || count !== expectedBars) return;
    const expectedLastTime = bucketStart + durationSeconds - MINUTE_SECONDS;
    if (previousTime !== expectedLastTime) return;
    if (![open, high, low, close, volume].every(Number.isFinite)) {
      throw new RangeError(`aggregated ${timeframe} candle contains a non-finite value`);
    }
    bars.push({ time: bucketStart, open, high, low, close, volume });
    completedAtIndex.push(lastIndex);
  };

  for (let i = 0; i < data.time.length; i += 1) {
    const time = data.time[i]!;
    if (!Number.isFinite(time) || time % MINUTE_SECONDS !== 0) {
      throw new RangeError(`base row ${i} has an invalid UTC minute timestamp`);
    }
    if (i > 0 && time <= data.time[i - 1]!) {
      throw new RangeError(`base rows are not strictly chronological at index ${i}`);
    }
    const start = Math.floor(time / durationSeconds) * durationSeconds;

    if (bucketStart !== start) {
      if (bucketStart !== null) publishBucket(i - 1);
      bucketStart = start;
      count = 0;
      open = data.open[i]!;
      high = -Infinity;
      low = Infinity;
      volume = 0;
    }

    const expectedTime = bucketStart + count * MINUTE_SECONDS;
    if (time !== expectedTime) {
      // A missing minute invalidates the entire aligned interval. Do not invent
      // candles or stitch data from either side of the gap.
      count = -1;
    }
    if (count >= 0) {
      if (count === 0) {
        open = data.open[i]!;
      }
      high = Math.max(high, data.high[i]!);
      low = Math.min(low, data.low[i]!);
      close = data.close[i]!;
      volume += data.volume[i]!;
      count += 1;
    }
    previousTime = time;
  }

  if (bucketStart !== null && data.time.length > 0) {
    publishBucket(data.time.length - 1);
  }

  return { timeframe, durationSeconds, bars, completedAtIndex };
}

export function resampleTimeframes(
  data: MarketData,
  timeframes: readonly Timeframe[],
): Map<Timeframe, ResampledSeries> {
  const result = new Map<Timeframe, ResampledSeries>();
  for (const timeframe of timeframes) {
    if (result.has(timeframe)) {
      throw new RangeError(`duplicate timeframe "${timeframe}"`);
    }
    result.set(timeframe, resampleTimeframe(data, timeframe));
  }
  return result;
}
