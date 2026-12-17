import type { IndicatorVisual } from "@open-charts/visual";

/** OHLCV data shared by the engine calculations and chart renderers. */
export interface OhlcvBar {
  /** Unix timestamp in seconds, as expected by open-charts. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Stateful OHLCV calculation used by the backtest engine.
 *
 * Each calculator belongs to exactly one timeframe. The engine routes bars
 * from that timeframe only; the calculation receives OHLCV data and its own
 * persisted state.
 */
export interface OhlcvIndicatorCalculator {
  readonly name: string;
  readonly timeframe: string;
  readonly visual?: IndicatorVisual;
  update(
    bar: OhlcvBar,
    previousState: unknown,
  ): { value: number | null; state: unknown };
}
