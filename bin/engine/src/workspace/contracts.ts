import type { IndicatorValue } from "../indicators/indicators.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type {
  StrategyContext,
  StrategyExecutionConfig,
  StrategyOrderIntent,
} from "../strategy/strategy.js";

export interface UserStrategy {
  update(
    indicatorValues: readonly IndicatorValue[],
    context?: StrategyContext,
  ): StrategyOrderIntent[];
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
