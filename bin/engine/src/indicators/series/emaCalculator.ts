import type { OhlcvBar, OhlcvIndicatorCalculator } from "./types.js";

export interface EmaCalculatorConfig {
  id: string;
  params?: {
    period?: number;
  };
}

export const EMA_CONFIGS: readonly EmaCalculatorConfig[] = [
  { id: "ema-55", params: { period: 55 } },
  { id: "ema-200", params: { period: 200 } },
];

function normalizedPeriod(period: number): number {
  return Math.max(1, Math.floor(period));
}

function updateEma(
  close: number,
  previous: number | null,
  period: number,
): number {
  if (previous === null) return close;
  const smoothing = 2 / (normalizedPeriod(period) + 1);
  return close * smoothing + previous * (1 - smoothing);
}

/** Creates a stateful EMA calculator for the backtest engine. */
export function createEmaCalculator(
  config: EmaCalculatorConfig,
  timeframe = "1m",
): OhlcvIndicatorCalculator {
  const period = normalizedPeriod(config.params?.period ?? 55);

  return {
    name: config.id,
    timeframe,
    update(bar: OhlcvBar, previousState: unknown) {
      if (
        previousState !== null &&
        (typeof previousState !== "number" || !Number.isFinite(previousState))
      ) {
        throw new Error(`Persisted ${config.id} state is invalid`);
      }

      const previous = previousState as number | null;
      const value = updateEma(bar.close, previous, period);
      return { value, state: value };
    },
  };
}
