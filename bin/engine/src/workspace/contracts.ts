import type { IndicatorValue } from "../indicators/indicators.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type { StrategySignal } from "../strategy/strategy.js";

export interface UserStrategy {
  update(indicatorValues: readonly IndicatorValue[]): StrategySignal[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
}

export interface UserIndicatorsModule {
  createIndicators(): OhlcvIndicatorCalculator[];
}

export interface UserStrategyModule {
  createStrategy(): UserStrategy;
}
