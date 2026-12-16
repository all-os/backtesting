import type {
  BacktestIndicatorVisual,
  BacktestIndicatorVisualEntry,
} from "@backtest-indicators";
import type { MasterView } from "@/services/master";

export type WorkspaceFileId = "indicators" | "strategy";

export interface WorkspaceDraft {
  files: Array<{ id: WorkspaceFileId; name: string }>;
  indicators: string;
  strategy: string;
  aggregator: WorkspaceAggregator;
}

export interface WorkspaceAggregator {
  /** Aggregation durations in whole minutes; source candles remain 1m. */
  timeframes: number[];
}

export interface WorkspaceValidation {
  valid: boolean;
  errors: string[];
}

export interface WorkspaceApplyResult {
  revision_id: string;
  backtest: MasterView;
}

export async function loadIndicatorVisuals(
  revisionId: string,
): Promise<BacktestIndicatorVisualEntry[]> {
  if (revisionId === "builtin") return [];
  if (!/^[a-f0-9]{64}$/.test(revisionId)) {
    throw new Error("Identificador de revisión visual inválido");
  }

  const value: unknown = await requestJson(
    `/workspace/revisions/${revisionId}/visuals`,
  );
  if (
    !isRecord(value) ||
    value.revision_id !== revisionId ||
    !Array.isArray(value.indicators)
  ) {
    throw new Error("Manifiesto visual inválido");
  }
  return value.indicators.map(parseIndicatorVisualEntry);
}

export async function getWorkspaceDraft(): Promise<WorkspaceDraft> {
  const value: unknown = await requestJson("/workspace/files");
  if (
    !isRecord(value) ||
    typeof value.indicators !== "string" ||
    typeof value.strategy !== "string" ||
    !isRecord(value.aggregator) ||
    !Array.isArray(value.aggregator.timeframes) ||
    !value.aggregator.timeframes.every(
      (timeframe) => Number.isSafeInteger(timeframe) && timeframe > 1,
    )
  ) {
    throw new Error("Borrador de Workspace inválido");
  }
  const files = Array.isArray(value.files)
    ? value.files.filter(isWorkspaceFile)
    : [];
  return {
    files,
    indicators: value.indicators,
    strategy: value.strategy,
    aggregator: {
      timeframes: value.aggregator.timeframes as number[],
    },
  };
}

export async function saveWorkspaceFile(
  file: WorkspaceFileId,
  content: string,
): Promise<void> {
  await requestJson(`/workspace/files/${file}`, {
    method: "PUT",
    body: JSON.stringify({ content }),
  });
}

export async function saveWorkspaceAggregator(
  aggregator: WorkspaceAggregator,
): Promise<void> {
  await requestJson("/workspace/aggregator", {
    method: "PUT",
    body: JSON.stringify(aggregator),
  });
}

export async function validateWorkspace(): Promise<WorkspaceValidation> {
  return requestJson("/workspace/validate", {
    method: "POST",
    body: "{}",
  });
}

export async function applyWorkspace(
  symbol?: string,
  idempotencyKey = crypto.randomUUID(),
): Promise<WorkspaceApplyResult> {
  const body = JSON.stringify({
    ...(symbol ? { symbol } : {}),
    idempotency_key: idempotencyKey,
  });
  const request = () =>
    requestJson<WorkspaceApplyResult>("/workspace/apply", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(50_000),
    });
  try {
    return await request();
  } catch (error) {
    if (error instanceof WorkspaceError && (error.status ?? 0) < 500) {
      throw error;
    }
    // The server may have applied the revision before a connection timeout.
    // Reusing the same key makes the retry resolve that activation instead of
    // creating a second backtest.
    try {
      return await request();
    } catch (retryError) {
      if (retryError instanceof WorkspaceError && retryError.status === 503) {
        throw retryError;
      }
      throw error;
    }
  }
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    signal: init.signal ?? AbortSignal.timeout(35_000),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(value) && typeof value.error === "string"
        ? value.error
        : `Workspace respondió HTTP ${response.status}`;
    const errors =
      isRecord(value) && Array.isArray(value.errors)
        ? value.errors.filter((entry): entry is string => typeof entry === "string")
        : [];
    throw new WorkspaceError(message, errors, response.status);
  }
  return value as T;
}

export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly diagnostics: string[] = [],
    readonly status?: number,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIndicatorVisualEntry(
  value: unknown,
): BacktestIndicatorVisualEntry {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.timeframe !== "string" ||
    !isRecord(value.visual)
  ) {
    throw new Error("Entrada visual de indicador inválida");
  }

  const visual = value.visual;
  if (
    (visual.kind !== undefined &&
      visual.kind !== "line" &&
      visual.kind !== "step" &&
      visual.kind !== "dots") ||
    (visual.color !== undefined && typeof visual.color !== "string") ||
    (visual.priceTagColor !== undefined &&
      typeof visual.priceTagColor !== "string") ||
    (visual.lineWidth !== undefined &&
      (typeof visual.lineWidth !== "number" ||
        !Number.isFinite(visual.lineWidth) ||
        visual.lineWidth < 0.5 ||
        visual.lineWidth > 8)) ||
    (visual.layer !== undefined &&
      visual.layer !== "background" &&
      visual.layer !== "foreground")
  ) {
    throw new Error("Opciones visuales de indicador inválidas");
  }
  for (const key of ["color", "priceTagColor"] as const) {
    const color = visual[key];
    if (
      color !== undefined &&
      (typeof color !== "string" ||
        !/^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{1,24})$/i.test(
          color,
        ))
    ) {
      throw new Error("Color visual de indicador inválido");
    }
  }

  return {
    name: value.name,
    timeframe: value.timeframe,
    visual: visual as BacktestIndicatorVisual,
  };
}

function isWorkspaceFile(
  value: unknown,
): value is WorkspaceDraft["files"][number] {
  return (
    isRecord(value) &&
    (value.id === "indicators" || value.id === "strategy") &&
    typeof value.name === "string"
  );
}
