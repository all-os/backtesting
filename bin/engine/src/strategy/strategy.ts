/** Chartable signal record derived from an order intent, not a strategy output. */
export interface StrategySignalRecord {
  id: string;
  strategy: string;
  action: OrderSide;
  timeframe: string;
  completedAtIndex: number;
  fastValue: number;
  slowValue: number;
  /** Optional percentage below entry for a long-position stop-loss, e.g. -1. */
  stopLossPercent?: number;
}

export type OrderSide = "buy" | "sell";
export type OrderEffect = "open" | "add" | "reduce" | "close";
export type OrderType = "market" | "limit" | "stop";

/**
 * An order request from a strategy. Market orders fill at the current candle
 * close; limit and stop orders remain in the Executor until a later candle
 * reaches their price.
 */
export interface StrategyOrderIntent {
  kind: "order";
  id: string;
  strategy: string;
  side: OrderSide;
  effect: OrderEffect;
  type: OrderType;
  timeframe: string;
  completedAtIndex: number;
  /** Exact quantity. Buys must fit in available cash; sells are reduce-only. */
  quantity?: number;
  /** Fraction of initial capital to allocate to a buy, capped by available cash. */
  cashFraction?: number;
  /** Required for limit and stop orders. */
  price?: number;
  /** Optional stop-loss percentage for the lot opened by a buy order. */
  stopLossPercent?: number;
  /** Optional values retained as chart metadata. */
  fastValue?: number;
  slowValue?: number;
}

export interface StrategyExecutionConfig {
  pyramiding?: {
    enabled?: boolean;
    /** Maximum simultaneous entry lots, including pending entry orders. */
    maxEntries?: number;
    /** Default cash allocation per entry as a fraction of initial capital. */
    entryCashFraction?: number;
  };
}
