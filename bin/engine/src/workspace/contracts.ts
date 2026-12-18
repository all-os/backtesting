import type { IndicatorValue } from "../indicators/indicators.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type {
  StrategyExecutionConfig,
  StrategyOutput,
} from "../strategy/strategy.js";

export interface UserStrategy {
  update(indicatorValues: readonly IndicatorValue[]): StrategyOutput[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
  execution?: StrategyExecutionConfig;
}

export interface UserIndicatorsModule {
  createIndicators(): OhlcvIndicatorCalculator[];
}

export interface UserStrategyModule {
  createStrategy(): UserStrategy;
}
