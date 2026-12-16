import type {
  Candle,
  CompletedBar,
} from "../aggregator/candle-aggregator.js";
import type { CursorState } from "../events/cursor-event.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";
import {
  createIndicatorCalculators,
  type OhlcvBar,
} from "./catalog.js";
import type { OhlcvIndicatorCalculator } from "./series/types.js";

export interface IndicatorValue {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
}

export interface IndicatorState {
  version: 2;
  latestByIndicatorAndTimeframe: Record<string, Record<string, IndicatorValue>>;
  updaterStates: Record<string, unknown>;
}

interface LegacyIndicatorState {
  version: 1;
  latestByTimeframe: Record<string, IndicatorValue>;
}

/** Calculation contract shared with the backtest catalog. */
export type IndicatorUpdater = OhlcvIndicatorCalculator;

type UpdaterStatesByTimeframe = Record<
  string,
  Record<string, unknown> | null
>;

export class Indicators {
  private latestByIndicatorAndTimeframe: Record<
    string,
    Record<string, IndicatorValue>
  > = {};
  /** Serialized independently per timeframe, so each stream has its own EMA seed. */
  private updaterStates: UpdaterStatesByTimeframe = {};
  private readonly updatersByTimeframe = new Map<
    string,
    IndicatorUpdater[]
  >();
  private readonly timeframesByIndicator = new Map<string, Set<string>>();

  constructor(
    updaters: readonly IndicatorUpdater[] = createIndicatorCalculators(),
  ) {
    const names = new Set<string>();
    for (const updater of updaters) {
      const { name, timeframe } = updater;
      const key = `${name}:${timeframe}`;
      if (!name || !timeframe || names.has(key)) {
        throw new Error(
          "Indicator updater names must be non-empty and unique per timeframe",
        );
      }
      names.add(key);
      const timeframes =
        this.timeframesByIndicator.get(name) ?? new Set<string>();
      timeframes.add(timeframe);
      this.timeframesByIndicator.set(name, timeframes);
      const timeframeUpdaters = this.updatersByTimeframe.get(timeframe) ?? [];
      timeframeUpdaters.push(updater);
      this.updatersByTimeframe.set(timeframe, timeframeUpdaters);
    }
  }

  applyOldState(
    state: IndicatorState | LegacyIndicatorState | null | undefined,
  ): void {
    if (state === null || state === undefined) {
      this.reset();
      return;
    }

    if (state.version === 1) {
      if (!isIndicatorValuesByTimeframe(state.latestByTimeframe)) {
        throw new Error("Persisted indicator state is invalid");
      }
      // Version 1 only stored the now-removed bar-change-percent metric.
      this.latestByIndicatorAndTimeframe = {};
      this.resetUpdaterStates();
      return;
    }

    if (
      state.version !== 2 ||
      !isLatestByIndicatorAndTimeframe(state.latestByIndicatorAndTimeframe) ||
      !isRecord(state.updaterStates)
    ) {
      throw new Error("Persisted indicator state is invalid");
    }

    this.latestByIndicatorAndTimeframe = Object.fromEntries(
      [...this.timeframesByIndicator].flatMap(([name, timeframes]) => {
        const values = state.latestByIndicatorAndTimeframe[name];
        if (values === undefined) return [];
        const allowedValues = Object.fromEntries(
          Object.entries(values).filter(([timeframe]) =>
            timeframes.has(timeframe),
          ),
        );
        return Object.keys(allowedValues).length === 0
          ? []
          : [[name, structuredClone(allowedValues)]];
      }),
    );
    this.restoreUpdaterStates(state.updaterStates);
  }

  getOldState(): IndicatorState {
    return {
      version: 2,
      latestByIndicatorAndTimeframe: structuredClone(
        this.latestByIndicatorAndTimeframe,
      ),
      updaterStates: Object.fromEntries(
        [...this.timeframesByIndicator.keys()].map((name) => [
          name,
          structuredClone(this.updaterStates[name] ?? null),
        ]),
      ),
    };
  }

  updateSourceBar(bar: OhlcvBar, completedAtIndex: number): IndicatorValue[] {
    return this.updateBar(bar, "1m", completedAtIndex);
  }

  updateCursor(
    state: Pick<CursorState, "index" | "candle">,
    completedBars: readonly CompletedBar[],
  ): IndicatorValue[] {
    const sourceValues =
      state.index !== null && state.candle !== null
        ? this.updateSourceBar(toOhlcvBar(state.candle), state.index)
        : [];
    return [...sourceValues, ...this.update(completedBars)];
  }

  updateSourceCandles(
    candles: ReadonlyArray<{ index: number; candle: Candle }>,
  ): void {
    for (const { index, candle } of candles) {
      this.updateSourceBar(toOhlcvBar(candle), index);
    }
  }

  update(completedBars: readonly CompletedBar[]): IndicatorValue[] {
    const values: IndicatorValue[] = [];
    for (const completedBar of completedBars) {
      values.push(
        ...this.updateBar(
          toOhlcvBar(completedBar.candle),
          completedBar.timeframe,
          completedBar.completedAtIndex,
        ),
      );
    }
    return values;
  }

  private updateBar(
    bar: OhlcvBar,
    timeframe: string,
    completedAtIndex: number,
  ): IndicatorValue[] {
    const values: IndicatorValue[] = [];
    for (const updater of this.updatersByTimeframe.get(timeframe) ?? []) {
      const statesByTimeframe = (this.updaterStates[updater.name] ??= {});
      const { value, state } = updater.update(
        bar,
        statesByTimeframe[timeframe] ?? null,
      );
      statesByTimeframe[timeframe] = cloneJsonState(state, updater.name);

      const indicatorValue: IndicatorValue = {
        name: updater.name,
        timeframe,
        value,
        completedAtIndex,
      };
      const latestForIndicator =
        (this.latestByIndicatorAndTimeframe[updater.name] ??= {});
      latestForIndicator[timeframe] = indicatorValue;
      values.push(indicatorValue);
    }
    return values;
  }

  private restoreUpdaterStates(savedStates: Record<string, unknown>): void {
    this.resetUpdaterStates();
    for (const [name, timeframes] of this.timeframesByIndicator) {
      const savedState = savedStates[name];
      if (savedState === null || savedState === undefined) continue;
      if (!isRecord(savedState)) {
        throw new Error(`Persisted ${name} state is invalid`);
      }
      this.updaterStates[name] = Object.fromEntries(
        Object.entries(savedState)
          .filter(([timeframe]) => timeframes.has(timeframe))
          .map(([timeframe, value]) => [timeframe, structuredClone(value)]),
      );
    }
  }

  private reset(): void {
    this.latestByIndicatorAndTimeframe = {};
    this.resetUpdaterStates();
  }

  private resetUpdaterStates(): void {
    this.updaterStates = Object.fromEntries(
      [...this.timeframesByIndicator.keys()].map((name) => [name, null]),
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonState(value: unknown, name: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`Persisted ${name} state must be JSON serializable`);
  }
}

function isLatestByIndicatorAndTimeframe(
  value: unknown,
): value is Record<string, Record<string, IndicatorValue>> {
  return (
    isRecord(value) &&
    Object.values(value).every(isIndicatorValuesByTimeframe)
  );
}

function isIndicatorValuesByTimeframe(
  value: unknown,
): value is Record<string, IndicatorValue> {
  return isRecord(value) && Object.values(value).every(isIndicatorValue);
}

function isIndicatorValue(value: unknown): value is IndicatorValue {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.timeframe === "string" &&
    (typeof value.value === "number" || value.value === null) &&
    Number.isSafeInteger(value.completedAtIndex)
  );
}
