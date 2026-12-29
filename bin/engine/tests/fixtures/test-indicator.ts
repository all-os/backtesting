import type { OHLCVBar } from "../../types";

export function run({ ohlcvData }: { ohlcvData: OHLCVBar[] }) {
  return {
    schemaVersion: 1,
    outputs: {
      close: {
        kind: "series",
        values: ohlcvData.map((bar) => bar.close),
      },
    },
  };
}
