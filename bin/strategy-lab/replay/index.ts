import { openReadDatabase } from "../engine/src/persistence.ts";
import {
  TIMEFRAMES,
  TIMEFRAME_MS,
  type Candle,
  type Timeframe,
} from "../engine/src/types.ts";

export interface ReplayFrame {
  candle: Candle;
  outputs: Record<Timeframe, Record<string, unknown> | null>;
  decision: Record<string, unknown> | null;
}

export interface Replay {
  next(): ReplayFrame | null;
  prev(): ReplayFrame | null;
  close(): void;
}

interface OutputRow {
  indicator_id: string;
  outputs_json: string;
}

interface DecisionRow {
  rule_id: string;
  decision_json: string;
}

interface CountRow {
  count: number;
}

export function openReplay(databasePath: string, backtestId: string): Replay {
  const db = openReadDatabase(databasePath);
  try {
    const backtest = db
      .query("SELECT id FROM backtests WHERE id = ?")
      .get(backtestId);
    if (!backtest) {
      throw new Error(`Backtest '${backtestId}' was not found.`);
    }

    const countRow = db
      .query(`
        SELECT COUNT(*) AS count
        FROM candles
        WHERE backtest_id = ? AND timeframe = '1m'
      `)
      .get(backtestId) as CountRow | null;
    const candleCount = Number(countRow?.count ?? 0);

    const readCandle = db.query(`
      SELECT candle_index AS "index", time, open, high, low, close, volume
      FROM candles
      WHERE backtest_id = ? AND timeframe = '1m' AND candle_index = ?
    `);
    const readLatestClosedCandle = db.query(`
      SELECT candle_index AS "index", time, open, high, low, close, volume
      FROM candles
      WHERE backtest_id = ? AND timeframe = ? AND time + ? <= ?
      ORDER BY time DESC, candle_index DESC
      LIMIT 1
    `);
    const readOutputs = db.query(`
      SELECT output.indicator_id, output.outputs_json
      FROM indicator_outputs AS output
      JOIN indicators AS indicator
        ON indicator.backtest_id = output.backtest_id
        AND indicator.timeframe = output.timeframe
        AND indicator.indicator_id = output.indicator_id
      WHERE output.backtest_id = ? AND output.timeframe = ? AND output.candle_index = ?
      ORDER BY output.indicator_id
    `);
    const readDecisions = db.query(`
      SELECT rule_id, decision_json
      FROM decisions
      WHERE backtest_id = ? AND candle_index = ?
      ORDER BY rule_id
    `);

    let cursor = -1;
    let closed = false;

    function assertOpen(): void {
      if (closed) throw new Error("Replay is closed.");
    }

    function frameAt(index: number): ReplayFrame | null {
      const candle = readCandle.get(backtestId, index) as Candle | null;
      if (!candle) return null;

      const cutoff = candle.time + TIMEFRAME_MS["1m"];
      const outputs = Object.fromEntries(
        TIMEFRAMES.map((timeframe) => {
          const closedCandle = readLatestClosedCandle.get(
            backtestId,
            timeframe,
            TIMEFRAME_MS[timeframe],
            cutoff,
          ) as Candle | null;
          if (!closedCandle) return [timeframe, null];

          const rows = readOutputs.all(
            backtestId,
            timeframe,
            closedCandle.index,
          ) as OutputRow[];
          return [
            timeframe,
            Object.fromEntries(
              rows.map((row) => [
                row.indicator_id,
                JSON.parse(row.outputs_json) as unknown,
              ]),
            ),
          ];
        }),
      ) as Record<Timeframe, Record<string, unknown> | null>;

      const decisions = readDecisions.all(backtestId, index) as DecisionRow[];
      const decision = decisions.length
        ? Object.fromEntries(
            decisions.map((row) => [
              row.rule_id,
              JSON.parse(row.decision_json) as unknown,
            ]),
          )
        : null;

      return { candle, outputs, decision };
    }

    return {
      next(): ReplayFrame | null {
        assertOpen();
        const nextIndex = cursor + 1;
        if (nextIndex >= candleCount) return null;
        const frame = frameAt(nextIndex);
        if (frame) cursor = nextIndex;
        return frame;
      },
      prev(): ReplayFrame | null {
        assertOpen();
        if (cursor <= 0) return null;
        cursor -= 1;
        return frameAt(cursor);
      },
      close(): void {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
