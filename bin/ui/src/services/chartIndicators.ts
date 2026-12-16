export const CHART_INDICATOR_START =
  "  // BACKTEST_CHART_INDICATORS_START";
export const CHART_INDICATOR_END =
  "  // BACKTEST_CHART_INDICATORS_END";

export const CHART_EMA_PERIODS = [55, 200] as const;

export type ChartEmaPeriod = (typeof CHART_EMA_PERIODS)[number];

const CHART_EMA_NAMES: Record<string, ChartEmaPeriod> = {
  "EMA 55": 55,
  "EMA 200": 200,
  "ema-55": 55,
  "ema-200": 200,
  "starter-ema-55": 55,
  "starter-ema-200": 200,
};

export interface ChartIndicatorSelection {
  timeframe: string;
  period: ChartEmaPeriod;
}

export function chartIndicatorSeriesId(name: string, timeframe: string): string {
  const encode = (value: string) =>
    Array.from(value, (character) =>
      character.codePointAt(0)!.toString(16),
    ).join("_");

  return `user-${encode(name)}-${encode(timeframe)}`;
}

export function isChartEmaSelected(
  name: string,
  selectedPeriods: readonly ChartEmaPeriod[],
): boolean {
  const period = CHART_EMA_NAMES[name];
  if (period === undefined) return true;

  return selectedPeriods.includes(period);
}

export function readChartIndicatorSelections(
  source: string,
): ChartIndicatorSelection[] {
  const section = managedSection(source);
  const selections: ChartIndicatorSelection[] = [];
  const expression =
    /name:\s*"EMA (55|200)"\s*,\s*timeframe:\s*"([^"]+)"/g;

  for (const match of section.matchAll(expression)) {
    selections.push({
      period: Number(match[1]) as ChartEmaPeriod,
      timeframe: match[2]!,
    });
  }

  return uniqueSelections(selections);
}

export function updateChartIndicatorSelections(
  source: string,
  selections: readonly ChartIndicatorSelection[],
): string {
  const unique = uniqueSelections(selections);
  const sourceWithManagedSection = ensureManagedSection(source, unique.length > 0);
  const range = managedSectionRange(sourceWithManagedSection);
  if (!range) return sourceWithManagedSection;

  const content = unique
    .sort(
      (left, right) =>
        left.timeframe.localeCompare(right.timeframe) ||
        left.period - right.period,
    )
    .map(createEmaSource)
    .join("\n");

  return `${sourceWithManagedSection.slice(0, range.contentStart)}${content}${content ? "\n" : ""}${sourceWithManagedSection.slice(range.contentEnd)}`;
}

function createEmaSource({
  timeframe,
  period,
}: ChartIndicatorSelection): string {
  const color = period === 55 ? "#f59e0b" : "#38bdf8";
  return `  {
    name: "EMA ${period}",
    timeframe: ${JSON.stringify(timeframe)},
    visual: { kind: "line", color: ${JSON.stringify(color)}, lineWidth: 2 },
    update(bar, previousState) {
      const previous =
        typeof previousState === "number" && Number.isFinite(previousState)
          ? previousState
          : null;
      const alpha = 2 / (${period} + 1);
      const value =
        previous === null
          ? bar.close
          : alpha * bar.close + (1 - alpha) * previous;

      return { value, state: value };
    },
  },`;
}

function managedSection(source: string): string {
  const range = managedSectionRange(source);
  return range ? source.slice(range.contentStart, range.contentEnd) : "";
}

function managedSectionRange(source: string) {
  const start = source.indexOf(CHART_INDICATOR_START);
  const end = source.indexOf(CHART_INDICATOR_END, start + CHART_INDICATOR_START.length);
  if (start < 0 && end < 0) return null;
  if (start < 0 || end < 0) {
    throw new Error(
      "indicators.ts no contiene la sección administrada por el selector de gráficos.",
    );
  }

  const contentStart = source.indexOf("\n", start);
  if (contentStart < 0 || contentStart > end) {
    throw new Error("La sección de indicadores del gráfico está dañada.");
  }

  return { contentStart: contentStart + 1, contentEnd: end };
}

function ensureManagedSection(source: string, required: boolean): string {
  if (managedSectionRange(source) || !required) return source;

  const emptyFactory =
    /export function createIndicators\(\)\s*:\s*BacktestIndicatorCalculator\[\]\s*\{\s*return\s*\[\]\s*;\s*\}/;
  if (!emptyFactory.test(source)) {
    throw new Error(
      "Para usar el selector, indicators.ts debe conservar createIndicators() vacío o la sección administrada.",
    );
  }

  return source.replace(
    emptyFactory,
    `const chartIndicators: BacktestIndicatorCalculator[] = [
  // BACKTEST_CHART_INDICATORS_START
  // BACKTEST_CHART_INDICATORS_END
];

export function createIndicators(): BacktestIndicatorCalculator[] {
  return chartIndicators;
}`,
  );
}

function uniqueSelections(
  selections: readonly ChartIndicatorSelection[],
): ChartIndicatorSelection[] {
  const byKey = new Map<string, ChartIndicatorSelection>();
  for (const selection of selections) {
    if (
      !CHART_EMA_PERIODS.includes(selection.period) ||
      !selection.timeframe.trim()
    ) {
      continue;
    }
    byKey.set(`${selection.timeframe}\0${selection.period}`, selection);
  }
  return [...byKey.values()];
}
