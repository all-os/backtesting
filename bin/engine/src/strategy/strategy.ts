export type SignalAction = "buy" | "sell";

export interface StrategySignal {
  id: string;
  strategy: string;
  action: SignalAction;
  timeframe: string;
  completedAtIndex: number;
  fastValue: number;
  slowValue: number;
  /** Optional percentage below entry for a long-position stop-loss, e.g. -1. */
  stopLossPercent?: number;
}
