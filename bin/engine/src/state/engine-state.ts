import type { AggregatorSnapshot } from "../aggregator/candle-aggregator.js";
import type { ExecutorState } from "../executor/executor.js";
import type { IndicatorState } from "../indicators/indicators.js";

export interface EngineState {
  schema_version: 1;
  backtest_id: string | null;
  /** Immutable custom-code revision used to produce this state. */
  revision_id?: string;
  cursor_index: number | null;
  dataset_sha256: string | null;
  config_hash: string;
  aggregator: AggregatorSnapshot;
  indicator: IndicatorState;
  executor: ExecutorState;
  /** Optional for compatibility with snapshots written before strategies existed. */
  strategy?: unknown;
}

export interface MasterRecoveryState {
  engine_state: EngineState | null;
  pending_event_id: string | null;
}

const MASTER_RECOVERY_TIMEOUT_MS = 30_000;

export function parseEngineState(value: unknown): EngineState {
  if (!isRecord(value) || value.schema_version !== 1) {
    throw new Error("Unsupported or invalid engine_state");
  }
  if (
    (value.backtest_id !== null && typeof value.backtest_id !== "string") ||
    (value.revision_id !== undefined &&
      typeof value.revision_id !== "string") ||
    (value.dataset_sha256 !== null && typeof value.dataset_sha256 !== "string") ||
    typeof value.config_hash !== "string" ||
    value.config_hash.length === 0
  ) {
    throw new Error("Engine state is missing its backtest or configuration identity");
  }
  if (
    value.cursor_index !== null &&
    (!Number.isSafeInteger(value.cursor_index) || (value.cursor_index as number) < 0)
  ) {
    throw new Error("Engine state cursor_index must be null or a non-negative integer");
  }
  if (
    !isRecord(value.aggregator) ||
    !isRecord(value.indicator) ||
    !isRecord(value.executor)
  ) {
    throw new Error("Engine state is missing a component snapshot");
  }

  return value as unknown as EngineState;
}

export async function fetchMasterRecoveryState(): Promise<MasterRecoveryState> {
  const masterUrl = process.env.MASTER_URL ?? "http://127.0.0.1:3000";
  let response: Response;
  try {
    response = await fetch(`${masterUrl}/master/engine-state`, {
      signal: AbortSignal.timeout(MASTER_RECOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(
        `Master recovery request timed out after ${MASTER_RECOVERY_TIMEOUT_MS} ms: ${detail}`,
        { cause: error },
      );
    }
    throw new Error(`Master recovery request failed: ${detail}`, {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new Error(`Master recovery request failed with HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    throw new Error("Master recovery response must be an object");
  }
  const engineState =
    payload.engine_state === null ? null : parseEngineState(payload.engine_state);
  const pendingEventId = payload.pending_event_id;
  if (pendingEventId !== null && typeof pendingEventId !== "string") {
    throw new Error("Master pending_event_id must be a string or null");
  }
  return {
    engine_state: engineState,
    pending_event_id: pendingEventId as string | null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
