import type { StrategyConfig } from "./types";

export interface PositionState {
  isOpen: boolean;
}

export interface AvailableIndicatorFrame {
  time: number;
  indicators: Record<string, Record<string, number | null>>;
}

export interface StrategyInput {
  time: number;
  primaryTimeframe: string;
  available: Record<string, AvailableIndicatorFrame | null>;
  position: PositionState;
  config: StrategyConfig;
}

export interface StrategyDecision {
  action: "BUY" | "SELL" | "HOLD";
  reason: string;
  rsi: number | null;
}

export function evaluateRsiStrategy(input: StrategyInput): StrategyDecision {
  const primary = input.available[input.primaryTimeframe];
  const value = primary?.indicators.rsi?.rsi ?? null;

  if (value === null || !Number.isFinite(value)) {
    return {
      action: "HOLD",
      reason: "primary RSI is not available",
      rsi: null,
    };
  }

  if (!input.position.isOpen && value <= input.config.oversoldLevel) {
    return {
      action: "BUY",
      reason: `primary RSI ${value} is at or below ${input.config.oversoldLevel}`,
      rsi: value,
    };
  }
  if (input.position.isOpen && value >= input.config.overboughtLevel) {
    return {
      action: "SELL",
      reason: `primary RSI ${value} is at or above ${input.config.overboughtLevel}`,
      rsi: value,
    };
  }
  return {
    action: "HOLD",
    reason: input.position.isOpen
      ? "position remains open and RSI has not reached the exit level"
      : "RSI has not reached the entry level",
    rsi: value,
  };
}
