export type EditorPresetId = "example" | "empty";

export interface EditorPreset {
  id: EditorPresetId;
  label: string;
  description: string;
  indicators: string;
  strategy: string;
  /** null keeps the timeframe configuration currently in the draft. */
  timeframes: number[] | null;
}

export const EDITOR_PRESETS: Record<EditorPresetId, EditorPreset> = {
  example: {
    id: "example",
    label: "Example",
    description:
      "RSI 14 on 30m; buy at RSI ≤ 30 with a -1% stop-loss and close at +1%. Enables up to 4 pyramid entries (extra entries require add orders). Adds 30m without removing existing timeframes.",
    timeframes: [30],
    indicators: `interface RsiState {
  previousClose: number | null;
  averageGain: number | null;
  averageLoss: number | null;
  seedGain: number;
  seedLoss: number;
  seedCount: number;
}

const RSI_PERIOD = 14;

function isRsiState(value: unknown): value is RsiState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    (state.previousClose === null || typeof state.previousClose === "number") &&
    (state.averageGain === null || typeof state.averageGain === "number") &&
    (state.averageLoss === null || typeof state.averageLoss === "number") &&
    typeof state.seedGain === "number" &&
    typeof state.seedLoss === "number" &&
    typeof state.seedCount === "number"
  );
}

function calculateRsi(averageGain: number, averageLoss: number): number {
  if (averageGain === 0 && averageLoss === 0) return 50;
  if (averageLoss === 0) return 100;
  if (averageGain === 0) return 0;
  const relativeStrength = averageGain / averageLoss;
  return 100 - 100 / (1 + relativeStrength);
}

export function createIndicators(): BacktestIndicatorCalculator[] {
  return [
    {
      // Helper value used by the strategy to track its +1% take-profit.
      name: "Price 1m",
      timeframe: "1m",
      update: (bar) => ({ value: bar.close, state: null }),
    },
    {
      name: "RSI 14",
      timeframe: "30m",
      visual: {
        kind: "line",
        color: "#a855f7",
        lineWidth: 2,
        paneId: "rsi",
      },
      update(bar, previousState) {
        const previous: RsiState = isRsiState(previousState)
          ? previousState
          : {
              previousClose: null,
              averageGain: null,
              averageLoss: null,
              seedGain: 0,
              seedLoss: 0,
              seedCount: 0,
            };

        if (previous.previousClose === null) {
          return {
            value: null,
            state: { ...previous, previousClose: bar.close },
          };
        }

        const change = bar.close - previous.previousClose;
        const gain = Math.max(change, 0);
        const loss = Math.max(-change, 0);

        if (previous.averageGain === null || previous.averageLoss === null) {
          const seedCount = previous.seedCount + 1;
          const seedGain = previous.seedGain + gain;
          const seedLoss = previous.seedLoss + loss;
          const nextState: RsiState = {
            previousClose: bar.close,
            averageGain: null,
            averageLoss: null,
            seedGain,
            seedLoss,
            seedCount,
          };

          if (seedCount < RSI_PERIOD) return { value: null, state: nextState };

          const averageGain = seedGain / RSI_PERIOD;
          const averageLoss = seedLoss / RSI_PERIOD;
          return {
            value: calculateRsi(averageGain, averageLoss),
            state: { ...nextState, averageGain, averageLoss },
          };
        }

        const averageGain =
          (previous.averageGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
        const averageLoss =
          (previous.averageLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
        const value = calculateRsi(averageGain, averageLoss);

        return {
          value,
          state: {
            ...previous,
            previousClose: bar.close,
            averageGain,
            averageLoss,
          },
          markers:
            value <= 30
              ? [{
                  position: "belowBar",
                  shape: "arrowUp",
                  color: "#22c55e",
                  label: "RSI ≤ 30",
                }]
              : [],
        };
      },
    },
  ];
}
`,
    strategy: `const RSI_TIMEFRAME = "30m";
const RSI_BUY_LEVEL = 30;
const TAKE_PROFIT_PERCENT = 1;
const STOP_LOSS_PERCENT = -1;

export function createStrategy(): BacktestStrategy {
  let armed = true;

  return {
    execution: {
      pyramiding: {
        enabled: true,
        maxEntries: 4,
        entryCashFraction: 0.25,
      },
    },

    update(values, context) {
      const priceValue = values.find(
        (value) => value.name === "Price 1m" && value.timeframe === "1m",
      );
      const price = priceValue?.value ?? null;
      const position = context.portfolio.long;

      if (
        position.quantity > 0 &&
        position.averageEntryPrice !== null &&
        priceValue &&
        price !== null &&
        price >= position.averageEntryPrice * (1 + TAKE_PROFIT_PERCENT / 100)
      ) {
        const averageEntry = position.averageEntryPrice;
        const target = averageEntry * (1 + TAKE_PROFIT_PERCENT / 100);

        return [{
          kind: "order",
          id: \`tp1-\${priceValue.completedAtIndex}\`,
          strategy: "RSI 30 + TP1 1%",
          positionSide: "long",
          action: "close",
          type: "market",
          timeframe: "1m",
          completedAtIndex: priceValue.completedAtIndex,
          fastValue: averageEntry,
          slowValue: target,
        }];
      }

      const rsi = values.find(
        (value) => value.name === "RSI 14" && value.timeframe === RSI_TIMEFRAME,
      );
      if (!rsi || rsi.value === null) return [];

      if (rsi.value > RSI_BUY_LEVEL) {
        armed = true;
        return [];
      }
      if (!armed || price === null) return [];

      armed = false;
      return [{
        kind: "order",
        id: \`rsi-30-\${rsi.completedAtIndex}\`,
        strategy: "RSI 30 + TP1 1%",
        positionSide: "long",
        action: position.quantity > 0 ? "add" : "open",
        type: "market",
        timeframe: RSI_TIMEFRAME,
        completedAtIndex: rsi.completedAtIndex,
        stopLossPercent: STOP_LOSS_PERCENT,
        cashFraction: 0.25,
        fastValue: rsi.value,
        slowValue: RSI_BUY_LEVEL,
      }];
    },

    applyOldState(state) {
      if (typeof state !== "object" || state === null) {
        armed = true;
        return;
      }

      const saved = state as Record<string, unknown>;
      armed = typeof saved.armed === "boolean" ? saved.armed : true;
    },

    getOldState() {
      return { armed };
    },
  };
}
`,
  },
  empty: {
    id: "empty",
    label: "Emtpy",
    description: "Blank indicators and strategy; keeps the current timeframes.",
    timeframes: null,
    indicators: `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
}
`,
    strategy: `export function createStrategy(): BacktestStrategy {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}
`,
  },
};

export const EDITOR_PRESET_OPTIONS = Object.values(EDITOR_PRESETS).map(
  ({ id, label, description }) => ({ label, value: id, description }),
);
