import { Indicators } from "../indicators/indicators.js";
import type { IndicatorValue } from "../indicators/indicators.js";
import type {
  IndicatorMarker,
  OhlcvBar,
} from "../indicators/series/types.js";
import type { UserRuntime } from "./runtime.js";

const MAX_PREVIEW_POINTS_PER_SERIES = 1_000;
const MAX_PREVIEW_MARKERS = 2_000;

export interface IndicatorPreviewInput {
  cursor: number;
  chart_bars: Record<
    string,
    Array<{
      completedAtIndex: number;
      bar: OhlcvBar;
    }>
  >;
}

export interface IndicatorPreviewPoint extends IndicatorValue {
  time: number;
}

export interface IndicatorPreviewOutput {
  indicators: Array<{
    name: string;
    timeframe: string;
    visual?: unknown;
  }>;
  points: IndicatorPreviewPoint[];
  markers: Array<IndicatorMarker & { time: number }>;
  bars_processed: number;
}

export function calculateIndicatorPreview(
  runtime: UserRuntime,
  rawInput: unknown,
): IndicatorPreviewOutput {
  if (
    !isRecord(rawInput) ||
    !Number.isSafeInteger(rawInput.cursor) ||
    (rawInput.cursor as number) < 0 ||
    !isRecord(rawInput.chart_bars) ||
    !Array.isArray(rawInput.chart_bars["1m"])
  ) {
    throw new Error("Indicator preview data is invalid");
  }
  const input = rawInput as unknown as IndicatorPreviewInput;
  const cursor = input.cursor;
  const sourceBars = input.chart_bars["1m"];
  if (
    sourceBars.length !== cursor + 1 ||
    sourceBars.some(
      (entry, index) =>
        entry.completedAtIndex !== index || !isValidOhlcvBar(entry.bar),
    )
  ) {
    throw new Error("Indicator preview needs the complete 1m chart history");
  }

  const barsByIndex = new Map<
    number,
    Map<string, { time: number; bar: OhlcvBar }>
  >();
  const timeframes = [
    ...new Set(
      runtime.indicators
        .map(({ timeframe }) => timeframe)
        .filter((timeframe) => timeframe !== "1m"),
    ),
  ].sort((left, right) => timeframeMinutes(left) - timeframeMinutes(right));
  for (const timeframe of timeframes) {
    const series = input.chart_bars[timeframe];
    if (!series) {
      throw new Error(`The UI does not have chart data for ${timeframe}`);
    }
    let previousIndex = -1;
    for (const entry of series) {
      if (
        !Number.isSafeInteger(entry.completedAtIndex) ||
        entry.completedAtIndex < 0 ||
        entry.completedAtIndex > cursor ||
        entry.completedAtIndex < previousIndex ||
        !isValidOhlcvBar(entry.bar)
      ) {
        throw new Error("Indicator preview contains invalid chart bars");
      }
      previousIndex = entry.completedAtIndex;
      const byTimeframe =
        barsByIndex.get(entry.completedAtIndex) ?? new Map();
      if (byTimeframe.has(timeframe)) {
        throw new Error("Indicator preview contains duplicate timeframe bars");
      }
      byTimeframe.set(timeframe, {
        time: entry.bar.time,
        bar: entry.bar,
      });
      barsByIndex.set(entry.completedAtIndex, byTimeframe);
    }
  }

  const indicators = new Indicators(runtime.indicators);
  const pointsBySeries = new Map<
    string,
    { items: IndicatorPreviewPoint[]; next: number }
  >();
  const markers: Array<IndicatorMarker & { time: number }> = [];
  let nextMarker = 0;
  const capture = (
    values: readonly IndicatorValue[],
    newMarkers: readonly IndicatorMarker[],
    time: number,
  ) => {
    for (const value of values) {
      if (
        value.value !== null &&
        (typeof value.value !== "number" || !Number.isFinite(value.value))
      ) {
        throw new Error(
          `Indicator '${value.name}' returned an invalid preview value`,
        );
      }
      const key = `${value.name}\0${value.timeframe}`;
      const buffer = pointsBySeries.get(key) ?? { items: [], next: 0 };
      const point = { ...value, time };
      if (buffer.items.length < MAX_PREVIEW_POINTS_PER_SERIES) {
        buffer.items.push(point);
      } else {
        buffer.items[buffer.next] = point;
        buffer.next =
          (buffer.next + 1) % MAX_PREVIEW_POINTS_PER_SERIES;
      }
      pointsBySeries.set(key, buffer);
    }
    for (const marker of newMarkers) {
      const markerWithTime = { ...marker, time };
      if (markers.length < MAX_PREVIEW_MARKERS) {
        markers.push(markerWithTime);
      } else {
        markers[nextMarker] = markerWithTime;
        nextMarker = (nextMarker + 1) % MAX_PREVIEW_MARKERS;
      }
    }
  };

  for (let index = 0; index <= cursor; index++) {
    const source = sourceBars[index]!.bar;
    const sourceUpdate = indicators.updateSourceBarWithMarkers(source, index);
    capture(sourceUpdate.values, sourceUpdate.markers, source.time);
    const completedByTimeframe = barsByIndex.get(index);
    if (!completedByTimeframe) continue;
    for (const timeframe of timeframes) {
      const completed = completedByTimeframe.get(timeframe);
      if (!completed) continue;
      const update = indicators.updateWithMarkers([
        {
          timeframe,
          bucketStart: completed.time * 1_000,
          completedAtIndex: index,
          candle: {
            timestamp: completed.time * 1_000,
            open: completed.bar.open,
            high: completed.bar.high,
            low: completed.bar.low,
            close: completed.bar.close,
            volume: completed.bar.volume,
          },
        },
      ]);
      capture(update.values, update.markers, completed.time);
    }
  }

  const points = [...pointsBySeries.values()].flatMap(({ items, next }) =>
    items.length < MAX_PREVIEW_POINTS_PER_SERIES
      ? items
      : [...items.slice(next), ...items.slice(0, next)],
  );
  return {
    indicators: runtime.indicators.map(({ name, timeframe, visual }) => ({
      name,
      timeframe,
      ...(visual === undefined ? {} : { visual }),
    })),
    points,
    markers:
      markers.length < MAX_PREVIEW_MARKERS
        ? markers
        : [...markers.slice(nextMarker), ...markers.slice(0, nextMarker)],
    bars_processed: cursor + 1,
  };
}

function isValidOhlcvBar(value: unknown): value is OhlcvBar {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.time) &&
    [value.open, value.high, value.low, value.close, value.volume].every(
      (item) => typeof item === "number" && Number.isFinite(item),
    ) &&
    (value.high as number) >= Math.max(value.open as number, value.close as number) &&
    (value.low as number) <= Math.min(value.open as number, value.close as number) &&
    (value.high as number) >= (value.low as number) &&
    (value.volume as number) >= 0
  );
}

function timeframeMinutes(timeframe: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(timeframe);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const value = Number(match[1]);
  return value * (match[2] === "d" ? 1_440 : match[2] === "h" ? 60 : 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
