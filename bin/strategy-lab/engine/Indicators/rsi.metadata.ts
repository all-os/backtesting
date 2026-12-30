import type { IndicatorMetadata } from "../src/types.ts";

export const definition: IndicatorMetadata = Object.freeze({
  id: "rsi",
  version: "1.0.0",
  parameters: Object.freeze({
    period: 14,
    overboughtLevel: 70,
    oversoldLevel: 30,
  }),
  outputNullability: Object.freeze({ rsi: true }),
  visualAllowsNull: true,
});
