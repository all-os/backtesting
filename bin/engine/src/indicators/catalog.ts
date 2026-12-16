import type { AnySeriesDefinition } from "open-charts";

import {
  createEmaCalculator,
  EMA_CONFIGS,
  EmaSeries,
} from "./series/emaSeries.js";
import { OhlcSeries } from "./series/ohlcSeries.js";
import type { OhlcvIndicatorCalculator } from "./series/types.js";

export interface BacktestChartEntry {
  id: string;
  timeframe: string;
  create: () => AnySeriesDefinition;
}

/** One calculation and the chart series, if any, that visualize it. */
export interface BacktestCatalogEntry {
  /** Stable catalog identity; calculator IDs must match when present. */
  id: string;
  /** Calculations/charts can remain catalogued while disabled in a fresh run. */
  enabledByDefault?: boolean;
  createCalculator?: (timeframe: string) => OhlcvIndicatorCalculator;
  charts: readonly BacktestChartEntry[];
}

export type {
  BacktestIndicatorVisual,
  BacktestIndicatorVisualEntry,
  IndicatorVisualKind,
  OhlcvBar,
} from "./series/types.js";

/** Source OHLCV timeframe; this is available from the first cursor step. */
export const DEFAULT_CHART_TIMEFRAME = "1m";

/**
 * The engine and UI use this same catalog. Add a calculation or chart here
 * once; keep its implementation in the corresponding series module.
 */
export const backtestCatalog: readonly BacktestCatalogEntry[] = [
  {
    id: "ohlc",
    charts: [
      {
        id: `ohlc-${DEFAULT_CHART_TIMEFRAME}`,
        timeframe: DEFAULT_CHART_TIMEFRAME,
        create: () =>
          OhlcSeries({
            id: `ohlc-${DEFAULT_CHART_TIMEFRAME}`,
            label: `OHLC · ${DEFAULT_CHART_TIMEFRAME}`,
            color: "#089981",
            layer: "background",
            priceTagColor: "#2962FF",
          }) as AnySeriesDefinition,
      },
    ],
  },
  ...EMA_CONFIGS.map((config) => {
    const chartId = `${config.id}-${DEFAULT_CHART_TIMEFRAME}`;
    return {
      id: config.id,
      enabledByDefault: false,
      createCalculator: (timeframe: string) =>
        createEmaCalculator(config, timeframe),
      charts: [
        {
          id: chartId,
          timeframe: DEFAULT_CHART_TIMEFRAME,
          create: () =>
            EmaSeries({
              ...config,
              id: chartId,
              label: `${config.label} · ${DEFAULT_CHART_TIMEFRAME}`,
            }) as AnySeriesDefinition,
        },
      ],
    };
  }),
];

if (
  backtestCatalog.some(
    ({ createCalculator, charts }) => !createCalculator && charts.length === 0,
  )
) {
  throw new Error(
    "Every backtest catalog entry must have a calculator or chart",
  );
}

/** Creates enabled calculations; pass includeDisabled to opt into catalogued EMAs. */
export function createIndicatorCalculators(
  timeframes: readonly string[] = [DEFAULT_CHART_TIMEFRAME],
  includeDisabled = false,
): OhlcvIndicatorCalculator[] {
  const calculators: OhlcvIndicatorCalculator[] = [];
  const names = new Set<string>();
  const uniqueTimeframes = [...new Set(timeframes)];
  for (const timeframe of uniqueTimeframes) {
    for (const entry of backtestCatalog) {
      if (
        !entry.createCalculator ||
        (!includeDisabled && entry.enabledByDefault === false)
      ) {
        continue;
      }
      const calculator = entry.createCalculator(timeframe);
      if (calculator.name !== entry.id) {
        throw new Error(
          `Calculator '${calculator.name}' does not match catalog id '${entry.id}'`,
        );
      }
      const key = `${calculator.name}:${calculator.timeframe}`;
      if (names.has(key)) {
        throw new Error(
          `Duplicate calculator '${calculator.name}' for timeframe '${timeframe}' in backtest catalog`,
        );
      }
      names.add(key);
      calculators.push(calculator);
    }
  }
  return calculators;
}

/** Creates enabled chart definitions; pass includeDisabled to include catalogued EMAs. */
export function createChartSeries(
  includeDisabled = false,
): Array<{
  id: string;
  timeframe: string;
  definition: AnySeriesDefinition;
}> {
  const charts = backtestCatalog
    .filter((entry) => includeDisabled || entry.enabledByDefault !== false)
    .flatMap(({ charts }) => charts);
  const ids = new Set<string>();
  return charts.map(({ id, timeframe, create }) => {
    if (ids.has(id)) {
      throw new Error(`Duplicate chart series '${id}' in backtest catalog`);
    }
    ids.add(id);
    const definition = create();
    if (definition.id !== id) {
      throw new Error(
        `Chart '${definition.id}' does not match catalog id '${id}'`,
      );
    }
    return { id, timeframe, definition };
  });
}
