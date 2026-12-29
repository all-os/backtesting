import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runBacktest } from "./backtest";
import { DEFAULT_CONFIG } from "./config";
import { createSQLiteRepository } from "./persistence";
import { makeMarketData } from "./tests/helpers";
import { resampleTimeframe } from "./timeframes";
import type { DatasetReference } from "./types";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), "backtest-engine-"));
  directories.push(directory);
  return join(directory, "runs.sqlite");
}

function minimalResult() {
  const data = makeMarketData(30);
  const config = structuredClone(DEFAULT_CONFIG);
  config.timeframes = [{ timeframe: "30m", indicators: [] }];
  const dataset: DatasetReference = {
    id: "sha256:fixture",
    sha256: "fixture",
    source: "fixture",
    rowCount: 30,
    startTime: 0,
    endTime: 1740,
  };
  return runBacktest({
    runId: "persisted-run",
    config,
    dataset,
    data,
    seriesByTimeframe: new Map([["30m", resampleTimeframe(data, "30m")]]),
    indicatorResults: [],
  });
}

describe("SQLite result persistence", () => {
  test("round-trips the versioned result and verifies metadata", () => {
    const repository = createSQLiteRepository(temporaryDatabase());
    const result = minimalResult();
    repository.save(result);
    expect(repository.get(result.runId)).toEqual(result);
    repository.close();
  });

  test("rejects memory databases and does not leave a partial row on duplicate IDs", () => {
    expect(() => createSQLiteRepository(":memory:")).toThrow("persistent file");
    const repository = createSQLiteRepository(temporaryDatabase());
    const result = minimalResult();
    repository.save(result);
    expect(() => repository.save(result)).toThrow();
    expect(repository.get(result.runId)).toEqual(result);
    repository.close();
  });

  test("detects stored metadata that diverges from result_json", () => {
    const path = temporaryDatabase();
    const repository = createSQLiteRepository(path);
    const result = minimalResult();
    repository.save(result);
    const db = new Database(path);
    db.prepare("UPDATE backtest_runs SET dataset_sha256 = ? WHERE run_id = ?").run(
      "different-hash",
      result.runId,
    );
    db.close();
    expect(() => repository.get(result.runId)).toThrow("metadata diverges");
    repository.close();
  });
});
