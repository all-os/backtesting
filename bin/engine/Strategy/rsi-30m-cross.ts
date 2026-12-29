import type { StrategyRuleDefinition } from "../src/types.ts";

export const definition: StrategyRuleDefinition = {
  id: "rsi-30m-cross",
  version: "1.0.0",
  evaluateOn: ["30m"],
  run({ timeframes }) {
    const timeframe30m = timeframes.get("30m");
    if (!timeframe30m?.isNewCandle) return;

    const rsi = timeframe30m.indicators.get("rsi");
    const current = rsi?.current?.rsi;
    const previous = rsi?.previous?.rsi;
    if (
      typeof current !== "number" ||
      !Number.isFinite(current) ||
      typeof previous !== "number" ||
      !Number.isFinite(previous)
    ) {
      return;
    }

    if (previous >= 30 && current < 30) return "BUY";
    if (previous <= 70 && current > 70) return "SELL";
  },
};
