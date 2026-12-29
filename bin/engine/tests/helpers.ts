import type { MarketData } from "../types";

export function makeMarketData(
  count: number,
  options: {
    priceAt?: (index: number) => number;
    lowAt?: (index: number, price: number) => number;
    openAt?: (index: number, price: number) => number;
  } = {},
): MarketData {
  const data: MarketData = {
    time: new Float64Array(count),
    open: new Float64Array(count),
    high: new Float64Array(count),
    low: new Float64Array(count),
    close: new Float64Array(count),
    volume: new Float64Array(count),
  };
  for (let index = 0; index < count; index += 1) {
    const price = options.priceAt?.(index) ?? 100;
    data.time[index] = index * 60;
    data.open[index] = options.openAt?.(index, price) ?? price;
    data.high[index] = price + 1;
    data.low[index] = options.lowAt?.(index, price) ?? price - 0.1;
    data.close[index] = price;
    data.volume[index] = 1;
  }
  return data;
}
