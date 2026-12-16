import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import type { Candle } from "../../engine/src/aggregator/candle-aggregator.js";

const DATASET_DIR =
  process.env.BACKTEST_DATASET_DIR ??
  fileURLToPath(new URL("../../master/src/dataset/", import.meta.url));

export interface DatasetReader {
  size: number;
  read(from: number, limit: number): Promise<Candle[]>;
}

export async function openDataset(
  symbol: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<DatasetReader> {
  if (!/^[a-zA-Z0-9]{1,32}$/.test(symbol)) {
    throw new Error("Invalid dataset symbol");
  }
  const path = resolve(DATASET_DIR, `${symbol}-1m.parquet`);
  const sha256 = await fingerprint(path);
  if (sha256 !== expectedSha256) {
    throw new Error("Dataset hash differs from the active backtest");
  }

  const file = await asyncBufferFromFile(path);
  const metadata = await parquetMetadataAsync(file);
  const size = Number(metadata.num_rows);
  if (!Number.isSafeInteger(size) || size !== expectedSize || size < 1) {
    throw new Error("Dataset size differs from the active backtest");
  }

  return {
    size,
    async read(from, limit) {
      if (
        !Number.isSafeInteger(from) ||
        from < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        from + limit > size
      ) {
        throw new RangeError("Invalid dataset page range");
      }
      const rows = await parquetReadObjects({
        file,
        columns: ["timestamp", "open", "high", "low", "close", "volume"],
        rowStart: from,
        rowEnd: from + limit,
      });
      if (rows.length !== limit) {
        throw new Error(`Dataset page at ${from} is incomplete`);
      }
      return rows.map((row, offset) => {
        const candle: Candle = {
          timestamp: toTimestamp(row.timestamp),
          open: toFiniteNumber(row.open, "open"),
          high: toFiniteNumber(row.high, "high"),
          low: toFiniteNumber(row.low, "low"),
          close: toFiniteNumber(row.close, "close"),
          volume: toFiniteNumber(row.volume, "volume"),
        };
        if (offset > 0 && candle.timestamp <= toTimestamp(rows[offset - 1]!.timestamp)) {
          throw new Error("Dataset timestamps must be strictly increasing");
        }
        return candle;
      });
    },
  };
}

async function fingerprint(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function toTimestamp(value: unknown): number {
  const timestamp =
    value instanceof Date
      ? value.getTime()
      : typeof value === "bigint"
        ? Number(value)
        : value;
  if (!Number.isSafeInteger(timestamp)) {
    throw new Error("Dataset timestamp must be a safe integer");
  }
  return timestamp as number;
}

function toFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Dataset ${name} value must be finite`);
  }
  return value;
}
