export const TIMEFRAMES = ["1m", "30m", "1h"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export const TIMEFRAME_MS: Readonly<Record<Timeframe, number>> = {
  "1m": 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
};

export interface Candle {
  index: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type OhlcvBar = Omit<Candle, "index">;

export interface IndicatorMetadata {
  id: string;
  version: string;
  parameters?: unknown;
  outputNullability?: Readonly<Record<string, boolean>>;
  visualAllowsNull?: boolean;
}

export interface IndicatorResult {
  schemaVersion: number;
  outputs: Record<string, unknown>;
  visual: unknown;
}

export interface IndicatorModule {
  definition?: Partial<IndicatorMetadata>;
  run: (input: {
    ChartGenerator: unknown;
    ohlcvData: readonly OhlcvBar[];
  }) => IndicatorResult | Promise<IndicatorResult>;
}

export interface StrategyRuleDefinition {
  id: string;
  version: string;
  /**
   * Timeframes whose candle close triggers this rule.
   * Rules without an explicit schedule retain the legacy 1m cadence.
   */
  evaluateOn?: readonly Timeframe[];
  run: (input: {
    index: number;
    candle: Candle;
    timeframes: ReadonlyMap<Timeframe, TimeframeSnapshot>;
    parameters?: unknown;
  }) => unknown | Promise<unknown>;
}

export interface IndicatorSnapshot {
  current: Record<string, unknown> | null;
  previous: Record<string, unknown> | null;
}

export interface TimeframeSnapshot {
  candle: Candle | null;
  isNewCandle: boolean;
  indicators: ReadonlyMap<string, IndicatorSnapshot>;
}

export interface BacktestConfig {
  dataset?: string;
  indicators?: Partial<Record<Timeframe, Array<{ id: string; parameters?: unknown }>>>;
  strategy?: {
    rules?: Array<{ id: string; version: string; parameters?: unknown }>;
  };
}

export interface IndicatorOutput {
  id: string;
  version: string;
  timeframe: Timeframe;
  parameters: unknown;
  schemaVersion: number;
  outputs: Record<string, unknown>;
  visual: unknown;
}

export interface BacktestResult {
  id: string;
  createdAt: string;
  datasetPath: string;
  datasetHash: string;
  config: BacktestConfig;
  candles: Record<Timeframe, Candle[]>;
  indicators: IndicatorOutput[];
  decisions: Array<{ index: number; ruleId: string; value: unknown }>;
}
