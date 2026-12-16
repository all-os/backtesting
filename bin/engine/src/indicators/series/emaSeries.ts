import type {
  ChartEngine,
  MainPane,
  PriceTag,
  SeriesDefinition,
} from "open-charts";
import type { OhlcvBar, OhlcvIndicatorCalculator } from "./types.js";

export interface EmaValue {
  time: number;
  value: number;
}

export interface EmaParams {
  lineWidth: number;
  period: number;
}

export interface EmaTooltipRow {
  label: string;
  value: string;
  color: string;
}

export interface EmaSeriesConfig {
  id: string;
  label: string;
  /** EMA period, in bars. */

  color: string;
  layer: "background" | "foreground";
  priceTagColor: string;
  params?: Partial<EmaParams>;
}

export const EMA_CONFIGS: readonly EmaSeriesConfig[] = [
  {
    id: "ema-55",
    label: "EMA 55",
    color: "orange",
    layer: "foreground",
    priceTagColor: "orange",
    params: { period: 55 },
  },
  {
    id: "ema-200",
    label: "EMA 200",
    color: "white",
    layer: "foreground",
    priceTagColor: "white",
    params: { period: 200 },
  },
];

function normalizedPeriod(period: number): number {
  return Math.max(1, Math.floor(period));
}

/** One canonical EMA step shared by batch, incremental, and engine updates. */
export function updateEma(
  close: number,
  previous: number | null,
  period: number,
): number {
  if (previous === null) return close;
  const smoothing = 2 / (normalizedPeriod(period) + 1);
  return close * smoothing + previous * (1 - smoothing);
}

/** Creates the engine-side calculator from the same series configuration. */
export function createEmaCalculator(
  config: EmaSeriesConfig,
  timeframe = "1m",
): OhlcvIndicatorCalculator {
  const period = normalizedPeriod(config.params?.period ?? 55);

  return {
    name: config.id,
    timeframe,
    update(bar, previousState) {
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

/**
 * Exponential moving average series for open-charts.
 *
 * Values are computed from the `close` of each OHLCV bar, so no backend
 * pre-computed data is required. The first EMA value is the first close,
 * which matches the common `ewm(span=period, adjust=False)` convention.
 */
export function EmaSeries(
  config: EmaSeriesConfig,
): SeriesDefinition<OhlcvBar, EmaValue, EmaParams, EmaTooltipRow> {
  const params: EmaParams = {
    lineWidth: config.params?.lineWidth ?? 2,
    period: config.params?.period ?? 55,
  };

  return {
    id: config.id,
    label: config.label,
    color: config.color,
    layer: config.layer,
    priceTagColor: config.priceTagColor,
    params,

    compute(data: readonly OhlcvBar[], computeParams: EmaParams): EmaValue[] {
      const values: EmaValue[] = [];
      let previous: number | null = null;
      const period = normalizedPeriod(computeParams.period);

      for (let i = 0; i < data.length; i++) {
        const bar = data[i];
        if (!bar) continue;

        previous = updateEma(bar.close, previous, period);
        values.push({ time: bar.time, value: previous });
      }

      return values;
    },

    updateIncremental(
      data: readonly OhlcvBar[],
      values: EmaValue[],
      isNewBar: boolean,
      incrementalParams: EmaParams,
    ): void {
      const bar = data[data.length - 1];
      if (!bar) return;

      const previous = isNewBar
        ? values[values.length - 1]?.value ?? null
        : values[values.length - 2]?.value ?? null;
      const next = {
        time: bar.time,
        value: updateEma(
          bar.close,
          previous,
          normalizedPeriod(incrementalParams.period),
        ),
      };

      if (isNewBar || values.length === 0) {
        values.push(next);
      } else {
        values[values.length - 1] = next;
      }
    },

    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      _data: readonly OhlcvBar[],
      values: readonly EmaValue[],
      renderParams: EmaParams,
      priceMin: number,
      priceMax: number,
    ): void {
      const start = Math.max(0, engine.viewStart);
      const end = Math.min(engine.viewEnd, values.length);

      if (end <= start) return;

      ctx.save();
      ctx.strokeStyle = config.color;
      ctx.lineWidth = renderParams.lineWidth;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();

      let started = false;

      for (let i = start; i < end; i++) {
        const point = values[i];
        if (!point) continue;

        const x = Math.round(engine.utils.xOf(i)) + 0.5;
        const y = engine.utils.yOf(point.value, pane, priceMin, priceMax);

        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }

      ctx.stroke();
      ctx.restore();
    },

    tooltipRow(
      values: readonly EmaValue[],
      index: number,
    ): EmaTooltipRow | null {
      const point = values[index];
      if (!point) return null;

      return {
        label: config.label,
        value: point.value.toFixed(2),
        color: config.color,
      };
    },

    priceTags(
      _data: readonly OhlcvBar[],
      values: readonly EmaValue[],
    ): readonly PriceTag[] {
      const last = values[values.length - 1];
      if (!last) return [];

      return [
        {
          value: last.value,
          color: config.priceTagColor,
          label: "",
        },
      ];
    },

    valueRange(
      _data: readonly OhlcvBar[],
      values: readonly EmaValue[],
      start: number,
      end: number,
    ) {
      let lo = Infinity;
      let hi = -Infinity;

      const from = Math.max(0, start);
      const to = Math.min(end, values.length);

      for (let i = from; i < to; i++) {
        const point = values[i];
        if (!point) continue;

        lo = Math.min(lo, point.value);
        hi = Math.max(hi, point.value);
      }

      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        return { lo: 0, hi: 1 };
      }

      return { lo, hi };
    },

    legend(
      _data: readonly OhlcvBar[],
      values: readonly EmaValue[],
      index: number,
    ) {
      const point = values[index];
      if (!point) return [];

      return [
        {
          label: config.label,
          value: point.value.toFixed(2),
          color: config.color,
        },
      ];
    },
  };
}
