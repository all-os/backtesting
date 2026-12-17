import type { AnySeriesDefinition } from "open-charts";

import { OhlcSeries } from "./series/ohlcSeries.js";

export interface BacktestChartEntry {
  id: string;
  timeframe: string;
  create: () => AnySeriesDefinition;
}

export type { OhlcvBar } from "./series/types.js";

/** Source OHLCV timeframe; this is available from the first cursor step. */
export const DEFAULT_CHART_TIMEFRAME = "1m";

/**
 * The default OHLC chart definition is shared with the UI.
 */
const chartSeries: readonly BacktestChartEntry[] = [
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
];

/** Creates the hardcoded default OHLC series. */
export function createChartSeries(): Array<{
  id: string;
  timeframe: string;
  definition: AnySeriesDefinition;
}> {
  const ids = new Set<string>();
  return chartSeries.map(({ id, timeframe, create }) => {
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
