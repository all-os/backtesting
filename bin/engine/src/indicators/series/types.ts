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

export type IndicatorMarkerPosition = "aboveBar" | "belowBar" | "atPrice";
export type IndicatorMarkerShape =
  | "arrowUp"
  | "arrowDown"
  | "circle"
  | "diamond";
export type IndicatorMarkerVariant = "filled" | "outline";

/** JSON-serializable marker properties emitted by an indicator update. */
export interface IndicatorMarkerDefinition {
  position: IndicatorMarkerPosition;
  shape: IndicatorMarkerShape;
  color: string;
  price?: number;
  label?: string;
  variant?: IndicatorMarkerVariant;
  offset?: number;
}

export interface IndicatorMarker extends IndicatorMarkerDefinition {
  id: string;
  name: string;
  timeframe: string;
  completedAtIndex: number;
}

export interface IndicatorUpdateResult {
  values: IndicatorValueOutput[];
  markers: IndicatorMarker[];
}

export interface IndicatorValueOutput {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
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
  ): {
    value: number | null;
    state: unknown;
    markers?: readonly IndicatorMarkerDefinition[];
  };
}
