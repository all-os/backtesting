type NullableNumber = number | null;

interface RSIConfig {
  period: number;
  overboughtLevel: number;
  oversoldLevel: number;
}

const DEFAULT_CONFIG: Readonly<RSIConfig> = Object.freeze({
  period: 14,
  overboughtLevel: 70,
  oversoldLevel: 30,
});

export const definition = Object.freeze({
  id: "rsi",
  version: "1.0.0",
  parameters: DEFAULT_CONFIG,
  outputNullability: Object.freeze({ rsi: true }),
  visualAllowsNull: true,
});

const PERIOD_MIN = 2;
const PERIOD_MAX = 500;
const LEVEL_MIN = 0;
const LEVEL_MAX = 100;

const RSI_PANE_ID = "rsi_pane";
const RSI_LINE_ID = "rsi_line";
const RSI_OVERBOUGHT_LINE_ID = "overbought_line";
const RSI_OVERSOLD_LINE_ID = "oversold_line";

const RSI_LINE_COLOR = "#FF0000";
const RSI_OVERBOUGHT_COLOR = "#F23645";
const RSI_OVERSOLD_COLOR = "#089981";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateConfig(config: RSIConfig): void {
  if (
    !Number.isInteger(config.period) ||
    config.period < PERIOD_MIN ||
    config.period > PERIOD_MAX
  ) {
    throw new RangeError(
      `period must be an integer between ${PERIOD_MIN} and ${PERIOD_MAX} (inclusive).`,
    );
  }

  if (
    !isFiniteNumber(config.overboughtLevel) ||
    config.overboughtLevel < LEVEL_MIN ||
    config.overboughtLevel > LEVEL_MAX
  ) {
    throw new RangeError(
      `overboughtLevel must be a finite number between ${LEVEL_MIN} and ${LEVEL_MAX} (inclusive).`,
    );
  }

  if (
    !isFiniteNumber(config.oversoldLevel) ||
    config.oversoldLevel < LEVEL_MIN ||
    config.oversoldLevel > LEVEL_MAX
  ) {
    throw new RangeError(
      `oversoldLevel must be a finite number between ${LEVEL_MIN} and ${LEVEL_MAX} (inclusive).`,
    );
  }
}

function rsiValue(averageGain: number, averageLoss: number): number | null {
  if (!Number.isFinite(averageGain) || !Number.isFinite(averageLoss)) {
    return null;
  }

  const total = averageGain + averageLoss;
  if (total > 0) {
    if (Number.isFinite(total)) {
      const value = (100 * averageGain) / total;
      if (Number.isFinite(value)) {
        return value;
      }
      const scaled = 100 * (averageGain / total);
      if (Number.isFinite(scaled)) {
        return scaled;
      }
      return null;
    }

    // The sum overflowed while both averages remain finite. Scale both terms
    // by the larger average to keep the ratio finite and inside [0, 100].
    const maximum = Math.max(averageGain, averageLoss);
    if (maximum > 0 && Number.isFinite(maximum)) {
      const scaledTotal =
        averageGain / maximum + averageLoss / maximum;
      if (scaledTotal > 0) {
        const value = 100 * ((averageGain / maximum) / scaledTotal);
        if (Number.isFinite(value)) {
          return value;
        }
      }
    }
    return null;
  }

  // AG = AL = 0 (flat market) is defined as the neutral value 50.
  return 50;
}

function computeRSI(
  closes: readonly NullableNumber[],
  period: number,
): NullableNumber[] {
  const n = closes.length;
  const rsi = new Array<NullableNumber>(n).fill(null);

  let previousClose: number | null = null;
  let seeded = false;
  let count = 0;
  let sumGain = 0;
  let sumLoss = 0;
  let averageGain = 0;
  let averageLoss = 0;

  const resetSegment = (): void => {
    previousClose = null;
    seeded = false;
    count = 0;
    sumGain = 0;
    sumLoss = 0;
    averageGain = 0;
    averageLoss = 0;
  };

  for (let i = 0; i < n; i += 1) {
    const close = closes[i];
    if (!isFiniteNumber(close)) {
      resetSegment();
      continue;
    }

    if (previousClose === null) {
      previousClose = close;
      seeded = false;
      count = 0;
      sumGain = 0;
      sumLoss = 0;
      averageGain = 0;
      averageLoss = 0;
      continue;
    }

    const delta = close - previousClose;
    if (!Number.isFinite(delta)) {
      resetSegment();
      continue;
    }

    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    if (!Number.isFinite(gain) || !Number.isFinite(loss)) {
      resetSegment();
      continue;
    }
    previousClose = close;

    if (!seeded) {
      sumGain += gain;
      sumLoss += loss;
      count += 1;
      if (!Number.isFinite(sumGain) || !Number.isFinite(sumLoss)) {
        resetSegment();
        continue;
      }

      if (count === period) {
        const nextAverageGain = sumGain / period;
        const nextAverageLoss = sumLoss / period;
        if (
          !Number.isFinite(nextAverageGain) ||
          !Number.isFinite(nextAverageLoss)
        ) {
          resetSegment();
          continue;
        }

        averageGain = nextAverageGain;
        averageLoss = nextAverageLoss;
        seeded = true;
        const value = rsiValue(averageGain, averageLoss);
        if (value === null) {
          resetSegment();
          continue;
        }
        rsi[i] = value;
      }
      continue;
    }

    const nextAverageGain =
      (averageGain * (period - 1) + gain) / period;
    const nextAverageLoss =
      (averageLoss * (period - 1) + loss) / period;
    if (
      !Number.isFinite(nextAverageGain) ||
      !Number.isFinite(nextAverageLoss)
    ) {
      resetSegment();
      continue;
    }

    averageGain = nextAverageGain;
    averageLoss = nextAverageLoss;
    const value = rsiValue(averageGain, averageLoss);
    if (value === null) {
      resetSegment();
      continue;
    }
    rsi[i] = value;
  }

  return rsi;
}

export function run({ ChartGenerator, ohlcvData }) {
  const config = DEFAULT_CONFIG;
  validateConfig(config);

  const closes: readonly NullableNumber[] = ohlcvData.map((bar) => bar.close);
  const timeline: readonly number[] = ohlcvData.map((bar) => bar.time);
  const rsi = computeRSI(closes, config.period);
  const values: NullableNumber[] = rsi.map((value) =>
    isFiniteNumber(value) ? value : null,
  );

  const generator = new ChartGenerator();
  const chart = generator.createChart({
    id: RSI_PANE_ID,
    title: `RSI (${config.period})`,
    timeline,
  });

  if (timeline.length > 0) {
    chart.priceLine(config.overboughtLevel, {
      id: RSI_OVERBOUGHT_LINE_ID,
      color: RSI_OVERBOUGHT_COLOR,
      layer: "background",
      lineWidth: 1,
      lineStyle: "dashed",
      axisLabel: false,
    });
    chart.priceLine(config.oversoldLevel, {
      id: RSI_OVERSOLD_LINE_ID,
      color: RSI_OVERSOLD_COLOR,
      layer: "background",
      lineWidth: 1,
      lineStyle: "dashed",
      axisLabel: false,
    });
  }

  chart.line(values, {
    id: RSI_LINE_ID,
    color: RSI_LINE_COLOR,
    lineWidth: 2,
    layer: "foreground",
  });

  return {
    schemaVersion: 1,
    outputs: {
      rsi: {
        kind: "series",
        values,
      },
    },
    visual: generator.build(),
  };
}
