<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  createChart,
  type AnyChartSeries,
  type AnySeriesDefinition,
  type ChartEngine,
  type MainPane,
  type PriceTag,
  type SeriesDefinition,
} from "open-charts";
import {
  createChartSeries,
  type BacktestIndicatorVisual,
  type OhlcvBar,
} from "@backtest-indicators";
import {
  CHART_EMA_PERIODS,
  chartIndicatorSeriesId,
  isChartEmaSelected,
  type ChartEmaPeriod,
} from "@/services/chartIndicators";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";
import type { IndicatorValuePoint } from "@/services/master";
import { useBacktestStore } from "@/stores/backtest";

interface IndicatorPoint {
  time: number;
  value: number | null;
}

interface IndicatorParams {
  lineWidth: number;
}

interface IndicatorTooltip {
  label: string;
  value: string;
  color: string;
}

const COLORS = [
  "#00FFFF",
  "#1E90FF",
  "#FFD700",
  "#FF00FF",
  "#00BFFF",
  "#3CB371",
  "#ADFF2F",
  "#F08080",
];
const MAX_RETAINED_CHART_BARS = 2_000;
const MAX_SERIES_UPDATES_PER_FRAME = 5_000;

const chartEl = ref<HTMLElement | null>(null);
const chart = ref<ChartEngine | null>(null);
const chartEnabled = ref(true);
const indicatorsOpen = ref(false);
const store = useBacktestStore();
const registeredSeries = new Map<string, AnyChartSeries>();
const indicatorValuesBySeries = new Map<
  string,
  Map<number, number | null>
>();
const timeByCompletedIndex = new Map<number, number>();
let windowBars: OhlcvBar[] = [];
let lastRenderedCursor = Number.NEGATIVE_INFINITY;
let chartDataSource: AggregatedOhlcvBar[] | null = null;
let nextSourceIndex = 0;
let indicatorBarSource: AggregatedOhlcvBar[] | null = null;
let indexedIndicatorBarCount = 0;
let indexedIndicatorPoints: readonly IndicatorValuePoint[] = [];
let indexedIndicatorPointCount = 0;
let chartResizeObserver: ResizeObserver | null = null;
let chartUpdateFrame: number | null = null;
const props = defineProps<{
  timeframe: string;
  followLatest?: boolean;
  removeDisabled?: boolean;
  selectedIndicators?: ChartEmaPeriod[];
  indicatorDisabled?: boolean;
  indicatorBusy?: boolean;
  indicatorError?: string | null;
}>();
const emit = defineEmits<{
  remove: [timeframe: string];
  "toggle-indicator": [
    timeframe: string,
    period: ChartEmaPeriod,
    enabled: boolean,
  ];
}>();
const selectedIndicators = computed(() => props.selectedIndicators ?? []);
const chartTitle = computed(
  () => `OHLC · ${props.timeframe}`,
);

function toggleIndicator(period: ChartEmaPeriod, value: unknown): void {
  emit("toggle-indicator", props.timeframe, period, value === true);
}

function scheduleChartDataUpdate(): void {
  if (!chart.value || !chartEnabled.value || chartUpdateFrame !== null) return;
  chartUpdateFrame = window.requestAnimationFrame(() => {
    chartUpdateFrame = null;
    flushChartDataUpdate();
  });
}

function flushChartDataUpdate(): void {
  if (!chart.value || !chartEnabled.value) return;
  const source = store.chartBars[props.timeframe] ?? [];
  const cursor = store.cursor;
  const sourceWasExtended =
    chartDataSource !== null &&
    source !== chartDataSource &&
    isAppendOnlyExtension(chartDataSource, source);
  const rebuild =
    (chartDataSource !== source && !sourceWasExtended) ||
    cursor < lastRenderedCursor ||
    lastRenderedCursor === Number.NEGATIVE_INFINITY;

  if (rebuild) {
    nextSourceIndex = upperBoundCompletedAtIndex(source, cursor);
    windowBars = source
      .slice(
        Math.max(0, nextSourceIndex - MAX_RETAINED_CHART_BARS),
        nextSourceIndex,
      )
      .map(({ bar }) => bar);
    for (const series of registeredSeries.values()) {
      series.setData(windowBars);
    }
  } else {
    const targetSourceIndex = upperBoundCompletedAtIndex(source, cursor);
    const maxBarsPerFrame = Math.max(
      1,
      Math.floor(
        MAX_SERIES_UPDATES_PER_FRAME /
          Math.max(1, registeredSeries.size),
      ),
    );
    const endSourceIndex = Math.min(
      targetSourceIndex,
      nextSourceIndex + maxBarsPerFrame,
    );
    const additions = source
      .slice(nextSourceIndex, endSourceIndex)
      .map(({ bar }) => bar);
    nextSourceIndex = endSourceIndex;
    if (additions.length > 0) {
      windowBars = [...windowBars, ...additions].slice(
        -MAX_RETAINED_CHART_BARS,
      );
      for (const series of registeredSeries.values()) {
        series.appendMany(additions, {
          maxDataPoints: MAX_RETAINED_CHART_BARS,
          followLatest: props.followLatest,
        });
      }
    }
    if (nextSourceIndex < targetSourceIndex) scheduleChartDataUpdate();
  }

  chartDataSource = source;
  lastRenderedCursor = cursor;
}

function upperBoundCompletedAtIndex(
  bars: readonly AggregatedOhlcvBar[],
  cursor: number,
): number {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (bars[middle]!.completedAtIndex <= cursor) low = middle + 1;
    else high = middle;
  }
  return low;
}

function isAppendOnlyExtension(
  previous: readonly AggregatedOhlcvBar[],
  next: readonly AggregatedOhlcvBar[],
): boolean {
  if (next.length < previous.length) return false;
  if (previous.length === 0) return true;
  return (
    next[0] === previous[0] &&
    next[previous.length - 1] === previous[previous.length - 1]
  );
}

function refreshIndicatorValues(): readonly IndicatorValuePoint[] {
  const source = store.chartBars[props.timeframe] ?? [];
  const barsChanged = indicatorBarSource !== source;
  let barsWereReset = false;
  if (barsChanged) {
    const sourceWasExtended =
      indicatorBarSource !== null &&
      isAppendOnlyExtension(indicatorBarSource, source);
    const firstNewBar = sourceWasExtended ? indexedIndicatorBarCount : 0;
    if (!sourceWasExtended) {
      timeByCompletedIndex.clear();
      indexedIndicatorBarCount = 0;
      barsWereReset = true;
    }
    for (let index = firstNewBar; index < source.length; index++) {
      const { completedAtIndex, bar } = source[index]!;
      timeByCompletedIndex.set(completedAtIndex, bar.time);
    }
    indexedIndicatorBarCount = source.length;
    indicatorBarSource = source;
  }

  const points = store.indicatorPoints;
  const canAppend =
    !barsWereReset &&
    points === indexedIndicatorPoints &&
    points.length >= indexedIndicatorPointCount;
  const firstNewPoint = canAppend ? indexedIndicatorPointCount : 0;
  if (!canAppend) {
    for (const values of indicatorValuesBySeries.values()) values.clear();
  }

  for (let index = firstNewPoint; index < points.length; index++) {
    const point = points[index]!;
    if (point.timeframe !== props.timeframe) continue;
    if (!isChartEmaSelected(point.name, selectedIndicators.value)) continue;
    const time = timeByCompletedIndex.get(point.completedAtIndex);
    if (time === undefined) continue;

    const key = seriesKey(point.name, point.timeframe);
    let values = indicatorValuesBySeries.get(key);
    if (!values) {
      values = new Map();
      indicatorValuesBySeries.set(key, values);
    }
    values.set(time, point.value);
  }

  indexedIndicatorPoints = points;
  indexedIndicatorPointCount = points.length;
  return firstNewPoint === 0 ? points : points.slice(firstNewPoint);
}

function addIndicatorSeries(points: readonly IndicatorValuePoint[]): void {
  const instance = chart.value;
  if (!instance) return;
  const descriptors = new Map<string, { name: string; timeframe: string }>();
  for (const point of points) {
    if (point.timeframe !== props.timeframe) continue;
    if (!isChartEmaSelected(point.name, selectedIndicators.value)) continue;
    const key = seriesKey(point.name, point.timeframe);
    descriptors.set(key, { name: point.name, timeframe: point.timeframe });
  }

  for (const [key, descriptor] of descriptors) {
    if (registeredSeries.has(key)) continue;
    const visual = store.indicatorVisuals.find(
      (entry) =>
        entry.name === descriptor.name &&
        entry.timeframe === descriptor.timeframe,
    )?.visual;
    const definition = createIndicatorSeries(
      descriptor.name,
      descriptor.timeframe,
      visual,
      getIndicatorValues(descriptor.name, descriptor.timeframe),
    );
    const series = instance.api.addSeries(definition);
    registeredSeries.set(key, series);
    series.setData(windowBars);
  }
}

function getIndicatorValues(
  name: string,
  timeframe: string,
): Map<number, number | null> {
  const key = seriesKey(name, timeframe);
  let values = indicatorValuesBySeries.get(key);
  if (!values) {
    values = new Map();
    indicatorValuesBySeries.set(key, values);
  }
  return values;
}

function seriesKey(name: string, timeframe: string): string {
  return chartIndicatorSeriesId(name, timeframe);
}

function themeColor(token: string, fallback: string): string {
  return (
    getComputedStyle(document.documentElement)
      .getPropertyValue(`--color-${token}`)
      .trim() || fallback
  );
}

function colorFor(value: string): string {
  if (value === "ema-55" || value === "starter-ema-55") {
    return themeColor("fast", "#3987e5");
  }
  if (value === "ema-200" || value === "starter-ema-200") {
    return themeColor("slow", "#c98500");
  }
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

function createIndicatorSeries(
  name: string,
  timeframe: string,
  visual: BacktestIndicatorVisual | undefined,
  valueByTime: ReadonlyMap<number, number | null>,
): AnySeriesDefinition {
  const color = visual?.color ?? colorFor(name);
  const kind = visual?.kind ?? "line";
  const label = `${name} · ${timeframe}`;
  const series: SeriesDefinition<
    OhlcvBar,
    IndicatorPoint,
    IndicatorParams,
    IndicatorTooltip
  > = {
    id: seriesKey(name, timeframe),
    label,
    color,
    layer: visual?.layer ?? "foreground",
    priceTagColor: visual?.priceTagColor ?? color,
    params: { lineWidth: visual?.lineWidth ?? 2 },
    compute(data): IndicatorPoint[] {
      return data.map(({ time }) => ({
        time,
        value: valueByTime.get(time) ?? null,
      }));
    },
    updateIncremental(
      data,
      values,
      isNewBar,
    ): void {
      const bar = data[data.length - 1];
      if (!bar) return;
      const point = {
        time: bar.time,
        value: valueByTime.get(bar.time) ?? null,
      };
      if (isNewBar || values.length === 0) values.push(point);
      else values[values.length - 1] = point;
    },
    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
      params: IndicatorParams,
      priceMin: number,
      priceMax: number,
    ): void {
      const start = Math.max(0, engine.viewStart);
      const end = Math.min(engine.viewEnd, values.length);
      if (end <= start) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = params.lineWidth;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      let started = false;
      let previousY = 0;
      for (let index = start; index < end; index++) {
        const point = values[index];
        if (!point || point.value === null) {
          started = false;
          continue;
        }
        const x = Math.round(engine.utils.xOf(index)) + 0.5;
        const y = engine.utils.yOf(point.value, pane, priceMin, priceMax);
        if (kind === "dots") {
          const radius = Math.max(2, params.lineWidth + 1);
          ctx.moveTo(x + radius, y);
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          continue;
        }
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else if (kind === "step") {
          ctx.lineTo(x, previousY);
          ctx.lineTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
        previousY = y;
      }
      if (kind === "dots") ctx.fill();
      else ctx.stroke();
      ctx.restore();
    },
    tooltipRow(values, index): IndicatorTooltip | null {
      const point = values[index];
      if (!point || point.value === null) return null;
      return { label, value: point.value.toFixed(4), color };
    },
    priceTags(
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
    ): readonly PriceTag[] {
      for (let index = values.length - 1; index >= 0; index--) {
        const value = values[index]?.value;
        if (value !== null && value !== undefined) {
          return [
            {
              value,
              color: visual?.priceTagColor ?? color,
              label,
            },
          ];
        }
      }
      return [];
    },
    valueRange(
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
      start: number,
      end: number,
    ) {
      let lo = Infinity;
      let hi = -Infinity;
      const from = Math.max(0, start);
      const to = Math.min(values.length, end);
      for (let index = from; index < to; index++) {
        const value = values[index]?.value;
        if (value === null || value === undefined) continue;
        lo = Math.min(lo, value);
        hi = Math.max(hi, value);
      }
      if (lo === Infinity) return { lo: 0, hi: 1 };
      return { lo, hi };
    },
    legend(_data, values, index): readonly IndicatorTooltip[] {
      const point = values[index];
      if (!point || point.value === null) return [];
      return [{ label, value: point.value.toFixed(4), color }];
    },
  };
  return series as AnySeriesDefinition;
}

onMounted(() => {
  if (!chartEl.value) return;
  const instance = createChart(chartEl.value);
  const colors = {
    background: themeColor("surface", "#0e101a"),
    floating: themeColor("floating", "rgb(24 27 39 / 0.92)"),
    border: themeColor("border", "rgb(255 255 255 / 0.09)"),
    text: themeColor("text", "#f4f6fc"),
    muted: themeColor("muted", "#9fa4b3"),
    fast: themeColor("fast", "#3987e5"),
    slow: themeColor("slow", "#c98500"),
    up: themeColor("up", "#26a69a"),
    down: themeColor("down", "#ef5350"),
  };
  instance.api.applyOptions({
    legend: chartTitle.value,
    barWidth: 8,
    colors: {
      bg: colors.background,
      bg2: colors.background,
      bg3: colors.floating,
      grid: colors.border,
      gridAlt: colors.border,
      text: colors.text,
      textDim: colors.muted,
      bull: colors.up,
      bear: colors.down,
      bullDim: `color-mix(in srgb, ${colors.up} 15%, transparent)`,
      bearDim: `color-mix(in srgb, ${colors.down} 15%, transparent)`,
      line: colors.fast,
      area1: `color-mix(in srgb, ${colors.fast} 28%, transparent)`,
      area2: "transparent",
      ma: colors.slow,
      bb: colors.fast,
      bbFill: `color-mix(in srgb, ${colors.fast} 5%, transparent)`,
      cross: `color-mix(in srgb, ${colors.muted} 25%, transparent)`,
      crossPt: colors.fast,
      vol: `color-mix(in srgb, ${colors.muted} 25%, transparent)`,
      volBull: `color-mix(in srgb, ${colors.up} 30%, transparent)`,
      volBear: `color-mix(in srgb, ${colors.down} 30%, transparent)`,
      accent: colors.fast,
    },
  });
  const ohlc = createChartSeries().find(({ id }) =>
    id.startsWith("ohlc-"),
  )?.definition;
  if (ohlc) {
    const definition = {
      ...ohlc,
      id: `ohlc-${props.timeframe}`,
      label: `OHLC · ${props.timeframe}`,
      priceTagColor: colors.fast,
      params: {
        ...((ohlc.params ?? {}) as Record<string, unknown>),
        bullColor: colors.up,
        bearColor: colors.down,
      },
    } as AnySeriesDefinition;
    registeredSeries.set(
      definition.id,
      instance.api.addSeries(definition),
    );
  }
  chart.value = instance;
  addIndicatorSeries(refreshIndicatorValues());
  scheduleChartDataUpdate();
  chartResizeObserver = new ResizeObserver(() => {
    if (chart.value === instance) instance.core.resize();
  });
  chartResizeObserver.observe(chartEl.value);
});

watch(
  [() => store.chartBars, () => store.indicatorPointsVersion],
  () => {
    if (!chartEnabled.value) return;
    addIndicatorSeries(refreshIndicatorValues());
    scheduleChartDataUpdate();
  },
);

watch(
  () => store.cursor,
  () => {
    if (!chartEnabled.value) return;
    scheduleChartDataUpdate();
  },
);

watch(chartEnabled, (enabled) => {
  const instance = chart.value;
  if (!instance) return;
  if (!enabled) {
    if (chartUpdateFrame !== null) {
      window.cancelAnimationFrame(chartUpdateFrame);
      chartUpdateFrame = null;
    }
    instance.core.pauseLoop();
    return;
  }

  void nextTick(() => {
    if (chart.value !== instance || !chartEnabled.value) return;
    addIndicatorSeries(refreshIndicatorValues());
    scheduleChartDataUpdate();
    instance.core.resize();
    instance.core.startLoop();
  });
});

watch(
  [() => store.cursor, () => chartTitle.value],
  () => {
    chart.value?.api.applyOptions({
      legend: chartTitle.value,
    });
  },
);

watch(
  selectedIndicators,
  () => {
    for (const values of indicatorValuesBySeries.values()) values.clear();
    indexedIndicatorPoints = [];
    indexedIndicatorPointCount = 0;
    addIndicatorSeries(refreshIndicatorValues());
    scheduleChartDataUpdate();
  },
  { deep: true },
);

onBeforeUnmount(() => {
  chartResizeObserver?.disconnect();
  chartResizeObserver = null;
  if (chartUpdateFrame !== null) {
    window.cancelAnimationFrame(chartUpdateFrame);
    chartUpdateFrame = null;
  }
  chart.value?.api.destroy();
  chart.value = null;
  registeredSeries.clear();
  indicatorValuesBySeries.clear();
  timeByCompletedIndex.clear();
  indexedIndicatorPoints = [];
  indexedIndicatorPointCount = 0;
  indicatorBarSource = null;
  indexedIndicatorBarCount = 0;
  windowBars = [];
  chartDataSource = null;
  lastRenderedCursor = Number.NEGATIVE_INFINITY;
  nextSourceIndex = 0;
});
</script>

<template>
  <UCard
    class="timeframe-chart-card"
    variant="subtle"
    :ui="{
      root: 'h-full min-h-[220px] overflow-hidden',
      header: 'chart-card-header',
      body: 'chart-card-body',
    }"
  >
    <template #header>
      <div class="chart-heading">
        <strong>{{ store.symbol ?? "Backtest" }}</strong>
        <UBadge color="neutral" variant="soft" size="xs">
          {{ timeframe }}
        </UBadge>
        <UButton
          type="button"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-chart-no-axes-combined"
          :loading="indicatorBusy"
          :disabled="indicatorDisabled"
          :aria-label="`Chart indicators for ${timeframe}`"
          :title="`Configure ${timeframe} indicators`"
          class="chart-indicators-button"
          @click="indicatorsOpen = true"
        >
          Indicators
        </UButton>
        <USwitch
          v-model="chartEnabled"
          size="xs"
          color="neutral"
          :aria-label="`Render ${timeframe} chart`"
          class="chart-visibility-switch"
        />
        <UButton
          type="button"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          square
          :disabled="removeDisabled"
          :aria-label="`Remove ${timeframe} timeframe`"
          :title="`Remove ${timeframe} timeframe`"
          class="chart-remove-button"
          @click="emit('remove', timeframe)"
        />
      </div>
    </template>
    <UModal
      v-model:open="indicatorsOpen"
      :title="`Indicators · ${timeframe}`"
      description="Choose which indicators are calculated and drawn on this timeframe."
      :dismissible="!indicatorBusy"
      :ui="{
        content: 'border border-border bg-background',
        header: 'border-b border-border',
        body: 'space-y-3',
      }"
    >
      <template #body>
        <p class="indicator-modal-hint">
          Applies automatically. If you have already advanced, it recalculates up to the
          same candle to preserve your position and show the indicator.
        </p>
        <UAlert
          v-if="indicatorError"
          color="error"
          variant="subtle"
          title="Could not apply indicator"
          :description="indicatorError"
        />
        <UCheckbox
          v-for="period in CHART_EMA_PERIODS"
          :key="period"
          variant="card"
          color="primary"
          :label="`EMA ${period}`"
          :description="`Exponential moving average of ${period} candles.`"
          :model-value="selectedIndicators.includes(period)"
          :disabled="indicatorDisabled || indicatorBusy"
          @update:model-value="(value) => toggleIndicator(period, value)"
        />
        <div v-if="indicatorBusy" class="indicator-applying" role="status">
          <UIcon
            name="i-lucide-loader-circle"
            class="indicator-applying-icon"
            aria-hidden="true"
          />
          Applying and recalculating candles…
        </div>
      </template>
    </UModal>
    <div
      ref="chartEl"
      v-show="chartEnabled"
      class="backtest-chart"
    ></div>
  </UCard>
</template>

<style scoped>
.timeframe-chart-card {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 220px;
  overflow: hidden;
  border: 1px solid rgb(255 255 255 / 0.12);
  border-radius: 12px;
  box-shadow: 0 40px 120px -50px rgb(0 0 0 / 0.9);
}

:deep([data-slot="header"]) {
  flex: 0 0 auto;
}

:deep(.chart-card-header) {
  min-height: 0;
  padding: 1px 10px;
}

:deep(.chart-card-body) {
  display: flex;
  flex: 1 1 0%;
  min-width: 0;
  min-height: 0;
  height: auto;
  overflow: hidden;
  padding: 0;
}

.backtest-chart {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
}

.chart-heading {
  display: flex;
  align-items: center;
  width: 100%;
  gap: 8px;
  color: var(--color-text);
  font-size: 0.75rem;
}

.chart-visibility-switch {
  flex: 0 0 auto;
  margin-left: auto;
}

.chart-indicators-button {
  flex: 0 0 auto;
}

.indicator-modal-hint {
  margin: 0;
  color: var(--color-muted);
  font-size: 0.75rem;
  line-height: 1.4;
}

.indicator-applying {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--color-muted);
  font-size: 0.75rem;
}

.indicator-applying-icon {
  animation: indicator-spin 1s linear infinite;
}

@keyframes indicator-spin {
  to {
    transform: rotate(360deg);
  }
}

.chart-remove-button {
  flex: 0 0 auto;
}

.chart-heading span {
  color: var(--color-muted);
}
</style>
