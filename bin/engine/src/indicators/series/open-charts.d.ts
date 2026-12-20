/**
 * The engine only needs the chart contract for type-checking the shared
 * series files. These imports are type-only; the server never loads a DOM or
 * a chart runtime.
 */
declare module "open-charts" {
  export interface TimePoint {
    time: number;
  }

  export interface MainPane {
    [key: string]: unknown;
  }

  export interface PriceTag {
    value: number;
    color: string;
    label: string;
  }

  export interface LegendItem {
    label: string;
    value: string;
    color: string;
  }

  export interface ChartEngine {
    viewStart: number;
    viewEnd: number;
    barWidth: number;
    utils: {
      xOf(index: number): number;
      yOf(
        value: number,
        pane: MainPane,
        priceMin: number,
        priceMax: number,
      ): number;
    };
  }

  export interface SeriesDefinition<
    TData extends TimePoint,
    TValue,
    TParams = Record<string, unknown>,
    TTooltip = unknown,
  > {
    id: string;
    label: string;
    color: string;
    layer: "background" | "foreground";
    priceTagColor: string;
    params: TParams;
    compute(data: readonly TData[], params: TParams): TValue[];
    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      data: readonly TData[],
      values: readonly TValue[],
      params: TParams,
      priceMin: number,
      priceMax: number,
    ): void;
    updateIncremental?(
      data: readonly TData[],
      values: TValue[],
      isNewBar: boolean,
      params: TParams,
    ): void;
    tooltipRow(values: readonly TValue[], index: number): TTooltip | null;
    priceTags(
      data: readonly TData[],
      values: readonly TValue[],
    ): readonly PriceTag[];
    valueRange?(
      data: readonly TData[],
      values: readonly TValue[],
      start: number,
      end: number,
      params: TParams,
    ): { lo: number; hi: number } | null;
    legend(
      data: readonly TData[],
      values: readonly TValue[],
      index: number,
      params: TParams,
    ): readonly LegendItem[];
  }

  export type AnySeriesDefinition = SeriesDefinition<any, any, any, any>;
}
