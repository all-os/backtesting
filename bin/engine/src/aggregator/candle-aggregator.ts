export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TimeframeDefinition {
  label: string;
  minutes: number;
}

/** A single aggregation stream, identified by exactly one duration. */
export class Timeframe implements TimeframeDefinition {
  readonly #durationMs: number;
  #current: FrameSnapshot | null = null;
  readonly label: string;
  readonly minutes: number;

  constructor(durationMs: number) {
    if (
      !Number.isSafeInteger(durationMs) ||
      durationMs <= MINUTE_MS ||
      durationMs % MINUTE_MS !== 0
    ) {
      throw new Error("Invalid aggregation timeframe");
    }

    this.#durationMs = durationMs;
    this.minutes = durationMs / MINUTE_MS;
    this.label = formatTimeframe(this.minutes);
  }

  bucketStart(timestamp: number): number {
    return Math.floor(timestamp / this.#durationMs) * this.#durationMs;
  }

  update(candle: Candle, index: number): CompletedBar | null {
    const bucketStart = this.bucketStart(candle.timestamp);
    if (this.#current === null) {
      this.#current = {
        bucketStart,
        candle: { ...candle, timestamp: bucketStart },
      };
      return null;
    }

    if (bucketStart === this.#current.bucketStart) {
      this.#current = {
        bucketStart,
        candle: mergeCandle(this.#current.candle, candle),
      };
      return null;
    }
    if (bucketStart < this.#current.bucketStart) {
      throw new Error(`Timestamp moved backwards for timeframe '${this.label}'`);
    }

    const completed: CompletedBar = {
      timeframe: this.label,
      bucketStart: this.#current.bucketStart,
      completedAtIndex: index,
      candle: { ...this.#current.candle },
    };
    this.#current = {
      bucketStart,
      candle: { ...candle, timestamp: bucketStart },
    };
    return completed;
  }

  flush(index: number): CompletedBar | null {
    if (this.#current === null) return null;
    const completed: CompletedBar = {
      timeframe: this.label,
      bucketStart: this.#current.bucketStart,
      completedAtIndex: index,
      candle: { ...this.#current.candle },
    };
    this.#current = null;
    return completed;
  }

  restoreFrame(frame: unknown, lastTimestamp: number | null): void {
    if (frame === null) {
      this.#current = null;
      return;
    }
    if (
      !isRecord(frame) ||
      !Number.isSafeInteger(frame.bucketStart) ||
      !isRecord(frame.candle)
    ) {
      throw new Error(
        `Aggregator snapshot has an invalid frame for '${this.label}'`,
      );
    }

    const candle = frame.candle as unknown as Candle;
    validateCandle(candle);
    const expectedBucketStart =
      lastTimestamp === null ? null : this.bucketStart(lastTimestamp);
    if (
      frame.bucketStart !== candle.timestamp ||
      frame.bucketStart !== expectedBucketStart
    ) {
      throw new Error(
        `Aggregator snapshot has an inconsistent frame for '${this.label}'`,
      );
    }
    this.#current = {
      bucketStart: frame.bucketStart,
      candle: { ...candle },
    };
  }

  snapshot(): FrameSnapshot | null {
    return this.#current === null ? null : cloneFrame(this.#current);
  }

  get hasOpenFrame(): boolean {
    return this.#current !== null;
  }
}

export interface CompletedBar {
  timeframe: string;
  bucketStart: number;
  completedAtIndex: number;
  candle: Candle;
}

interface FrameSnapshot {
  bucketStart: number;
  candle: Candle;
}

export interface AggregatorSnapshot {
  version: 1;
  timeframes: TimeframeDefinition[];
  lastTimestamp: number | null;
  lastIndex: number;
  flushed: boolean;
  frames: Record<string, FrameSnapshot | null>;
}

const MINUTE_MS = 60_000;
const DEFAULT_TIMEFRAMES = [
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  60 * MINUTE_MS,
] as const;

export function parseTimeframes(value: string): number[] {
  const parsed = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): number => {
      if (!/^[1-9]\d*$/.test(part)) {
        throw new Error(
          `Invalid timeframe '${part}'; specify a duration in milliseconds`,
        );
      }

      const durationMs = Number(part);
      if (
        !Number.isSafeInteger(durationMs) ||
        durationMs <= MINUTE_MS ||
        durationMs % MINUTE_MS !== 0
      ) {
        throw new Error(
          `Timeframe '${part}' must be a safe multiple of 60000 ms greater than 60000 ms`,
        );
      }

      return durationMs;
    });

  if (parsed.length === 0) {
    throw new Error("At least one aggregation timeframe is required");
  }

  const unique = new Set(parsed);
  if (unique.size !== parsed.length) {
    throw new Error("Aggregation timeframes must be unique");
  }

  return parsed.sort((left, right) => left - right);
}

export class CandleAggregator {
  private lastTimestamp: number | null = null;
  private lastIndex = -1;
  private flushed = false;
  readonly timeframes: readonly Timeframe[];

  static fromEnvironment(): CandleAggregator {
    const nodeProcess = (
      globalThis as typeof globalThis & {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const configuredTimeframes = nodeProcess?.env?.AGGREGATOR_TIMEFRAMES;
    return new CandleAggregator(
      configuredTimeframes === undefined
        ? DEFAULT_TIMEFRAMES
        : parseTimeframes(configuredTimeframes),
    );
  }

  constructor(timeframes: readonly number[]) {
    if (!Array.isArray(timeframes) || timeframes.length === 0) {
      throw new Error("Aggregator requires at least one timeframe");
    }

    const durations = new Set<number>();
    this.timeframes = timeframes.map((durationMs) => {
      if (durations.has(durationMs)) {
        throw new Error("Aggregation timeframes must be unique");
      }
      durations.add(durationMs);
      return new Timeframe(durationMs);
    });
  }

  static restore(snapshot: AggregatorSnapshot): CandleAggregator {
    if (
      !isRecord(snapshot) ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.timeframes) ||
      !isRecord(snapshot.frames)
    ) {
      throw new Error("Unsupported or invalid aggregator snapshot");
    }

    if (
      !snapshot.timeframes.every(
        (timeframe) =>
          isRecord(timeframe) &&
          typeof timeframe.label === "string" &&
          typeof timeframe.minutes === "number",
      )
    ) {
      throw new Error("Unsupported or invalid aggregator snapshot");
    }

    const aggregator = new CandleAggregator(
      snapshot.timeframes.map(({ minutes }) => minutes * MINUTE_MS),
    );
    if (
      JSON.stringify(
        aggregator.timeframes.map(({ label, minutes }) => ({ label, minutes })),
      ) !==
      JSON.stringify(snapshot.timeframes)
    ) {
      throw new Error("Aggregator snapshot has invalid timeframe metadata");
    }
    if (
      !Number.isSafeInteger(snapshot.lastIndex) ||
      snapshot.lastIndex < -1 ||
      typeof snapshot.flushed !== "boolean" ||
      (snapshot.lastIndex === -1
        ? snapshot.lastTimestamp !== null
        : !Number.isSafeInteger(snapshot.lastTimestamp))
    ) {
      throw new Error("Invalid aggregator snapshot position");
    }

    const timeframeLabels = new Set(
      snapshot.timeframes.map(({ label }) => label),
    );
    if (
      Object.keys(snapshot.frames).length !== timeframeLabels.size ||
      Object.keys(snapshot.frames).some((label) => !timeframeLabels.has(label))
    ) {
      throw new Error("Aggregator snapshot has unexpected timeframe frames");
    }

    for (const savedTimeframe of snapshot.timeframes) {
      const timeframe = aggregator.timeframes.find(
        ({ label }) => label === savedTimeframe.label,
      )!;
      const frame = snapshot.frames[savedTimeframe.label];
      if (frame === undefined) {
        throw new Error(
          `Aggregator snapshot is missing timeframe '${savedTimeframe.label}'`,
        );
      }
      timeframe.restoreFrame(frame, snapshot.lastTimestamp);
    }

    aggregator.lastTimestamp = snapshot.lastTimestamp;
    aggregator.lastIndex = snapshot.lastIndex;
    aggregator.flushed = snapshot.flushed;
    if (
      aggregator.lastIndex === -1 &&
      aggregator.timeframes.some(({ hasOpenFrame }) => hasOpenFrame)
    ) {
      throw new Error("An empty aggregator snapshot cannot have open bars");
    }
    if (
      aggregator.flushed &&
      aggregator.timeframes.some(({ hasOpenFrame }) => hasOpenFrame)
    ) {
      throw new Error("A flushed aggregator snapshot cannot have open bars");
    }
    if (
      !aggregator.flushed &&
      aggregator.lastIndex >= 0 &&
      aggregator.timeframes.some(({ hasOpenFrame }) => !hasOpenFrame)
    ) {
      throw new Error("An active aggregator snapshot must have open bars");
    }
    return aggregator;
  }

  update(candle: Candle, index: number): CompletedBar[] {
    validateCandle(candle);
    if (this.flushed) {
      throw new Error("Cannot add a candle after the aggregator was flushed");
    }
    if (index !== this.lastIndex + 1) {
      throw new Error(
        `Expected source candle index ${this.lastIndex + 1}, got ${index}`,
      );
    }
    if (this.lastTimestamp !== null && candle.timestamp <= this.lastTimestamp) {
      throw new Error("Source candle timestamps must be strictly increasing");
    }

    const completed = this.timeframes.flatMap((timeframe) => {
      const bar = timeframe.update(candle, index);
      return bar === null ? [] : [bar];
    });

    this.lastTimestamp = candle.timestamp;
    this.lastIndex = index;
    return completed;
  }

  flush(index: number): CompletedBar[] {
    if (this.flushed) return [];
    if (index !== this.lastIndex) {
      throw new Error(
        `Cannot flush at index ${index}; latest source index is ${this.lastIndex}`,
      );
    }

    const completed: CompletedBar[] = [];
    for (const timeframe of this.timeframes) {
      const bar = timeframe.flush(index);
      if (bar !== null) completed.push(bar);
    }
    this.flushed = true;
    return completed;
  }

  snapshot(): AggregatorSnapshot {
    const frames: Record<string, FrameSnapshot | null> = {};
    for (const timeframe of this.timeframes) {
      frames[timeframe.label] = timeframe.snapshot();
    }

    return {
      version: 1,
      timeframes: this.timeframes.map(({ label, minutes }) => ({
        label,
        minutes,
      })),
      lastTimestamp: this.lastTimestamp,
      lastIndex: this.lastIndex,
      flushed: this.flushed,
      frames,
    };
  }
}

function validateCandle(candle: Candle): void {
  if (
    !Number.isSafeInteger(candle.timestamp) ||
    ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(
      Number.isFinite,
    ) ||
    candle.high < Math.max(candle.open, candle.close) ||
    candle.low > Math.min(candle.open, candle.close) ||
    candle.high < candle.low ||
    candle.volume < 0
  ) {
    throw new Error("Candle has an invalid timestamp or inconsistent OHLCV values");
  }
}

function mergeCandle(previous: Candle, next: Candle): Candle {
  const volume = previous.volume + next.volume;
  if (!Number.isFinite(volume)) {
    throw new Error("Aggregated volume is not finite");
  }
  return {
    timestamp: previous.timestamp,
    open: previous.open,
    high: Math.max(previous.high, next.high),
    low: Math.min(previous.low, next.low),
    close: next.close,
    volume,
  };
}

function cloneFrame(frame: FrameSnapshot): FrameSnapshot {
  return { bucketStart: frame.bucketStart, candle: { ...frame.candle } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
