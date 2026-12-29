import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { BacktestResult } from "./types";

export interface BacktestRepository {
  save(result: BacktestResult): void;
  get(runId: string): BacktestResult | null;
  close(): void;
}

interface StoredRun {
  run_id: string;
  schema_version: number;
  engine_version: string;
  dataset_id: string;
  dataset_sha256: string;
  start_time: number;
  end_time: number;
  result_json: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateResult(value: unknown): asserts value is BacktestResult {
  if (!isRecord(value)) throw new TypeError("BacktestResult must be an object");
  if (value.schemaVersion !== 1) {
    throw new RangeError("BacktestResult schemaVersion must be 1");
  }
  if (typeof value.runId !== "string" || value.runId.length === 0) {
    throw new TypeError("BacktestResult runId must be a non-empty string");
  }
  if (typeof value.engineVersion !== "string" || value.engineVersion.length === 0) {
    throw new TypeError("BacktestResult engineVersion must be a non-empty string");
  }
  if (!isRecord(value.dataset)) {
    throw new TypeError("BacktestResult dataset metadata is invalid");
  }
  if (!isRecord(value.config)) {
    throw new TypeError("BacktestResult effective config is invalid");
  }
  const dataset = value.dataset;
  if (
    typeof dataset.id !== "string" ||
    typeof dataset.sha256 !== "string" ||
    typeof dataset.source !== "string" ||
    typeof dataset.rowCount !== "number" ||
    !Number.isSafeInteger(dataset.rowCount) ||
    typeof dataset.startTime !== "number" ||
    typeof dataset.endTime !== "number"
  ) {
    throw new TypeError("BacktestResult dataset metadata is incomplete");
  }
  if (
    !Array.isArray(value.indicatorOutputs) ||
    !Array.isArray(value.ledger) ||
    !Array.isArray(value.trades) ||
    !Array.isArray(value.equity) ||
    !isRecord(value.metrics)
  ) {
    throw new TypeError("BacktestResult payload is incomplete");
  }
}

function assertPersistentFilePath(path: string): string {
  if (!path || /:memory:|(?:^|[?&])mode=memory(?:$|&)/i.test(path)) {
    throw new RangeError("SQLite path must identify a persistent file, not an in-memory database");
  }
  const absolutePath = resolve(path);
  if (absolutePath === ":memory:") {
    throw new RangeError("SQLite path must identify a persistent file");
  }
  return absolutePath;
}

export function createSQLiteRepository(path: string): BacktestRepository {
  const absolutePath = assertPersistentFilePath(path);
  mkdirSync(dirname(absolutePath), { recursive: true });
  const db = new Database(absolutePath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS backtest_runs (
      run_id TEXT PRIMARY KEY NOT NULL,
      schema_version INTEGER NOT NULL,
      engine_version TEXT NOT NULL,
      dataset_id TEXT NOT NULL,
      dataset_sha256 TEXT NOT NULL,
      start_time INTEGER NOT NULL,
      end_time INTEGER NOT NULL,
      result_json TEXT NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT INTO backtest_runs (
      run_id, schema_version, engine_version, dataset_id, dataset_sha256,
      start_time, end_time, result_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const select = db.prepare(
    "SELECT * FROM backtest_runs WHERE run_id = ?",
  );
  const insertTransaction = db.transaction((result: BacktestResult, json: string) => {
    insert.run(
      result.runId,
      result.schemaVersion,
      result.engineVersion,
      result.dataset.id,
      result.dataset.sha256,
      result.dataset.startTime,
      result.dataset.endTime,
      json,
    );
  });

  return {
    save(result) {
      validateResult(result);
      const json = JSON.stringify(result);
      if (typeof json !== "string") {
        throw new TypeError("BacktestResult could not be serialized");
      }
      const parsed: unknown = JSON.parse(json);
      validateResult(parsed);
      insertTransaction(parsed, json);
    },
    get(runId) {
      const row = select.get(runId) as StoredRun | null;
      if (!row) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.result_json);
      } catch (error) {
        throw new Error(
          `stored BacktestResult for ${runId} is not valid JSON`,
          { cause: error },
        );
      }
      validateResult(parsed);
      const result = parsed as BacktestResult;
      if (
        row.run_id !== result.runId ||
        row.schema_version !== result.schemaVersion ||
        row.engine_version !== result.engineVersion ||
        row.dataset_id !== result.dataset.id ||
        row.dataset_sha256 !== result.dataset.sha256 ||
        row.start_time !== result.dataset.startTime ||
        row.end_time !== result.dataset.endTime
      ) {
        throw new Error(`stored metadata diverges from result_json for run ${runId}`);
      }
      return result;
    },
    close() {
      db.close();
    },
  };
}
