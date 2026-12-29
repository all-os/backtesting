import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asyncBufferFromFile } from "hyparquet/src/node.js";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import type { DatasetReference, MarketData } from "./types";

const COLUMNS = ["timestamp", "open", "high", "low", "close", "volume"];
const MINUTE_SECONDS = 60;

export interface MarketRow {
  timestamp: Date | number | string;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
  volume: unknown;
}

function timestampSeconds(value: unknown, rowIndex: number): number {
  let timestamp: number;

  if (value instanceof Date) {
    timestamp = value.getTime() / 1000;
  } else if (typeof value === "string") {
    timestamp = Date.parse(value) / 1000;
  } else if (typeof value === "number") {
    timestamp = Math.abs(value) >= 100_000_000_000 ? value / 1000 : value;
  } else if (typeof value === "bigint") {
    const asNumber = Number(value);
    timestamp = Math.abs(asNumber) >= 100_000_000_000 ? asNumber / 1000 : asNumber;
  } else {
    throw new TypeError(`row ${rowIndex}: timestamp must be a date or number`);
  }

  if (!Number.isFinite(timestamp) || !Number.isInteger(timestamp)) {
    throw new TypeError(`row ${rowIndex}: timestamp must resolve to whole seconds`);
  }
  if (timestamp % MINUTE_SECONDS !== 0) {
    throw new RangeError(`row ${rowIndex}: timestamp is not aligned to a UTC minute`);
  }
  return timestamp;
}

function finiteField(value: unknown, field: string, rowIndex: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`row ${rowIndex}: ${field} must be finite numeric data`);
  }
  return value;
}

function validateMarketRow(row: MarketRow, rowIndex: number): {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
} {
  const time = timestampSeconds(row.timestamp, rowIndex);
  const open = finiteField(row.open, "open", rowIndex);
  const high = finiteField(row.high, "high", rowIndex);
  const low = finiteField(row.low, "low", rowIndex);
  const close = finiteField(row.close, "close", rowIndex);
  const volume = finiteField(row.volume, "volume", rowIndex);

  if (open <= 0 || high <= 0 || low <= 0 || close <= 0) {
    throw new RangeError(`row ${rowIndex}: OHLC prices must be greater than zero`);
  }
  if (high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
    throw new RangeError(`row ${rowIndex}: invalid OHLC range`);
  }
  if (volume < 0) {
    throw new RangeError(`row ${rowIndex}: volume cannot be negative`);
  }
  return { time, open, high, low, close, volume };
}

export function normalizeRows(rows: readonly MarketRow[]): MarketData {
  if (rows.length === 0) {
    throw new RangeError("dataset is empty");
  }

  const data: MarketData = {
    time: new Float64Array(rows.length),
    open: new Float64Array(rows.length),
    high: new Float64Array(rows.length),
    low: new Float64Array(rows.length),
    close: new Float64Array(rows.length),
    volume: new Float64Array(rows.length),
  };

  let previousTime = -Infinity;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const { time, open, high, low, close, volume } = validateMarketRow(row, i);
    if (time === previousTime) {
      throw new RangeError(`row ${i}: duplicate timestamp ${time}`);
    }
    if (time < previousTime) {
      throw new RangeError(`row ${i}: timestamps are not in chronological order`);
    }

    data.time[i] = time;
    data.open[i] = open;
    data.high[i] = high;
    data.low[i] = low;
    data.close[i] = close;
    data.volume[i] = volume;
    previousTime = time;
  }

  return data;
}

export function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function defaultDatasetPath(): string {
  return resolve(
    repositoryRoot(),
    "bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet",
  );
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function loadParquetDataset(
  path = defaultDatasetPath(),
): Promise<{ data: MarketData; dataset: DatasetReference }> {
  const absolutePath = resolve(path);
  const file = await asyncBufferFromFile(absolutePath);
  const metadata = await parquetMetadataAsync(file);
  const rowCount = Number(metadata.num_rows);
  if (!Number.isSafeInteger(rowCount) || rowCount <= 0) {
    throw new RangeError("Parquet dataset must have a positive, safe row count");
  }

  const columns: MarketData = {
    time: new Float64Array(rowCount),
    open: new Float64Array(rowCount),
    high: new Float64Array(rowCount),
    low: new Float64Array(rowCount),
    close: new Float64Array(rowCount),
    volume: new Float64Array(rowCount),
  };

  const groups = metadata.row_groups;
  let expectedStart = 0;
  for (const group of groups) {
    const groupSize = Number(group.num_rows);
    const groupEnd = expectedStart + groupSize;
    const rows = await parquetReadObjects({
      file,
      metadata,
      columns: COLUMNS,
      rowStart: expectedStart,
      rowEnd: groupEnd,
      rowFormat: "object",
    });
    if (rows.length !== groupSize) {
      throw new Error(
        `Parquet row group length mismatch: expected ${groupSize}, received ${rows.length}`,
      );
    }

    for (let offset = 0; offset < rows.length; offset += 1) {
      const row = rows[offset] as unknown as MarketRow;
      const normalized = validateMarketRow(row, expectedStart + offset);
      const index = expectedStart + offset;
      columns.time[index] = normalized.time;
      columns.open[index] = normalized.open;
      columns.high[index] = normalized.high;
      columns.low[index] = normalized.low;
      columns.close[index] = normalized.close;
      columns.volume[index] = normalized.volume;
    }
    expectedStart = groupEnd;
  }

  if (expectedStart !== rowCount) {
    throw new Error(`Parquet row count mismatch: expected ${rowCount}, read ${expectedStart}`);
  }
  // Validate across row-group boundaries, where a duplicate or out-of-order row
  // could otherwise slip past per-group decoding.
  for (let i = 1; i < rowCount; i += 1) {
    if (columns.time[i]! <= columns.time[i - 1]!) {
      throw new RangeError(
        columns.time[i] === columns.time[i - 1]
          ? `row ${i}: duplicate timestamp ${columns.time[i]}`
          : `row ${i}: timestamps are not in chronological order`,
      );
    }
  }

  const sha256 = await sha256File(absolutePath);
  const source = relative(repositoryRoot(), absolutePath).split("\\").join("/");
  return {
    data: columns,
    dataset: {
      id: `sha256:${sha256}`,
      sha256,
      source,
      rowCount,
      startTime: columns.time[0]!,
      endTime: columns.time[rowCount - 1]!,
    },
  };
}

export function toOHLCVRows(data: MarketData): Array<{
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}> {
  return Array.from({ length: data.time.length }, (_, i) => ({
    timestamp: data.time[i]!,
    open: data.open[i]!,
    high: data.high[i]!,
    low: data.low[i]!,
    close: data.close[i]!,
    volume: data.volume[i]!,
  }));
}
