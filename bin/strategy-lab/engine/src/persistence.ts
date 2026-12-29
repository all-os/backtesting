import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { valueAtIndex } from "./indicators.ts";
import { TIMEFRAMES, type BacktestResult, type Candle, type Timeframe } from "./types.ts";
import { canonicalJson } from "./canonical.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS backtests (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  dataset_path TEXT NOT NULL,
  dataset_hash TEXT NOT NULL,
  config_json TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status = 'complete')
);
CREATE TABLE IF NOT EXISTS candles (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '30m', '1h')),
  candle_index INTEGER NOT NULL,
  time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  PRIMARY KEY (backtest_id, timeframe, candle_index),
  UNIQUE (backtest_id, timeframe, time)
);
CREATE TABLE IF NOT EXISTS indicators (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  indicator_id TEXT NOT NULL,
  version TEXT NOT NULL,
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '30m', '1h')),
  parameters_json TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  visual_json TEXT NOT NULL,
  PRIMARY KEY (backtest_id, timeframe, indicator_id)
);
CREATE TABLE IF NOT EXISTS indicator_outputs (
  backtest_id TEXT NOT NULL,
  indicator_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  candle_index INTEGER NOT NULL,
  outputs_json TEXT NOT NULL,
  PRIMARY KEY (backtest_id, timeframe, indicator_id, candle_index),
  FOREIGN KEY (backtest_id, timeframe, indicator_id)
    REFERENCES indicators(backtest_id, timeframe, indicator_id) ON DELETE CASCADE,
  FOREIGN KEY (backtest_id, timeframe, candle_index)
    REFERENCES candles(backtest_id, timeframe, candle_index) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS decisions (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  timeframe TEXT NOT NULL DEFAULT '1m' CHECK (timeframe = '1m'),
  candle_index INTEGER NOT NULL,
  rule_id TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  PRIMARY KEY (backtest_id, candle_index, rule_id),
  FOREIGN KEY (backtest_id, timeframe, candle_index)
    REFERENCES candles(backtest_id, timeframe, candle_index) ON DELETE CASCADE
);
`;

export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(SCHEMA);
  return db;
}

export function openReadDatabase(path: string): Database {
  return new Database(path, { readonly: true, create: false });
}

function json(value: unknown): string {
  return canonicalJson(value);
}

export function persistBacktest(path: string, result: BacktestResult): void {
  const db = openDatabase(path);
  try {
    const persist = db.transaction(() => {
      db.query(`
        INSERT OR IGNORE INTO backtests
          (id, created_at, dataset_path, dataset_hash, config_json, engine_version, schema_version, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'complete')
      `).run(result.id, result.createdAt, result.datasetPath, result.datasetHash,
        json(result.config), ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION);

      const existing = db.query("SELECT id FROM backtests WHERE id = ?").get(result.id);
      if (!existing) throw new Error(`Failed to persist backtest '${result.id}'.`);
      const insertCandle = db.query(`
        INSERT OR IGNORE INTO candles
          (backtest_id, timeframe, candle_index, time, open, high, low, close, volume)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const timeframe of TIMEFRAMES) {
        for (const candle of result.candles[timeframe]) {
          insertCandle.run(result.id, timeframe, candle.index, candle.time, candle.open,
            candle.high, candle.low, candle.close, candle.volume);
        }
      }

      const insertIndicator = db.query(`
        INSERT OR IGNORE INTO indicators
          (backtest_id, indicator_id, version, timeframe, parameters_json, schema_version, visual_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insertOutput = db.query(`
        INSERT OR IGNORE INTO indicator_outputs
          (backtest_id, indicator_id, timeframe, candle_index, outputs_json)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const indicator of result.indicators) {
        insertIndicator.run(result.id, indicator.id, indicator.version, indicator.timeframe,
          json(indicator.parameters), indicator.schemaVersion, json(indicator.visual));
        const bars = result.candles[indicator.timeframe];
        for (let index = 0; index < bars.length; index += 1) {
          insertOutput.run(result.id, indicator.id, indicator.timeframe, index,
            json(valueAtIndex(indicator.outputs, index, bars.length)));
        }
      }
      const insertDecision = db.query(`
        INSERT OR IGNORE INTO decisions (backtest_id, candle_index, rule_id, decision_json)
        VALUES (?, ?, ?, ?)
      `);
      for (const decision of result.decisions) {
        insertDecision.run(result.id, decision.index, decision.ruleId, json(decision.value));
      }
    });
    persist();
  } finally {
    db.close();
  }
}

export function loadCandles(db: Database, backtestId: string, timeframe: Timeframe): Candle[] {
  return db.query(`
    SELECT candle_index AS "index", time, open, high, low, close, volume
    FROM candles WHERE backtest_id = ? AND timeframe = ? ORDER BY candle_index
  `).all(backtestId, timeframe) as Candle[];
}
