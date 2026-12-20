import type { AggregatorSnapshot } from "../aggregator/candle-aggregator.js";
import type { ExecutorState } from "../executor/executor.js";
import type { IndicatorState } from "../indicators/indicators.js";

export interface EngineState {
  /** Current snapshots use schema 2; schema 1 is parsed only to fail safely. */
  schema_version: 1 | 2;
  /** Bump when calculation semantics change, even if the snapshot shape does not. */
  engine_semantics_version?: number;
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

export const ENGINE_STATE_SCHEMA_VERSION = 2;
// Keep in sync with ENGINE_SEMANTICS_VERSION in bin/master/src/state.rs.
export const ENGINE_SEMANTICS_VERSION = 1;

export interface MasterRecoveryState {
  engine_state: EngineState | null;
  pending_event_id: string | null;
}

const MASTER_RECOVERY_TIMEOUT_MS = 30_000;

export function parseEngineState(value: unknown): EngineState {
  if (
    !isRecord(value) ||
    (value.schema_version !== 1 && value.schema_version !== ENGINE_STATE_SCHEMA_VERSION)
  ) {
    throw new Error("Unsupported or invalid engine_state");
  }
  if (
    value.engine_semantics_version !== undefined &&
    (!Number.isSafeInteger(value.engine_semantics_version) ||
      (value.engine_semantics_version as number) < 1)
  ) {
    throw new Error("Engine state has an invalid engine_semantics_version");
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

export function assertCurrentEngineSemantics(state: EngineState): void {
  if (
    state.schema_version !== ENGINE_STATE_SCHEMA_VERSION ||
    state.engine_semantics_version !== ENGINE_SEMANTICS_VERSION
  ) {
    const storedVersion =
      state.engine_semantics_version === undefined
        ? "missing"
        : String(state.engine_semantics_version);
    throw new Error(
      `Unsupported engine state version (schema=${state.schema_version}, ` +
        `semantics=${storedVersion}); current is ` +
        `(schema=${ENGINE_STATE_SCHEMA_VERSION}, semantics=${ENGINE_SEMANTICS_VERSION})`,
    );
  }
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
