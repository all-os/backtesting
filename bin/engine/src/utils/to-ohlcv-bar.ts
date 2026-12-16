import type { Candle } from "../aggregator/candle-aggregator.js";
import type { OhlcvBar } from "../indicators/series/types.js";

export function toOhlcvBar(candle: Candle): OhlcvBar {
  return {
    time: candle.timestamp / 1_000,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
  };
}
