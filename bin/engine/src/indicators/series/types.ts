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

export type IndicatorVisualKind = "line" | "step" | "dots";

/** Serializable display options; custom rendering code is not executed in UI. */
export interface BacktestIndicatorVisual {
  kind?: IndicatorVisualKind;
  color?: string;
  lineWidth?: number;
  layer?: "background" | "foreground";
  priceTagColor?: string;
}

export interface BacktestIndicatorVisualEntry {
  name: string;
  timeframe: string;
  visual: BacktestIndicatorVisual;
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
  readonly visual?: BacktestIndicatorVisual;
  update(
    bar: OhlcvBar,
    previousState: unknown,
  ): { value: number | null; state: unknown };
}
