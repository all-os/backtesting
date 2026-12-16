import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { transform, transformSync } from "esbuild";

import {
  hashUserSources,
  loadUserRuntime,
  normalizeAggregatorTimeframes,
} from "./runtime.js";
import { parseTimeframes } from "../aggregator/candle-aggregator.js";
import { DEFAULT_CHART_TIMEFRAME } from "../indicators/catalog.js";

const WORKSPACE_DIR = process.env.BACKTEST_WORKSPACE_DIR
  ? process.env.BACKTEST_WORKSPACE_DIR
  : fileURLToPath(new URL("../../workspace/", import.meta.url));
const DRAFT_DIR = join(WORKSPACE_DIR, "drafts");
const REVISION_DIR = join(WORKSPACE_DIR, "revisions");
const VALIDATION_DIR = join(WORKSPACE_DIR, "validation");
const TSC_PATH = fileURLToPath(
  new URL("../../node_modules/typescript/bin/tsc", import.meta.url),
);
const MAX_SOURCE_BYTES = 256 * 1024;
const DEFAULT_SYMBOL = "BTCUSDT";

const DEFAULT_AGGREGATOR_TIMEFRAMES =
  process.env.AGGREGATOR_TIMEFRAMES === undefined
    ? [5, 15, 60]
    : parseTimeframes(process.env.AGGREGATOR_TIMEFRAMES).map(
        (duration) => duration / 60_000,
      );

interface WorkspaceDraft {
  files: Array<{ id: "indicators" | "strategy"; name: string }>;
  indicators: string;
  strategy: string;
  aggregator: { timeframes: number[] };
}

export async function runWorkspaceServer(): Promise<void> {
  await Promise.all([
    mkdir(DRAFT_DIR, { recursive: true }),
    mkdir(REVISION_DIR, { recursive: true }),
    mkdir(VALIDATION_DIR, { recursive: true }),
  ]);
  const port = Number(process.env.WORKSPACE_PORT ?? 3101);
  const host = process.env.WORKSPACE_HOST ?? "127.0.0.1";
  const server = createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      sendJson(response, error instanceof WorkspaceHttpError ? error.status : 500, {
        error: error instanceof Error ? error.message : "Workspace error",
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  console.info(`Workspace API listening on http://${host}:${port}`);
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://workspace.local");
  if (url.pathname === "/workspace/files" && request.method === "GET") {
    sendJson(response, 200, await readDraft());
    return;
  }

  const visualsMatch =
    /^\/workspace\/revisions\/(builtin|[a-f0-9]{64})\/visuals$/.exec(
      url.pathname,
    );
  if (visualsMatch && request.method === "GET") {
    const revisionId = visualsMatch[1]!;
    try {
      const runtime = await loadUserRuntime(revisionId);
      sendJson(response, 200, {
        revision_id: revisionId,
        indicators: runtime?.indicatorVisuals ?? [],
      });
    } catch (error) {
      sendJson(response, 422, {
        error:
          error instanceof Error
            ? error.message
            : "Could not load revision visuals",
      });
    }
    return;
  }

  const fileMatch = /^\/workspace\/files\/(indicators|strategy)$/.exec(
    url.pathname,
  );
  if (fileMatch && request.method === "PUT") {
    const body = await readJsonBody(request);
    if (typeof body.content !== "string") {
      sendJson(response, 400, { error: "content must be a string" });
      return;
    }
    if (Buffer.byteLength(body.content, "utf8") > MAX_SOURCE_BYTES) {
      sendJson(response, 413, { error: "Source file exceeds the 256 KiB limit" });
      return;
    }
    await writeDraft(fileMatch[1]!, body.content);
    sendJson(response, 200, { saved: true, file: fileMatch[1] });
    return;
  }

  if (url.pathname === "/workspace/aggregator" && request.method === "PUT") {
    const body = await readJsonBody(request);
    try {
      const timeframes = normalizeAggregatorTimeframes(body.timeframes);
      await atomicWrite(
        join(DRAFT_DIR, "aggregator.json"),
        JSON.stringify({ timeframes }),
      );
      sendJson(response, 200, { saved: true, aggregator: { timeframes } });
    } catch (error) {
      sendJson(response, 400, {
        error:
          error instanceof Error
            ? error.message
            : "Invalid aggregator timeframes",
      });
    }
    return;
  }

  if (url.pathname === "/workspace/validate" && request.method === "POST") {
    const draft = await readDraft();
    const errors = await validateSources(
      draft.indicators,
      draft.strategy,
      draft.aggregator.timeframes,
    );
    sendJson(response, 200, {
      valid: errors.length === 0,
      errors,
    });
    return;
  }

  if (url.pathname === "/workspace/apply" && request.method === "POST") {
    const body = await readJsonBody(request);
    const idempotencyKeyPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      body.idempotency_key !== undefined &&
      (typeof body.idempotency_key !== "string" ||
        !idempotencyKeyPattern.test(body.idempotency_key))
    ) {
      sendJson(response, 400, { error: "idempotency_key must be a UUID" });
      return;
    }
    const idempotencyKey =
      typeof body.idempotency_key === "string"
        ? body.idempotency_key
        : randomUUID();
    const symbol =
      typeof body.symbol === "string" && body.symbol.trim()
        ? body.symbol.trim().toUpperCase()
        : await activeSymbol();
    const previousBacktest = await activeBacktest().catch(() => null);
    const draft = await readDraft();
    const errors = await validateSources(
      draft.indicators,
      draft.strategy,
      draft.aggregator.timeframes,
    );
    if (errors.length > 0) {
      sendJson(response, 422, { error: "Validation failed", errors });
      return;
    }

    const revisionId = hashUserSources(
      draft.indicators,
      draft.strategy,
      draft.aggregator.timeframes,
    );
    await writeRevision(revisionId, draft);

    try {
      // Loading the candidate catches incorrect exports before Master changes
      // the active backtest. The runtime itself is tenant-sandboxed.
      await loadUserRuntime(revisionId, { rejectBuiltInConflicts: true });
      const backtest = await createBacktest(
        symbol,
        revisionId,
        idempotencyKey,
      );
      sendJson(response, 200, { revision_id: revisionId, backtest });
    } catch (error) {
      // Activation is persisted before Master waits for the Engine's initial
      // state. If that wait or its response times out, reconcile the active
      // backtest before reporting failure so the UI does not roll back only
      // the draft while leaving the new revision active.
      const active = await activeBacktest().catch(() => null);
      if (
        active !== null &&
        active.backtest_id !== previousBacktest?.backtest_id &&
        active.revision_id === revisionId &&
        active.symbol === symbol
      ) {
        sendJson(response, 200, { revision_id: revisionId, backtest: active });
        return;
      }
      sendJson(response, active === null ? 503 : 422, {
        error:
          error instanceof Error
            ? error.message
            : "Could not activate this revision",
        ...(active === null ? { activation_unknown: true } : {}),
      });
    }
    return;
  }

  sendJson(response, 404, { error: "Workspace route not found" });
}

async function readDraft(): Promise<WorkspaceDraft> {
  const aggregator = await readAggregatorDraft();
  const [savedIndicators, savedStrategy] = await Promise.all([
    readDraftFile(
      "indicators",
      createDefaultIndicatorSource(aggregator.timeframes),
    ),
    readDraftFile("strategy", createDefaultStrategySource(aggregator.timeframes)),
  ]);
  const strategy = migrateLegacyStarterStrategyNames(savedStrategy);
  const starterIndicators =
    strategy === savedStrategy
      ? savedIndicators
      : migrateLegacyStarterIndicatorNames(savedIndicators);
  const indicators = migrateLegacyDefaultIndicatorSource(
    migrateLegacyIndicatorVisualExample(starterIndicators),
  );
  await Promise.all([
    indicators === savedIndicators
      ? Promise.resolve()
      : writeDraft("indicators", indicators),
    strategy === savedStrategy
      ? Promise.resolve()
      : writeDraft("strategy", strategy),
  ]);
  return {
    files: [
      { id: "indicators", name: "indicators.ts" },
      { id: "strategy", name: "strategy.ts" },
    ],
    indicators,
    strategy,
    aggregator,
  };
}

export function migrateLegacyIndicatorVisualExample(source: string): string {
  const marker = "const exampleIndicators: BacktestIndicatorCalculator[] = [";
  const start = source.indexOf(marker);
  if (start < 0) return source;

  const end = generatedIndicatorExampleEnd(source, start);
  if (end < 0) return source;

  const example = source.slice(start, end);
  if (
    !/name:\s*"ema-20"/.test(example) ||
    !/update\s*\(\s*bar\s*,\s*previousState\s*\)/.test(example)
  ) {
    return source;
  }

  const lineEnding = source.includes("\r\n") ? "\r\n" : "\n";
  const migratedExample = example.replace(
    /^([ \t]*)(timeframe:\s*"[^"]+",)[ \t]*\r?\n(?![ \t]*visual\s*:)/gm,
    (_match, indentation: string, timeframe: string) =>
      `${indentation}${timeframe}${lineEnding}${indentation}visual: { kind: "line", color: "#f59e0b", lineWidth: 2 },${lineEnding}`,
  );
  if (migratedExample === example) return source;

  return `${source.slice(0, start)}${migratedExample}${source.slice(end)}`;
}

export function migrateLegacyDefaultIndicatorSource(source: string): string {
  const starterHeader =
    "// Indicadores del starter EMA 55/200 y precios auxiliares para el stop-loss.";
  const isLegacyEmaStarter =
    source.startsWith(starterHeader) &&
    source.includes(
      "const starterIndicators: BacktestIndicatorCalculator[] = [",
    ) &&
    source.includes("return starterIndicators;") &&
    source.includes('name: "starter-ema-55"') &&
    source.includes('name: "starter-ema-200"') &&
    source.includes('name: "starter-close-price"') &&
    source.includes('name: "starter-source-low"');
  if (isLegacyEmaStarter) {
    const indicatorNames = [...source.matchAll(/name:\s*"([^"]+)"/g)].map(
      (match) => match[1],
    );
    if (
      indicatorNames.length >= 4 &&
      indicatorNames.every((name) =>
        [
          "starter-ema-55",
          "starter-ema-200",
          "starter-close-price",
          "starter-source-low",
        ].includes(name ?? ""),
      )
    ) {
      return createDefaultIndicatorSource([]);
    }
  }

  const legacyExampleHeaders = [
    "// Ejemplo: EMA 20 independiente para cada timeframe.",
    "// Sin indicadores activos por defecto: el gráfico muestra OHLC.",
  ];
  const isLegacyEmaExample =
    legacyExampleHeaders.some((header) => source.startsWith(header)) &&
    source.includes("export function createIndicators()") &&
    source.includes('name: "ema-20"');
  if (isLegacyEmaExample) {
    const exampleNames = [...source.matchAll(/name:\s*"([^"]+)"/g)].map(
      (match) => match[1],
    );
    if (
      exampleNames.length > 0 &&
      exampleNames.every((name) => name === "ema-20")
    ) {
      return createDefaultIndicatorSource([]);
    }
  }

  const mixedStarterHeader =
    "// EMA 20 y EMA 55 activas para los timeframes seleccionados.";
  const isLegacyMixedEmaStarter =
    source.startsWith(mixedStarterHeader) &&
    source.includes(
      "const exampleIndicators: BacktestIndicatorCalculator[] = [",
    ) &&
    source.includes("return exampleIndicators;");
  if (!isLegacyMixedEmaStarter) return source;

  const mixedNames = [...source.matchAll(/name:\s*"([^"]+)"/g)].map(
    (match) => match[1],
  );
  if (
    mixedNames.includes("ema-20") &&
    mixedNames.includes("starter-ema-55") &&
    mixedNames.every(
      (name) => name === "ema-20" || name === "starter-ema-55",
    )
  ) {
    return createDefaultIndicatorSource([]);
  }

  return source;
}

export function migrateLegacyStarterIndicatorNames(source: string): string {
  const marker = "const exampleIndicators: BacktestIndicatorCalculator[] = [";
  const start = source.indexOf(marker);
  if (start < 0 || !source.includes("return exampleIndicators")) return source;

  const end = generatedIndicatorExampleEnd(source, start);
  if (end < 0) return source;

  const example = source.slice(start, end);
  if (
    !/name:\s*"ema-55"/.test(example) ||
    !/update\s*\(\s*bar\s*,\s*previousState\s*\)/.test(example)
  ) {
    return source;
  }

  const migratedExample = example.replace(
    /(name:\s*)"ema-55"/g,
    '$1"starter-ema-55"',
  );
  if (migratedExample === example) return source;
  return `${source.slice(0, start)}${migratedExample}${source.slice(end)}`;
}

export function migrateLegacyStarterStrategyNames(source: string): string {
  if (
    !source.includes(
      "// Estrategia básica: compra cruce EMA 20 sobre EMA 55",
    ) ||
    !source.includes('strategy: "ema-crossover-basic"') ||
    !source.includes('value.name === "ema-55"')
  ) {
    return source;
  }

  return source.replaceAll(
    'value.name === "ema-55"',
    'value.name === "starter-ema-55"',
  );
}

function generatedIndicatorExampleEnd(source: string, start: number): number {
  const match = /\r?\n[ \t]*\];/g;
  match.lastIndex = start;
  return match.exec(source)?.index ?? -1;
}

function exampleTimeframes(timeframes: readonly number[]): string[] {
  const configured = normalizeAggregatorTimeframes(timeframes).map(formatTimeframe);
  return configured.slice(0, 2);
}

export function createDefaultIndicatorSource(
  _timeframes: readonly number[],
): string {
  return `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
}
`;
}

export function createDefaultStrategySource(
  timeframes: readonly number[],
): string {
  const exampleFrames = exampleTimeframes(timeframes);
  const triggerTimeframe = exampleFrames[0]!;
  return `// Estrategia EMA Cross 55/200 long-only con stop-loss del 1%.
const TRIGGER_TIMEFRAME = ${JSON.stringify(triggerTimeframe)};
const STOP_LOSS_PERCENT = -1;
const STRATEGY_NAME = "ema-cross-55-200";

type EmaPoint = {
  fast: number;
  slow: number;
  close: number;
  completedAtIndex: number;
};

export function createStrategy(): BacktestStrategy {
  let previous: EmaPoint | null = null;
  let entryPrice: number | null = null;

  return {
    update(values) {
      let fast: number | null = null;
      let slow: number | null = null;
      let close: number | null = null;
      let sourceLow: number | null = null;
      let sourceLowIndex: number | null = null;
      let fastIndex: number | null = null;
      let slowIndex: number | null = null;
      let closeIndex: number | null = null;

      for (const value of values) {
        if (
          value.name === "starter-source-low" &&
          value.timeframe === "1m" &&
          value.value !== null &&
          Number.isFinite(value.value)
        ) {
          sourceLow = value.value;
          sourceLowIndex = value.completedAtIndex;
        }
        if (
          value.timeframe !== TRIGGER_TIMEFRAME ||
          value.value === null ||
          !Number.isFinite(value.value)
        ) {
          continue;
        }

        if (value.name === "starter-ema-55") {
          fast = value.value;
          fastIndex = value.completedAtIndex;
        } else if (value.name === "starter-ema-200") {
          slow = value.value;
          slowIndex = value.completedAtIndex;
        } else if (value.name === "starter-close-price") {
          close = value.value;
          closeIndex = value.completedAtIndex;
        }
      }

      if (
        entryPrice !== null &&
        sourceLow !== null &&
        sourceLowIndex !== null &&
        sourceLow <= entryPrice * (1 + STOP_LOSS_PERCENT / 100) &&
        previous !== null
      ) {
        const stopPoint = {
          ...previous,
          completedAtIndex: sourceLowIndex,
        };
        entryPrice = null;
        return [createSignal("sell", stopPoint, "stop-loss", undefined, "1m")];
      }

      if (
        fast === null ||
        slow === null ||
        close === null ||
        fastIndex === null ||
        fastIndex !== slowIndex ||
        fastIndex !== closeIndex
      ) {
        return [];
      }

      const current = { fast, slow, close, completedAtIndex: fastIndex };
      const previousPoint = previous;
      if (
        previousPoint !== null &&
        current.completedAtIndex <= previousPoint.completedAtIndex
      ) {
        return [];
      }
      previous = current;

      if (previousPoint === null) return [];
      const crossedUp =
        previousPoint.fast <= previousPoint.slow &&
        current.fast > current.slow;
      const crossedDown =
        previousPoint.fast >= previousPoint.slow &&
        current.fast < current.slow;

      if (entryPrice === null && crossedUp) {
        entryPrice = current.close;
        return [
          createSignal("buy", current, "cross-up", STOP_LOSS_PERCENT),
        ];
      }
      if (entryPrice !== null && crossedDown) {
        entryPrice = null;
        return [createSignal("sell", current, "cross-down")];
      }
      return [];
    },

    applyOldState(state) {
      if (
        state !== null &&
        typeof state === "object" &&
        !Array.isArray(state)
      ) {
        const saved = state as {
          previous?: unknown;
          entryPrice?: unknown;
        };
        if (
          (saved.previous === null || isEmaPoint(saved.previous)) &&
          (saved.entryPrice === null ||
            (typeof saved.entryPrice === "number" &&
              Number.isFinite(saved.entryPrice)))
        ) {
          previous =
            saved.previous === null
              ? null
              : { ...(saved.previous as EmaPoint) };
          entryPrice = saved.entryPrice as number | null;
          return;
        }
      }
      previous = null;
      entryPrice = null;
    },

    getOldState() {
      return {
        previous: previous === null ? null : { ...previous },
        entryPrice,
      };
    },
  };
}

function createSignal(
  action: "buy" | "sell",
  point: EmaPoint,
  reason: string,
  stopLossPercent?: number,
  timeframe: BacktestTimeframe = TRIGGER_TIMEFRAME,
): BacktestSignal {
  const signal: BacktestSignal = {
    id: \`ema-cross-55-200:\${point.completedAtIndex}:\${reason}\`,
    strategy: STRATEGY_NAME,
    action,
    timeframe,
    completedAtIndex: point.completedAtIndex,
    fastValue: point.fast,
    slowValue: point.slow,
  };
  return stopLossPercent === undefined
    ? signal
    : { ...signal, stopLossPercent };
}

function isEmaPoint(value: unknown): value is EmaPoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const point = value as Record<string, unknown>;
  return (
    typeof point.fast === "number" &&
    Number.isFinite(point.fast) &&
    typeof point.slow === "number" &&
    Number.isFinite(point.slow) &&
    typeof point.close === "number" &&
    Number.isFinite(point.close) &&
    Number.isSafeInteger(point.completedAtIndex)
  );
}
`;
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

async function readAggregatorDraft(): Promise<{ timeframes: number[] }> {
  try {
    const raw = await readFile(join(DRAFT_DIR, "aggregator.json"), "utf8");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) throw new Error("Invalid aggregator draft");
    return { timeframes: normalizeAggregatorTimeframes(value.timeframes) };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { timeframes: [...DEFAULT_AGGREGATOR_TIMEFRAMES] };
    }
    throw error;
  }
}

async function readDraftFile(
  name: "indicators" | "strategy",
  fallback: string,
): Promise<string> {
  try {
    return await readFile(join(DRAFT_DIR, `${name}.ts`), "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeDraft(
  name: string,
  content: string,
): Promise<void> {
  const destination = join(DRAFT_DIR, `${name}.ts`);
  await atomicWrite(destination, content);
}

async function writeRevision(
  revisionId: string,
  draft: WorkspaceDraft,
): Promise<void> {
  const destination = join(REVISION_DIR, revisionId);
  const temporary = join(REVISION_DIR, `.tmp-${revisionId}-${randomUUID()}`);
  await mkdir(temporary, { recursive: true });
  try {
    const [indicatorsJavaScript, strategyJavaScript] = await Promise.all([
      transpile(draft.indicators),
      transpile(draft.strategy),
    ]);
    await Promise.all([
      writeFile(join(temporary, "indicators.ts"), draft.indicators, {
        mode: 0o600,
      }),
      writeFile(join(temporary, "strategy.ts"), draft.strategy, {
        mode: 0o600,
      }),
      writeFile(
        join(temporary, "aggregator.json"),
        JSON.stringify({
          timeframes: normalizeAggregatorTimeframes(draft.aggregator.timeframes),
        }),
        { mode: 0o600 },
      ),
      writeFile(
        join(temporary, "indicators.mjs"),
        indicatorsJavaScript,
        { mode: 0o600 },
      ),
      writeFile(
        join(temporary, "strategy.mjs"),
        strategyJavaScript,
        { mode: 0o600 },
      ),
    ]);
    try {
      await readFile(join(destination, "indicators.mjs"));
      await rm(temporary, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export async function validateSources(
  indicators: string,
  strategy: string,
  aggregatorTimeframes: unknown = DEFAULT_AGGREGATOR_TIMEFRAMES,
): Promise<string[]> {
  let timeframes: number[];
  try {
    timeframes = normalizeAggregatorTimeframes(aggregatorTimeframes);
  } catch (error) {
    return [
      error instanceof Error ? `Aggregator: ${error.message}` : "Invalid aggregator timeframes",
    ];
  }
  const errors = sourceDiagnostics(indicators, strategy);
  if (errors.length > 0) return errors;

  const directory = join(VALIDATION_DIR, randomUUID());
  await mkdir(directory, { recursive: true });
  try {
    await Promise.all([
      writeFile(join(directory, "indicators.ts"), indicators, { mode: 0o600 }),
      writeFile(join(directory, "strategy.ts"), strategy, { mode: 0o600 }),
      writeFile(
        join(directory, "aggregator.json"),
        JSON.stringify({ timeframes }),
        { mode: 0o600 },
      ),
      writeFile(
        join(directory, "backtest-sdk.d.ts"),
        backtestSdkTypes(timeframes),
        { mode: 0o600 },
      ),
      writeFile(
        join(directory, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            skipLibCheck: true,
            types: [],
          },
          files: ["backtest-sdk.d.ts", "indicators.ts", "strategy.ts"],
        }),
        { mode: 0o600 },
      ),
    ]);
    const result = await runTypeScriptCheck(directory);
    return result.length === 0
      ? []
      : result.map((line) => `TypeScript: ${line}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function backtestSdkTypes(timeframes: readonly number[]): string {
  const allowedTimeframes = [
    DEFAULT_CHART_TIMEFRAME,
    ...timeframes.map(formatTimeframe),
  ].map((timeframe) => JSON.stringify(timeframe));
  const timeframeType =
    allowedTimeframes.length === 0 ? "never" : allowedTimeframes.join(" | ");
  return `
type BacktestTimeframe = ${timeframeType};
interface BacktestBar {
  time: number; open: number; high: number; low: number; close: number; volume: number;
}
interface BacktestIndicatorValue {
  name: string; timeframe: BacktestTimeframe; value: number | null; completedAtIndex: number;
}
interface BacktestIndicatorCalculator {
  name: string;
  timeframe: BacktestTimeframe;
  visual?: BacktestIndicatorVisual;
  update(bar: BacktestBar, previousState: unknown): { value: number | null; state: unknown };
}
type BacktestIndicatorVisualKind = "line" | "step" | "dots";
interface BacktestIndicatorVisual {
  kind?: BacktestIndicatorVisualKind;
  color?: string;
  lineWidth?: number;
  layer?: "background" | "foreground";
  priceTagColor?: string;
}
interface BacktestSignal {
  id: string; strategy: string; action: "buy" | "sell"; timeframe: BacktestTimeframe;
  completedAtIndex: number; fastValue: number; slowValue: number;
  stopLossPercent?: number;
}
interface BacktestStrategy {
  update(values: readonly BacktestIndicatorValue[]): BacktestSignal[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
}
`;
}

async function runTypeScriptCheck(directory: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSC_PATH, "--project", directory], {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, 15_000);
    timeout.unref();
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      const output = Buffer.concat([...stdout, ...stderr])
        .toString("utf8")
        .trim();
      if (code === 0) {
        resolve([]);
      } else if (code === null) {
        resolve(["type check timed out"]);
      } else {
        resolve(output ? output.split(/\r?\n/) : [`tsc exited with code ${code}`]);
      }
    });
  });
}

function sourceDiagnostics(indicators: string, strategy: string): string[] {
  const errors = [
    ...sourceDiagnosticsForFile(indicators, "indicators.ts"),
    ...sourceDiagnosticsForFile(strategy, "strategy.ts"),
  ];
  return errors;
}

function sourceDiagnosticsForFile(source: string, fileName: string): string[] {
  const diagnostics: string[] = [];
  if (
    /^\s*import\s/m.test(source) ||
    /\bimport\s*\(/.test(source) ||
    /^\s*export\s+.*\sfrom\s/m.test(source)
  ) {
    diagnostics.push(
      `${fileName}: runtime imports/re-exports are not supported; keep the module self-contained`,
    );
  }
  const factory =
    fileName === "indicators.ts" ? "createIndicators" : "createStrategy";
  if (
    !new RegExp(`export\\s+function\\s+${factory}\\s*\\(`).test(source) &&
    !new RegExp(`export\\s+const\\s+${factory}\\s*=`).test(source)
  ) {
    diagnostics.push(`${fileName}: export the required ${factory}() function`);
  }
  try {
    transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
  } catch (error) {
    if (error && typeof error === "object" && "errors" in error) {
      const esbuildErrors = (error as { errors: Array<{ text: string; location?: { line: number; column: number } }> }).errors;
      diagnostics.push(
        ...esbuildErrors.map(({ text, location }) =>
          location
            ? `${fileName}:${location.line}:${location.column + 1}: ${text}`
            : `${fileName}: ${text}`,
        ),
      );
    } else {
      diagnostics.push(
        `${fileName}: ${error instanceof Error ? error.message : "Syntax error"}`,
      );
    }
  }
  return diagnostics;
}

async function transpile(source: string): Promise<string> {
  const result = await transform(source, {
    loader: "ts",
    format: "esm",
    target: "es2022",
  });
  return result.code;
}

async function activeSymbol(): Promise<string> {
  const active = await activeBacktest();
  return active?.symbol ?? DEFAULT_SYMBOL;
}

async function activeBacktest(): Promise<{
  [key: string]: unknown;
  backtest_id: string | null;
  revision_id: string;
  symbol: string | null;
} | null> {
  const response = await fetch(`${masterUrl()}/master/status`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Could not read the active backtest");
  const body: unknown = await response.json();
  if (
    !isRecord(body) ||
    (body.backtest_id !== null && typeof body.backtest_id !== "string") ||
    typeof body.revision_id !== "string" ||
    (body.symbol !== null && typeof body.symbol !== "string")
  ) {
    return null;
  }
  return body as {
    [key: string]: unknown;
    backtest_id: string | null;
    revision_id: string;
    symbol: string | null;
  };
}

async function createBacktest(
  symbol: string,
  revisionId: string,
  idempotencyKey: string,
): Promise<unknown> {
  const response = await fetch(`${masterUrl()}/master/create-backtest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      symbol,
      revision_id: revisionId,
      idempotency_key: idempotencyKey,
    }),
    signal: AbortSignal.timeout(35_000),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === "string"
        ? body.error
        : `Master returned HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

function masterUrl(): string {
  return process.env.MASTER_URL ?? "http://127.0.0.1:3000";
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_SOURCE_BYTES + 1024) {
      throw new WorkspaceHttpError(413, "Request body exceeds the allowed size");
    }
    chunks.push(buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new WorkspaceHttpError(400, "Request body must be valid JSON");
  }
  if (!isRecord(value)) throw new Error("Request body must be a JSON object");
  return value;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

class WorkspaceHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceHttpError";
  }
}
