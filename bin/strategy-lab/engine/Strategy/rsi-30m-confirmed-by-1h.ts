import type { StrategyRuleDefinition } from "../src/types.ts";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export const definition: StrategyRuleDefinition = {
  id: "rsi-30m-confirmed-by-1h",
  version: "1.0.0",

  // Se ejecuta al cierre de cada vela de 30m.
  evaluateOn: ["30m"],

  run({ timeframes }) {
    const timeframe30m = timeframes.get("30m");
    if (!timeframe30m?.isNewCandle) return;

    const timeframe1h = timeframes.get("1h");

    const rsi30m = timeframe30m.indicators.get("rsi");
    const previous30m = rsi30m?.previous?.rsi;
    const current30m = rsi30m?.current?.rsi;

    const rsi1h = timeframe1h?.indicators.get("rsi");
    const current1h = rsi1h?.current?.rsi;

    if (
      !isFiniteNumber(previous30m) ||
      !isFiniteNumber(current30m) ||
      !isFiniteNumber(current1h)
    ) {
      return;
    }

    // BUY: RSI de 30m sale de sobreventa y 1h confirma impulso alcista.
    if (previous30m <= 30 && current30m > 30 && current1h > 50) {
      return "BUY";
    }

    // SELL: RSI de 30m cae desde sobrecompra y 1h confirma impulso bajista.
    if (previous30m >= 70 && current30m < 70 && current1h < 50) {
      return "SELL";
    }
  },
};