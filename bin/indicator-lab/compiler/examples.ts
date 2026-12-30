/**
 * A complete source example accepted by compileContract(). The compiler supplies
 * ChartGenerator and ohlcvData to run(); only the returned JSON contract crosses
 * the compiler boundary.
 */
export const exampleContractSource = String.raw`
export function run({ ohlcvData, ChartGenerator }) {
  const period = 20;
  const closes = ohlcvData.map((bar) => bar.close);
  const sma20 = closes.map((_, index) => {
    if (index + 1 < period) return null;

    let sum = 0;
    for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
      sum += closes[cursor]!;
    }
    return sum / period;
  });

  const chart = new ChartGenerator();
  chart
    .createChart({
      id: "price-with-sma",
      title: "Price with SMA 20",
      timeline: ohlcvData.map((bar) => bar.time),
    })
    .line(sma20, {
      id: "sma-20",
      label: "SMA 20",
      color: "orange",
    });

  return {
    schemaVersion: 1,
    outputs: {
      sma20: { kind: "series", values: sma20 },
    },
    visual: chart.build(),
  };
}
`;
