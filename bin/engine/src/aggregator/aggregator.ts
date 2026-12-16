import {
  CandleAggregator,
  type AggregatorSnapshot,
  type Candle,
  type CompletedBar,
  type Timeframe,
} from "./candle-aggregator.js";
import type { CursorState } from "../events/cursor-event.js";

type IndexedCandle = { index: number; candle: Candle };

/**
 * Stateful adapter for cursor advances and replay pages.
 * The current state is restored with applyOldState and persisted with
 * getOldState.
 */
export class Aggregator {
  private readonly timeframes: readonly Timeframe[];
  private aggregator: CandleAggregator;

  constructor(timeframesMs?: readonly number[]) {
    this.aggregator =
      timeframesMs === undefined
        ? CandleAggregator.fromEnvironment()
        : new CandleAggregator(timeframesMs);
    this.timeframes = this.aggregator.timeframes;
  }

  applyOldState(state: AggregatorSnapshot | null | undefined): void {
    if (state === null || state === undefined) {
      this.aggregator = this.createEmptyAggregator();
      return;
    }

    const restored = CandleAggregator.restore(state);
    this.assertCompatibleTimeframes(restored.timeframes);
    this.aggregator = restored;
  }

  getOldState(): AggregatorSnapshot {
    return this.aggregator.snapshot();
  }

  updateCursor(
    state: Pick<CursorState, "index" | "candle" | "size">,
  ): CompletedBar[] {
    const { index, candle, size } = state;
    const candles =
      index === null || candle === null ? [] : [{ index, candle }];
    const flushAtIndex =
      index !== null && index === size - 1 ? index : undefined;

    return this.process(candles, flushAtIndex);
  }

  updateBatch(
    candles: IndexedCandle[],
    targetIndex: number,
    datasetSize: number,
  ): CompletedBar[] {
    if (
      candles.length === 0 ||
      candles[candles.length - 1]?.index !== targetIndex
    ) {
      throw new Error("Cursor batch must end at the target index");
    }
    const flushAtIndex =
      targetIndex === datasetSize - 1 ? targetIndex : undefined;
    return this.process(candles, flushAtIndex);
  }

  updateReplayPage(
    candles: IndexedCandle[],
    targetIndex: number,
    datasetSize: number,
  ): CompletedBar[] {
    const lastIndex = candles[candles.length - 1]?.index;
    const flushAtIndex =
      lastIndex === targetIndex && lastIndex === datasetSize - 1
        ? lastIndex
        : undefined;

    return this.process(candles, flushAtIndex);
  }

  private process(
    candles: IndexedCandle[],
    flushAtIndex?: number,
  ): CompletedBar[] {
    const completedBars: CompletedBar[] = [];

    for (const { candle, index } of candles) {
      completedBars.push(...this.aggregator.update(candle, index));
    }

    if (flushAtIndex !== undefined) {
      completedBars.push(...this.aggregator.flush(flushAtIndex));
    }

    return completedBars;
  }

  private createEmptyAggregator(): CandleAggregator {
    return new CandleAggregator(
      this.timeframes.map(({ minutes }) => minutes * 60_000),
    );
  }

  private assertCompatibleTimeframes(timeframes: readonly Timeframe[]): void {
    if (!sameTimeframes(timeframes, this.timeframes)) {
      throw new Error(
        "Persisted aggregator state uses a different timeframe configuration",
      );
    }
  }
}

function sameTimeframes(
  left: readonly Timeframe[],
  right: readonly Timeframe[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (timeframe, index) =>
        timeframe.label === right[index]?.label &&
        timeframe.minutes === right[index]?.minutes,
    )
  );
}
