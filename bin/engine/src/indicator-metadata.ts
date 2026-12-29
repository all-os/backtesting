import type { IndicatorMetadata, Timeframe } from "./types.ts";

// Keep engine-side metadata separate from indicator contract modules.
export const INDICATOR_METADATA: Partial<Record<Timeframe, Record<string, IndicatorMetadata>>> = {
  "30m": {
    rsi: {
      id: "rsi",
      version: "1.0.0",
      parameters: {
        period: 14,
        overboughtLevel: 70,
        oversoldLevel: 30,
      },
      outputNullability: { rsi: true },
      visualAllowsNull: true,
    },
  },
  "1h": {
    rsi: {
      id: "rsi",
      version: "1.0.0",
      parameters: {
        period: 14,
        overboughtLevel: 70,
        oversoldLevel: 30,
      },
      outputNullability: { rsi: true },
      visualAllowsNull: true,
    },
  },
};
