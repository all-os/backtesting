export type Timeframe = `${number}m` | `${number}h`;

export interface OHLCVBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketData {
  time: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export interface ResampledSeries {
  timeframe: Timeframe;
  durationSeconds: number;
  bars: OHLCVBar[];
  completedAtIndex: number[];
}

export interface SeriesIndicatorOutput {
  kind: "series";
  values: Array<number | null>;
}

export interface IndicatorResult {
  schemaVersion: 1;
  outputs: Record<string, SeriesIndicatorOutput>;
  visual?: unknown;
}

export interface IndicatorConfig {
  id: string;
  module: string;
  config?: unknown;
}

export interface TimeframeConfig {
  timeframe: Timeframe;
  indicators: IndicatorConfig[];
}

export interface ExecutionConfig {
  maxWorkers: number;
  initialCapital: number;
  commissionRate: number;
  slippageRate: number;
  positionSizeFraction: number;
  stopLossFraction: number;
}

export interface StrategyConfig {
  id: string;
  oversoldLevel: number;
  overboughtLevel: number;
}

export interface EngineConfig {
  baseTimeframe: "1m";
  primaryTimeframe: Timeframe;
  timeframes: TimeframeConfig[];
  strategy: StrategyConfig;
  execution: ExecutionConfig;
}

export interface IndicatorTask {
  id: string;
  timeframe: Timeframe;
  indicator: IndicatorConfig;
  bars: OHLCVBar[];
}

export interface IndicatorTaskResult {
  id: string;
  timeframe: Timeframe;
  indicatorId: string;
  result: IndicatorResult;
}

export interface DatasetReference {
  id: string;
  sha256: string;
  source: string;
  rowCount: number;
  startTime: number;
  endTime: number;
}

export type LedgerEvent =
  | {
      sequence: number;
      type: "decision";
      index: number;
      time: number;
      action: "BUY" | "SELL" | "HOLD";
      reason: string;
      rsi: number | null;
      positionOpen: boolean;
    }
  | {
      sequence: number;
      type: "order";
      index: number;
      time: number;
      orderId: string;
      side: "BUY" | "SELL";
      status: "submitted" | "filled" | "expired" | "cancelled";
      reason: string;
    }
  | {
      sequence: number;
      type: "fill";
      index: number;
      time: number;
      orderId: string;
      side: "BUY" | "SELL";
      price: number;
      quantity: number;
      fee: number;
      reason: "signal" | "stop";
    };

export interface BacktestTrade {
  entryTime: number;
  exitTime: number;
  entryIndex: number;
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  entryFee: number;
  exitFee: number;
  grossPnl: number;
  netPnl: number;
  returnFraction: number;
  exitReason: "signal" | "stop";
}

export interface EquityPoint {
  time: number;
  cash: number;
  marketValue: number;
  equity: number;
}

export interface IndicatorOutputRecord {
  timeframe: Timeframe;
  indicatorId: string;
  outputs: Record<string, SeriesIndicatorOutput>;
  visual?: unknown;
}

export interface BacktestResult {
  schemaVersion: 1;
  runId: string;
  engineVersion: string;
  config: EngineConfig;
  dataset: DatasetReference;
  indicatorOutputs: IndicatorOutputRecord[];
  ledger: LedgerEvent[];
  trades: BacktestTrade[];
  equity: EquityPoint[];
  openPosition: null | {
    entryTime: number;
    entryIndex: number;
    entryPrice: number;
    quantity: number;
    stopPrice: number;
    entryFee: number;
  };
  metrics: {
    initialCapital: number;
    finalEquity: number;
    totalReturn: number;
    maxDrawdown: number;
    closedTrades: number;
    profitableTrades: number;
    winRate: number;
    totalFees: number;
  };
}
