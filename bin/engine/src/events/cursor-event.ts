import type { Candle } from "../aggregator/candle-aggregator.js";
import type { EngineState } from "../state/engine-state.js";

export interface CursorState {
  status: "idle" | "ready";
  backtest_id: string | null;
  revision_id?: string;
  symbol: string | null;
  dataset_sha256: string | null;
  index: number | null;
  size: number;
  can_prev: boolean;
  can_next: boolean;
  candle: Candle | null;
}

export interface IndexedCandle {
  index: number;
  candle: Candle;
}

export interface CursorEvent {
  schema_version: number | null;
  event_id: string;
  op_seq: number | null;
  event_type: "cursor.changed";
  operation: "reset" | "advance" | "restore" | "replay";
  candles: IndexedCandle[];
  base_engine_state: EngineState | null;
  state: CursorState;
}

const MAX_ADVANCE_BATCH_SIZE = 100_000;

export function parseCursorEvent(
  payload: Uint8Array,
  opSeqHeader?: string,
): CursorEvent {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
  if (!isRecord(parsed)) throw new Error("Cursor event must be a JSON object");

  const schemaVersion =
    parsed.schema_version === undefined ? null : parsed.schema_version;
  if (
    schemaVersion !== null &&
    (!Number.isSafeInteger(schemaVersion) ||
      (schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3))
  ) {
    throw new Error(`Unsupported cursor event schema version '${schemaVersion}'`);
  }

  if (typeof parsed.event_id !== "string" || parsed.event_id.length === 0) {
    throw new Error("Cursor event is missing event_id");
  }
  if (parsed.event_type !== "cursor.changed") {
    throw new Error(
      `Unsupported cursor event type '${String(parsed.event_type)}'`,
    );
  }
  const operation = parsed.operation;
  if (typeof operation !== "string") {
    throw new Error("Cursor event is missing operation");
  }
  if (
    operation !== "reset" &&
    operation !== "advance" &&
    operation !== "restore" &&
    operation !== "replay"
  ) {
    throw new Error(`Unsupported cursor operation '${String(operation)}'`);
  }

  const bodyOpSeq = parsed.op_seq;
  const normalizedHeader = opSeqHeader?.trim();
  const headerOpSeq =
    normalizedHeader === undefined || normalizedHeader.length === 0
      ? undefined
      : Number(normalizedHeader);
  if (
    bodyOpSeq !== undefined &&
    (!Number.isSafeInteger(bodyOpSeq) || (bodyOpSeq as number) < 1)
  ) {
    throw new Error("Cursor event op_seq must be a positive safe integer");
  }
  if (
    headerOpSeq !== undefined &&
    (!Number.isSafeInteger(headerOpSeq) || headerOpSeq < 1)
  ) {
    throw new Error("Cursor event op_seq must be a positive safe integer");
  }
  if (
    bodyOpSeq !== undefined &&
    headerOpSeq !== undefined &&
    bodyOpSeq !== headerOpSeq
  ) {
    throw new Error(
      "Cursor event body op_seq does not match Master-Op-Seq header",
    );
  }
  const opSeq = bodyOpSeq ?? headerOpSeq ?? null;

  if (!isRecord(parsed.state)) throw new Error("Cursor event is missing state");
  const state = parsed.state;
  if (state.status !== "ready" && state.status !== "idle") {
    throw new Error(`Invalid cursor status '${String(state.status)}'`);
  }

  const backtestId = nullableString(state.backtest_id, "backtest_id");
  const revisionId = nullableString(state.revision_id, "revision_id");
  const symbol = nullableString(state.symbol, "symbol");
  const datasetSha256 = nullableString(state.dataset_sha256, "dataset_sha256");
  const index =
    state.index === null ? null : requiredInteger(state.index, "index");
  const size = requiredInteger(state.size, "size");
  if (size < 0 || (index !== null && index < 0)) {
    throw new Error("Cursor index and size cannot be negative");
  }
  if (index !== null && index >= size) {
    throw new Error(`Cursor index ${index} is outside dataset size ${size}`);
  }
  if (
    typeof state.can_prev !== "boolean" ||
    typeof state.can_next !== "boolean"
  ) {
    throw new Error("Cursor event must include can_prev and can_next flags");
  }
  if (
    state.can_prev !== (index !== null && index > 0) ||
    state.can_next !== (index === null ? size > 0 : index + 1 < size)
  ) {
    throw new Error(
      "Cursor navigation flags do not match index and dataset size",
    );
  }

  const candle = state.candle === null ? null : parseCandle(state.candle);
  if ((index === null) !== (candle === null)) {
    throw new Error(
      "Cursor index and candle must either both be null or both be set",
    );
  }

  if (
    state.status === "ready" &&
    (backtestId === null || symbol === null || size < 1)
  ) {
    throw new Error("Ready cursor state must identify a non-empty backtest");
  }
  if (state.status === "idle" && (index !== null || backtestId !== null)) {
    throw new Error("Idle cursor state cannot have a backtest or current index");
  }

  let candles: IndexedCandle[];
  if (parsed.candles === undefined) {
    if (schemaVersion === 3 && operation === "advance") {
      throw new Error(
        "Schema version 3 advance event is missing its candle batch",
      );
    }
    // Schema versions 1 and 2 sent one source candle in state.candle.
    candles =
      operation === "advance" && index !== null && candle !== null
        ? [{ index, candle }]
        : [];
  } else {
    if (!Array.isArray(parsed.candles)) {
      throw new Error("Cursor event candles must be an array");
    }
    candles = parsed.candles.map(parseIndexedCandle);
  }
  if (operation === "advance") {
    if (candles.length === 0 || candles.length > MAX_ADVANCE_BATCH_SIZE) {
      throw new Error(
        `Advance event must contain between 1 and ${MAX_ADVANCE_BATCH_SIZE} candles`,
      );
    }
    if (index === null || candle === null) {
      throw new Error("Advance event must identify its final candle");
    }
    const firstIndex = index - candles.length + 1;
    for (let offset = 0; offset < candles.length; offset += 1) {
      if (candles[offset]!.index !== firstIndex + offset) {
        throw new Error("Advance event candles must be contiguous and ordered");
      }
    }
    if (!sameCandle(candles[candles.length - 1]!.candle, candle)) {
      throw new Error("Advance event final candle does not match cursor state");
    }
  } else if (candles.length > 0) {
    throw new Error("Only advance events may include a candle batch");
  }

  return {
    schema_version: schemaVersion as number | null,
    event_id: parsed.event_id,
    op_seq: opSeq as number | null,
    event_type: "cursor.changed",
    operation,
    candles,
    base_engine_state:
      parsed.base_engine_state === null || parsed.base_engine_state === undefined
        ? null
        : (parsed.base_engine_state as EngineState),
    state: {
      status: state.status,
      backtest_id: backtestId,
      revision_id: revisionId ?? "builtin",
      symbol,
      dataset_sha256: datasetSha256,
      index,
      size,
      can_prev: state.can_prev,
      can_next: state.can_next,
      candle,
    },
  };
}

function parseIndexedCandle(value: unknown): IndexedCandle {
  if (!isRecord(value)) {
    throw new Error("Cursor event candle batch entries must be objects");
  }
  const index = requiredInteger(value.index, "candles.index");
  if (index < 0) {
    throw new Error("Cursor event candle indexes cannot be negative");
  }
  return {
    index,
    candle: parseCandle(value.candle),
  };
}

function parseCandle(value: unknown): Candle {
  if (!isRecord(value)) throw new Error("Cursor candle must be an object");
  const timestamp = requiredInteger(value.timestamp, "candle.timestamp");
  const open = requiredNumber(value.open, "candle.open");
  const high = requiredNumber(value.high, "candle.high");
  const low = requiredNumber(value.low, "candle.low");
  const close = requiredNumber(value.close, "candle.close");
  const volume = requiredNumber(value.volume, "candle.volume");
  return { timestamp, open, high, low, close, volume };
}

function sameCandle(left: Candle, right: Candle): boolean {
  return (
    left.timestamp === right.timestamp &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}

function requiredInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Cursor event field '${name}' must be an integer`);
  }
  return value as number;
}

function requiredNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Cursor event field '${name}' must be finite`);
  }
  return value;
}

function nullableString(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`Cursor event field '${name}' must be a string or null`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
