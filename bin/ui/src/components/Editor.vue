<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import * as monaco from "monaco-editor/editor/editor.api";
import * as monacoTypeScript from "monaco-editor/languages/features/typescript/register";
import "monaco-editor/editor/contrib/find/browser/findController";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TypeScriptWorker from "monaco-editor/language/typescript/ts.worker?worker";
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/languages/definitions/css/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/language/typescript/monaco.contribution";
import "monaco-editor/language/css/monaco.contribution";
import "monaco-editor/language/html/monaco.contribution";
import "monaco-editor/language/json/monaco.contribution";
import "../../node_modules/monaco-editor/min/vs/editor/editor.main.css";
import type { DropdownMenuItem } from "@nuxt/ui";
import { COLOR_THEME } from "../../../shared/theme/colors";
import { INDICATOR_VISUAL_TYPE_DECLARATIONS } from "@open-charts/visual";
import {
  EDITOR_PRESET_OPTIONS,
  EDITOR_PRESETS,
  type EditorPresetId,
} from "@/components/editor-presets";
import {
  applyWorkspace,
  getWorkspaceDraft,
  saveWorkspaceAggregator,
  saveWorkspaceFile,
  validateWorkspace,
  WorkspaceError,
  type WorkspaceAggregator,
  type WorkspaceFileId,
} from "@/services/workspace";

interface AgentMessage {
  id: string;
  role: "user" | "assistant";
  parts: { type: "text"; text: string }[];
}

type FloatingSize = "medium" | "large";

const FLOATING_SIZE_OPTIONS: {
  value: FloatingSize;
  label: string;
  icon: string;
}[] = [
  { value: "medium", label: "Medium", icon: "i-lucide-square" },
  { value: "large", label: "Large", icon: "i-lucide-maximize-2" },
];
const FLOATING_SIZE_DIMENSIONS: Record<
  FloatingSize,
  { width: number; height: number }
> = {
  medium: { width: 360, height: 640 },
  large: { width: 450, height: 800 },
};

const props = defineProps<{
  open: boolean;
  backtestBusy?: boolean;
  deferApply?: boolean;
  beforeApply?: () => Promise<void>;
  aggregatorTimeframes: number[];
}>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  "update:aggregatorTimeframes": [timeframes: number[]];
  "dirty-change": [dirty: boolean];
  applied: [backtestId: string];
  prepared: [];
}>();

const isOpen = computed({
  get: () => props.open,
  set: (value: boolean) => {
    if (!value && busy.value) {
      statusKind.value = "info";
      statusMessage.value = "Wait for the current operation to finish.";
      return;
    }
    if (!value && dirty.value) {
      closeConfirmationOpen.value = true;
      return;
    }
    emit("update:open", value);
  },
});
const editorHost = ref<HTMLDivElement | null>(null);
const activeTab = ref<"agent" | "code">("agent");
const activeFile = ref<WorkspaceFileId>("indicators");
const selectedPreset = ref<EditorPresetId | undefined>();
const editorTabs = computed(() => [
  { label: "Agent", icon: "i-lucide-bot", value: "agent" },
  { label: "Code", icon: "i-lucide-code-xml", value: "code" },
]);
const fileTabs = computed(() => [
  {
    label: `indicators.ts${sources.indicators !== savedSources.indicators ? " •" : ""}`,
    value: "indicators",
  },
  {
    label: `strategy.ts${sources.strategy !== savedSources.strategy ? " •" : ""}`,
    value: "strategy",
  },
]);
const aggregatorTimeframes = computed({
  get: () => props.aggregatorTimeframes,
  set: (timeframes: number[]) =>
    emit("update:aggregatorTimeframes", timeframes),
});
const sources = reactive<Record<WorkspaceFileId, string>>({
  indicators: "",
  strategy: "",
});
const savedSources = reactive<Record<WorkspaceFileId, string>>({
  indicators: "",
  strategy: "",
});
const savedAggregatorTimeframes = ref<number[]>([5, 15, 60]);
const hasTimeframes = computed(() => aggregatorTimeframes.value.length > 0);
const dirty = computed(
  () =>
    sources.indicators !== savedSources.indicators ||
    sources.strategy !== savedSources.strategy ||
    !sameTimeframes(aggregatorTimeframes.value, savedAggregatorTimeframes.value),
);
const busy = ref(false);
const closeConfirmationOpen = ref(false);
const statusMessage = ref("");
const diagnostics = ref<string[]>([]);
const statusKind = ref<"success" | "error" | "info">("info");
const agentInput = ref("");
const agentStatus = ref<"ready" | "submitted">("ready");
const agentMessages = ref<AgentMessage[]>([
  {
    id: "agent-welcome",
    role: "assistant",
    parts: [
      {
        type: "text",
        text: "¡Hola! Puedo orientarte sobre cómo configurar indicadores, estrategias y validar los cambios de tu backtest. ¿Qué quieres hacer?",
      },
    ],
  },
]);
const agentSuggestions = [
  "¿Cómo creo un indicador?",
  "¿Qué debe devolver la estrategia?",
  "¿Cómo aplico mis cambios?",
];
const panelWidth = ref(
  typeof window === "undefined" ? 800 : Math.round(window.innerWidth * 0.38),
);
const isFloating = ref(false);
const floatingSize = ref<FloatingSize>("medium");
const floatingPanel = reactive({
  top: 64,
  right: 24,
  width: FLOATING_SIZE_DIMENSIONS.medium.width,
  height: FLOATING_SIZE_DIMENSIONS.medium.height,
});
const floatingEditorMenuItems = computed<DropdownMenuItem[][]>(() => {
  const groups: DropdownMenuItem[][] = [];
  if (activeTab.value === "code") {
    groups.push([
      {
        label: "Load preset",
        icon: "i-lucide-list-plus",
        disabled: busy.value,
        children: [
          EDITOR_PRESET_OPTIONS.map((option) => ({
            label: option.label,
            onSelect: () => {
              selectedPreset.value = option.value;
            },
          })),
        ],
      },
    ]);
  }
  groups.push([
    {
      label: "Dock editor",
      icon: "i-lucide-panel-right",
      onSelect: toggleFloating,
    },
    {
      label: "Close editor",
      icon: "i-lucide-x",
      onSelect: () => {
        isOpen.value = false;
      },
    },
  ]);
  return groups;
});

let editorInstance: monaco.editor.IStandaloneCodeEditor | undefined;
let resizeCleanup: (() => void) | undefined;
let sdkTypes: monaco.IDisposable | undefined;
let agentReplyTimeout: number | undefined;
const models = new Map<WorkspaceFileId, monaco.editor.ITextModel>();

function clampPanelWidth(width: number) {
  const maxWidth = window.innerWidth;
  return Math.min(maxWidth, Math.max(Math.min(520, maxWidth), width));
}

function updatePanelWidthStyle(width: number) {
  document.documentElement.style.setProperty("--editor-panel-width", `${width}px`);
}

function updateFloatingPanelStyle() {
  if (typeof document === "undefined") return;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--editor-floating-top", `${floatingPanel.top}px`);
  rootStyle.setProperty("--editor-floating-right", `${floatingPanel.right}px`);
  rootStyle.setProperty("--editor-floating-width", `${floatingPanel.width}px`);
  rootStyle.setProperty("--editor-floating-height", `${floatingPanel.height}px`);
}

function clampFloatingPanel() {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const preset = FLOATING_SIZE_DIMENSIONS[floatingSize.value];
  const scale = Math.min(
    1,
    Math.max(0, viewportWidth - 16) / preset.width,
    Math.max(0, viewportHeight - 16) / preset.height,
  );
  floatingPanel.width = preset.width * scale;
  floatingPanel.height = preset.height * scale;
  floatingPanel.right = Math.max(
    8,
    Math.min(
      floatingPanel.right,
      Math.max(8, viewportWidth - floatingPanel.width - 8),
    ),
  );
  floatingPanel.top = Math.max(
    8,
    Math.min(
      floatingPanel.top,
      Math.max(8, viewportHeight - floatingPanel.height - 8),
    ),
  );
}

function applyFloatingSize(size: FloatingSize) {
  floatingSize.value = size;
  clampFloatingPanel();
}

function setFloatingSize(size: FloatingSize) {
  applyFloatingSize(size);
  nextTick(() => requestAnimationFrame(() => editorInstance?.layout()));
}

function toggleFloating() {
  isFloating.value = !isFloating.value;
  if (isFloating.value) clampFloatingPanel();
  nextTick(() => requestAnimationFrame(() => editorInstance?.layout()));
}

function modelForFile(file: WorkspaceFileId): monaco.editor.ITextModel {
  const existing = models.get(file);
  if (existing) return existing;
  const model = monaco.editor.createModel(
    sources[file],
    "typescript",
    monaco.Uri.parse(`backtest://workspace/${file}.ts`),
  );
  model.onDidChangeContent(() => {
    sources[file] = model.getValue();
    diagnostics.value = [];
    statusMessage.value = "";
  });
  models.set(file, model);
  return model;
}

function selectFile(file: WorkspaceFileId) {
  activeFile.value = file;
  if (editorInstance) editorInstance.setModel(modelForFile(file));
}

function applyPreset(presetId: EditorPresetId) {
  const preset = EDITOR_PRESETS[presetId];
  sources.indicators = preset.indicators;
  sources.strategy = preset.strategy;
  for (const [id, model] of models) {
    model.setValue(sources[id]);
  }
  if (editorInstance) editorInstance.setModel(modelForFile(activeFile.value));

  if (preset.timeframes !== null) {
    aggregatorTimeframes.value = normalizeTimeframes([
      ...aggregatorTimeframes.value,
      ...preset.timeframes,
    ]);
  }

  diagnostics.value = [];
  statusKind.value = "info";
  statusMessage.value = `${preset.label} preset loaded; current indicator and strategy code was replaced. Review and validate it before applying.`;
}

async function loadDraft() {
  busy.value = true;
  statusMessage.value = "";
  try {
    const draft = await getWorkspaceDraft();
    sources.indicators = draft.indicators;
    sources.strategy = draft.strategy;
    savedSources.indicators = draft.indicators;
    savedSources.strategy = draft.strategy;
    savedAggregatorTimeframes.value = [...draft.aggregator.timeframes];
    for (const [id, model] of models) {
      model.setValue(sources[id]);
    }
    if (editorInstance) editorInstance.setModel(modelForFile(activeFile.value));
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

async function persistDraft() {
  for (const id of ["indicators", "strategy"] as const) {
    if (sources[id] === savedSources[id]) continue;
    await saveWorkspaceFile(id, sources[id]);
    savedSources[id] = sources[id];
  }
  const aggregator: WorkspaceAggregator = {
    timeframes: normalizeTimeframes(aggregatorTimeframes.value),
  };
  if (!sameTimeframes(aggregator.timeframes, savedAggregatorTimeframes.value)) {
    await saveWorkspaceAggregator(aggregator);
    savedAggregatorTimeframes.value = [...aggregator.timeframes];
  }
}

async function saveDraft() {
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    statusKind.value = "success";
    statusMessage.value = "Draft saved to your workspace.";
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

async function saveAndClose() {
  if (busy.value) return;
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    statusKind.value = "success";
    statusMessage.value = "Draft saved to your workspace.";
    closeConfirmationOpen.value = false;
    emit("update:open", false);
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

function discardAndClose() {
  if (busy.value) return;
  sources.indicators = savedSources.indicators;
  sources.strategy = savedSources.strategy;
  aggregatorTimeframes.value = [...savedAggregatorTimeframes.value];
  for (const [id, model] of models) {
    model.setValue(sources[id]);
  }
  diagnostics.value = [];
  statusMessage.value = "";
  closeConfirmationOpen.value = false;
  emit("update:open", false);
}

async function validateDraft() {
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    const result = await validateWorkspace();
    diagnostics.value = result.errors;
    statusKind.value = result.valid ? "success" : "error";
    statusMessage.value = result.valid
      ? "The revision passed validation."
      : "Fix the errors before applying.";
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

async function applyDraft() {
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    await props.beforeApply?.();
    const result = await applyWorkspace();
    const backtestId = result.backtest.backtest_id;
    if (!backtestId) throw new Error("Master did not return the applied backtest.");
    savedSources.indicators = sources.indicators;
    savedSources.strategy = sources.strategy;
    statusKind.value = "success";
    statusMessage.value = `Changes applied. Revision ${result.revision_id.slice(0, 12)}…; the backtest was restarted.`;
    emit("applied", backtestId);
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

async function prepareDraft() {
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    const result = await validateWorkspace();
    diagnostics.value = result.errors;
    statusKind.value = result.valid ? "success" : "error";
    statusMessage.value = result.valid
      ? "Configuration saved and validated. It will be applied when the backtest starts."
      : "Fix the errors before starting the backtest.";
    if (result.valid) emit("prepared");
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

function showError(error: unknown) {
  diagnostics.value =
    error instanceof WorkspaceError ? error.diagnostics : [];
  statusKind.value = "error";
  statusMessage.value =
    error instanceof Error ? error.message : "Unexpected error";
}

function addAgentMessage(role: AgentMessage["role"], text: string) {
  agentMessages.value.push({
    id: `agent-${Date.now()}-${agentMessages.value.length}`,
    role,
    parts: [{ type: "text", text }],
  });
}

function agentReply(question: string): string {
  const normalized = question
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (/indicador|indicator|ema|media movil|marca|marcador/.test(normalized)) {
    return "En indicators.ts, createIndicators() devuelve una lista de calculadores. Cada uno define un name, un timeframe configurado para el backtest y un update(bar, previousState) que devuelve { value, state }. Si quieres anotar un evento, añade markers: [{ position: 'aboveBar', shape: 'circle', color: '#089981' }]. Usa position 'atPrice' junto con price para anclarlo a un precio exacto. Se permiten hasta 16 marcas por actualización.";
  }
  if (/estrategia|strategy|senal|signal/.test(normalized)) {
    return "En strategy.ts, createStrategy() devuelve un objeto con update(values), applyOldState(state) y getOldState(). update debe devolver intenciones StrategyOrderIntent con side, effect y type (market, limit o stop). La configuración execution.pyramiding permite activar entradas escalonadas; está desactivada por defecto.";
  }
  if (/timeframe|time frame|intervalo|marco temporal|periodo/.test(normalized)) {
    return "Cada indicador debe usar exactamente uno de los timeframes configurados para el backtest (por ejemplo, 5m o 1h). Comprueba que el valor de timeframe en indicators.ts coincida con uno de ellos; la validación del workspace detecta los que no estén disponibles.";
  }
  if (/validar|validation|error|aplicar|guardar|reiniciar/.test(normalized)) {
    return "Pulsa Validate para guardar el borrador y ver los errores de configuración. Cuando la validación pase, Apply guarda una revisión y reinicia el backtest con esos cambios. Si estás preparando un backtest nuevo, usa Save and go back.";
  }
  if (/stop.?loss|riesgo|perdida/.test(normalized)) {
    return "Las intenciones StrategyOrderIntent de compra pueden incluir stopLossPercent como porcentaje negativo respecto al precio de ejecución. Por ejemplo, -1 coloca el stop-loss un 1% por debajo. La propiedad es opcional y se guarda por tramo.";
  }

  return "Puedo ayudar con indicadores, estrategias, timeframes, stop-loss y validación del workspace. Este asistente funciona en modo local con respuestas orientativas; todavía no está conectado a un modelo de IA.";
}

function sendAgentMessage() {
  const text = agentInput.value.trim();
  if (!text || agentStatus.value !== "ready") return;

  agentInput.value = "";
  addAgentMessage("user", text);
  agentStatus.value = "submitted";
  agentReplyTimeout = window.setTimeout(() => {
    addAgentMessage("assistant", agentReply(text));
    agentStatus.value = "ready";
    agentReplyTimeout = undefined;
  }, 300);
}

function sendAgentSuggestion(suggestion: string) {
  agentInput.value = suggestion;
  sendAgentMessage();
}

function stopAgentReply() {
  if (agentReplyTimeout !== undefined) {
    window.clearTimeout(agentReplyTimeout);
    agentReplyTimeout = undefined;
  }
  agentStatus.value = "ready";
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function normalizeTimeframes(timeframes: readonly number[]): number[] {
  return [...new Set(timeframes)].sort((left, right) => left - right);
}

function sameTimeframes(left: readonly number[], right: readonly number[]) {
  const normalizedLeft = normalizeTimeframes(left);
  const normalizedRight = normalizeTimeframes(right);
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((timeframe, index) => timeframe === normalizedRight[index])
  );
}

function beginPointerGesture(
  event: PointerEvent,
  cursor: string,
  onMove: (deltaX: number, deltaY: number) => void,
  onEnd?: () => void,
) {
  if (event.button !== 0) return;
  resizeCleanup?.();
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  const previousCursor = document.body.style.cursor;
  const previousUserSelect = document.body.style.userSelect;
  document.body.style.cursor = cursor;
  document.body.style.userSelect = "none";
  const onPointerMove = (moveEvent: PointerEvent) =>
    onMove(moveEvent.clientX - startX, moveEvent.clientY - startY);
  const onPointerUp = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
    resizeCleanup = undefined;
    onEnd?.();
  };
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  resizeCleanup = onPointerUp;
}

function beginResize(event: PointerEvent, onResize: (delta: number) => void) {
  beginPointerGesture(event, "col-resize", (deltaX) => onResize(-deltaX));
}

function startPanelResize(event: PointerEvent) {
  const startWidth = panelWidth.value;
  beginResize(event, (delta) => {
    panelWidth.value = clampPanelWidth(startWidth + delta);
  });
}

function startFloatingMove(event: PointerEvent) {
  if (!isFloating.value) return;
  if (
    event.target instanceof Element &&
    event.target.closest("button, a, input, select, textarea, [role='tab']")
  ) {
    return;
  }

  const startTop = floatingPanel.top;
  const startRight = floatingPanel.right;
  let nextTop = startTop;
  let nextRight = startRight;
  let dragFrame: number | undefined;
  const rootStyle = document.documentElement.style;
  const maxTop = Math.max(8, window.innerHeight - floatingPanel.height - 8);
  const maxRight = Math.max(8, window.innerWidth - floatingPanel.width - 8);

  beginPointerGesture(
    event,
    "grabbing",
    (deltaX, deltaY) => {
      nextTop = Math.max(8, Math.min(maxTop, startTop + deltaY));
      nextRight = Math.max(8, Math.min(maxRight, startRight - deltaX));
      if (dragFrame !== undefined) return;

      dragFrame = requestAnimationFrame(() => {
        dragFrame = undefined;
        rootStyle.setProperty("--editor-floating-drag-x", `${startRight - nextRight}px`);
        rootStyle.setProperty("--editor-floating-drag-y", `${nextTop - startTop}px`);
      });
    },
    () => {
      if (dragFrame !== undefined) cancelAnimationFrame(dragFrame);
      dragFrame = undefined;
      rootStyle.setProperty("--editor-floating-drag-x", `${startRight - nextRight}px`);
      rootStyle.setProperty("--editor-floating-drag-y", `${nextTop - startTop}px`);
      floatingPanel.top = nextTop;
      floatingPanel.right = nextRight;
      void nextTick(() => {
        requestAnimationFrame(() => {
          rootStyle.removeProperty("--editor-floating-drag-x");
          rootStyle.removeProperty("--editor-floating-drag-y");
        });
      });
    },
  );
}

function onWindowResize() {
  panelWidth.value = clampPanelWidth(panelWidth.value);
  if (isFloating.value) applyFloatingSize(floatingSize.value);
  editorInstance?.layout();
}

function refreshSdkTypes() {
  sdkTypes?.dispose();
  const timeframes = [
    "1m",
    ...normalizeTimeframes(aggregatorTimeframes.value).map(formatTimeframe),
  ];
  const timeframeType =
    timeframes.length === 0
      ? "never"
      : timeframes.map((timeframe) => JSON.stringify(timeframe)).join(" | ");
  sdkTypes = monacoTypeScript.typescriptDefaults.addExtraLib(
    `
      type BacktestTimeframe = ${timeframeType};
      interface BacktestBar { time: number; open: number; high: number; low: number; close: number; volume: number; }
      interface BacktestIndicatorValue { name: string; timeframe: BacktestTimeframe; value: number | null; completedAtIndex: number; }
      type BacktestPositionSide = "long" | "short";
      type BacktestPositionAction = "open" | "add" | "reduce" | "close";
      interface BacktestPortfolioPosition {
        quantity: number; averageEntryPrice: number | null; lotCount: number;
        notional: number; unrealizedPnl: number; stopLossPrices: number[];
      }
      interface BacktestPortfolioSnapshot {
        initialCash: number; cash: number; availableCash: number;
        reservedCollateral: number; equity: number; realizedPnl: number;
        unrealizedPnl: number; grossExposure: number; netExposure: number;
        closedTrades: number; long: BacktestPortfolioPosition;
        short: BacktestPortfolioPosition;
      }
      interface BacktestStrategyFill {
        orderId: string; signalId: string; positionSide: BacktestPositionSide;
        action: "buy" | "sell"; effect: BacktestPositionAction; index: number;
        price: number; quantity: number; tradePnl: number | null;
        reason?: "stop-loss" | "margin-liquidation";
      }
      interface BacktestStrategyContext {
        index: number; symbol: string; candle: BacktestBar;
        portfolio: Readonly<BacktestPortfolioSnapshot>;
        fills: readonly BacktestStrategyFill[];
      }
      type BacktestIndicatorMarkerShape = "arrowUp" | "arrowDown" | "circle" | "diamond";
      type BacktestIndicatorMarkerVariant = "filled" | "outline";
      interface BacktestIndicatorMarkerOptions {
        shape: BacktestIndicatorMarkerShape;
        color: string;
        label?: string;
        variant?: BacktestIndicatorMarkerVariant;
        offset?: number;
      }
      type BacktestIndicatorMarker =
        | (BacktestIndicatorMarkerOptions & { position: "atPrice"; price: number })
        | (BacktestIndicatorMarkerOptions & {
            position: "aboveBar" | "belowBar"; price?: number;
          });
      interface BacktestIndicatorCalculator {
        name: string;
        timeframe: BacktestTimeframe;
        visual?: BacktestIndicatorVisual;
        update(bar: BacktestBar, previousState: unknown): {
          value: number | null; state: unknown; markers?: readonly BacktestIndicatorMarker[];
        };
      }
      ${INDICATOR_VISUAL_TYPE_DECLARATIONS}
      interface BacktestOrderIntentBase {
        kind: "order"; id: string; strategy: string;
        type: "market" | "limit" | "stop"; timeframe: BacktestTimeframe;
        completedAtIndex: number; quantity?: number; cashFraction?: number;
        notionalFraction?: number; price?: number; stopLossPercent?: number;
        fastValue?: number; slowValue?: number;
      }
      type BacktestOrderIntent = BacktestOrderIntentBase & (
        | {
            positionSide: BacktestPositionSide; action: BacktestPositionAction;
            side?: never; effect?: never;
          }
        | {
            side: "buy" | "sell"; effect: BacktestPositionAction;
            positionSide?: never; action?: never;
          }
      );
      interface BacktestStrategyExecutionConfig {
        pyramiding?: {
          enabled?: boolean; maxEntries?: number; entryCashFraction?: number;
          entryNotionalFraction?: number;
        };
        margin?: {
          initialMarginFraction?: number; maintenanceMarginFraction?: number;
        };
      }
      interface BacktestStrategy {
        update(
          values: readonly BacktestIndicatorValue[],
          context: BacktestStrategyContext,
        ): BacktestOrderIntent[];
        applyOldState(state: unknown): void;
        getOldState(): unknown;
        execution?: BacktestStrategyExecutionConfig;
      }
      declare function createIndicators(): BacktestIndicatorCalculator[];
      declare function createStrategy(): BacktestStrategy;
    `,
    "file:///backtest-sdk.d.ts",
  );
}

onMounted(async () => {
  updatePanelWidthStyle(panelWidth.value);

  const workerScope = globalThis as typeof globalThis & {
    MonacoEnvironment?: {
      getWorker: (_workerId: string, label: string) => Worker;
    };
  };
  workerScope.MonacoEnvironment = {
    getWorker(_workerId, label) {
      if (label === "json") return new JsonWorker();
      if (label === "css" || label === "scss" || label === "less") {
        return new CssWorker();
      }
      if (label === "html" || label === "handlebars" || label === "razor") {
        return new HtmlWorker();
      }
      if (label === "typescript" || label === "javascript") {
        return new TypeScriptWorker();
      }
      return new EditorWorker();
    },
  };
  monacoTypeScript.typescriptDefaults.setCompilerOptions({
    strict: true,
    noEmit: true,
    target: monacoTypeScript.ScriptTarget.ESNext,
    module: monacoTypeScript.ModuleKind.ESNext,
  });

  await loadDraft();
  refreshSdkTypes();
  if (editorHost.value) {
    const colors = COLOR_THEME.editor;
    monaco.editor.defineTheme("backtest-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": colors.background,
        "editor.foreground": colors.foreground,
        "editorLineNumber.foreground": colors.lineNumber,
        "editorLineNumber.activeForeground": colors.activeLineNumber,
        "editorCursor.foreground": colors.cursor,
        "editor.selectionBackground": colors.selection,
        "editor.inactiveSelectionBackground": colors.inactiveSelection,
        "editor.lineHighlightBackground": colors.lineHighlight,
        "editorIndentGuide.background1": colors.indentGuide,
        "editorIndentGuide.activeBackground1": colors.activeIndentGuide,
      },
    });
    editorInstance = monaco.editor.create(editorHost.value, {
      automaticLayout: true,
      fontFamily: "JetBrains Mono, Consolas, monospace",
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: false },
      theme: "backtest-dark",
      wordWrap: "on",
    });
    editorInstance.setModel(modelForFile(activeFile.value));
  }
  window.addEventListener("resize", onWindowResize);
});

watch(panelWidth, updatePanelWidthStyle);
watch(floatingPanel, updateFloatingPanelStyle, { deep: true, immediate: true });
watch(busy, (readOnly) => editorInstance?.updateOptions({ readOnly }));
watch(aggregatorTimeframes, refreshSdkTypes, { deep: true });
watch(activeFile, async (file) => {
  selectFile(file);
  await nextTick();
  requestAnimationFrame(() => editorInstance?.layout());
});
watch(selectedPreset, (presetId) => {
  if (!presetId) return;
  applyPreset(presetId);
  selectedPreset.value = undefined;
});
watch(activeTab, async (tab) => {
  if (tab === "agent") return;
  await nextTick();
  requestAnimationFrame(() => editorInstance?.layout());
});
watch(
  dirty,
  (value) => emit("dirty-change", value),
  { immediate: true },
);
watch(isOpen, async (open) => {
  if (!open) return;
  if (!dirty.value) await loadDraft();
  await nextTick();
  requestAnimationFrame(() => editorInstance?.layout());
});

onUnmounted(() => {
  resizeCleanup?.();
  if (agentReplyTimeout !== undefined) window.clearTimeout(agentReplyTimeout);
  window.removeEventListener("resize", onWindowResize);
  document.documentElement.style.removeProperty("--editor-panel-width");
  document.documentElement.style.removeProperty("--editor-floating-top");
  document.documentElement.style.removeProperty("--editor-floating-right");
  document.documentElement.style.removeProperty("--editor-floating-width");
  document.documentElement.style.removeProperty("--editor-floating-height");
  document.documentElement.style.removeProperty("--editor-floating-drag-x");
  document.documentElement.style.removeProperty("--editor-floating-drag-y");
  editorInstance?.dispose();
  sdkTypes?.dispose();
  for (const model of models.values()) model.dispose();
});
</script>

<template>
  <USlideover
    v-model:open="isOpen"
    :close="false"
    side="right"
    :overlay="false"
    :modal="false"
    :dismissible="!isFloating"
    :unmount-on-hide="false"
    :ui="{
      content: isFloating
        ? 'editor-overlay-panel editor-overlay-panel--floating overflow-visible !max-w-none'
        : 'editor-overlay-panel overflow-visible !max-w-none',
      header: 'hidden',
      body: 'min-h-0 overflow-visible !p-0',
    }"
  >
    <template #body>
      <div class="editor-workbench">
        <UButton
          v-if="!isFloating"
          type="button"
          class="editor-close-ear"
          color="neutral"
          variant="outline"
          size="sm"
          square
          aria-label="Close editor"
          title="Close editor"
          @click="isOpen = false"
        >
          <span class="editor-close-ear-grip" aria-hidden="true" />
        </UButton>
        <div class="editor-surface">
          <div
            class="editor-tabbar"
            :class="{ 'editor-tabbar--draggable': isFloating }"
            @pointerdown="startFloatingMove"
          >
            <UTabs
              v-model="activeTab"
              :items="editorTabs"
              :content="false"
              color="neutral"
              variant="link"
              size="sm"
              :ui="{
                root: 'editor-tabs',
                list: 'editor-tabs-list',
                trigger: 'editor-tab-trigger',
              }"
              aria-label="Editor workspace tabs"
            />
            <div class="editor-actions">
              <template v-if="activeTab === 'code'">
                <USelect
                  v-if="!isFloating"
                  v-model="selectedPreset"
                  :items="EDITOR_PRESET_OPTIONS"
                  placeholder="Load preset"
                  size="xs"
                  color="neutral"
                  class="editor-preset-select"
                  aria-label="Load code preset"
                  :disabled="busy"
                />
                <UButton
                  size="xs"
                  color="neutral"
                  variant="outline"
                  :loading="busy"
                  :disabled="busy || !dirty"
                  @click="saveDraft"
                >
                  Save
                </UButton>
                <UButton
                  size="xs"
                  color="neutral"
                  variant="outline"
                  :loading="busy"
                  :disabled="busy"
                  @click="validateDraft"
                >
                  Validate
                </UButton>
                <UButton
                  v-if="deferApply"
                  size="xs"
                  color="primary"
                  :loading="busy"
                  :disabled="busy || backtestBusy || !hasTimeframes"
                  @click="prepareDraft"
                >
                  Save and go back
                </UButton>
                <UButton
                  v-else
                  size="xs"
                  color="primary"
                  :loading="busy"
                  :disabled="busy || backtestBusy || !hasTimeframes"
                  @click="applyDraft"
                >
                  Apply
                </UButton>
              </template>
              <template v-if="!isFloating">
                <UButton
                  type="button"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  icon="i-lucide-minimize-2"
                  aria-label="Float editor"
                  title="Float editor"
                  @click="toggleFloating"
                />
              </template>
              <UDropdownMenu
                v-else
                :items="floatingEditorMenuItems"
                size="xs"
                :content="{ align: 'end', side: 'bottom', sideOffset: 6 }"
                :ui="{ content: 'w-52' }"
                :modal="false"
              >
                <UButton
                  type="button"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  icon="i-lucide-ellipsis-vertical"
                  aria-label="Editor actions"
                  title="Editor actions"
                />
              </UDropdownMenu>
            </div>
          </div>
          <div
            v-if="isFloating"
            class="floating-size-bar"
            role="group"
            aria-label="Floating editor size"
          >
            <div class="floating-size-buttons">
              <UButton
                v-for="option in FLOATING_SIZE_OPTIONS"
                :key="option.value"
                type="button"
                size="xs"
                square
                :icon="option.icon"
                :ui="{ leadingIcon: 'size-3' }"
                :aria-label="option.label"
                :title="option.label"
                :color="floatingSize === option.value ? 'primary' : 'neutral'"
                :variant="floatingSize === option.value ? 'solid' : 'outline'"
                :aria-pressed="floatingSize === option.value"
                @click="setFloatingSize(option.value)"
              />
            </div>
          </div>
          <div v-show="activeTab === 'agent'" class="agent-pane">
            <UChatMessages
              class="agent-messages"
              :messages="agentMessages"
              :status="agentStatus"
              :assistant="{
                avatar: { icon: 'i-lucide-bot' },
                variant: 'soft',
              }"
              should-auto-scroll
            >
              <template #footer>
                <div class="agent-chat-footer">
                  <div
                    v-if="agentMessages.length === 1"
                    class="agent-suggestions"
                    aria-label="Preguntas sugeridas"
                  >
                    <UButton
                      v-for="suggestion in agentSuggestions"
                      :key="suggestion"
                      type="button"
                      size="xs"
                      color="neutral"
                      variant="outline"
                      class="agent-suggestion"
                      @click="sendAgentSuggestion(suggestion)"
                    >
                      {{ suggestion }}
                    </UButton>
                  </div>
                  <UChatPrompt
                    v-model="agentInput"
                    class="agent-prompt"
                    :status="agentStatus"
                    variant="subtle"
                    :autofocus="false"
                    :maxrows="6"
                    placeholder="Pregunta sobre tu estrategia o indicadores…"
                    @submit="sendAgentMessage"
                  >
                    <template #footer>
                      <UChatPromptSubmit
                        class="ms-auto"
                        size="sm"
                        :status="agentStatus"
                        @stop="stopAgentReply"
                      />
                    </template>
                  </UChatPrompt>
                </div>
              </template>
            </UChatMessages>
          </div>
          <div v-show="activeTab === 'code'" class="code-pane">
            <div class="editor-file-tabbar">
              <UTabs
                v-model="activeFile"
                :items="fileTabs"
                :content="false"
                color="neutral"
                variant="link"
                size="sm"
                :ui="{
                  root: 'editor-file-tabs',
                  list: 'editor-tabs-list',
                  trigger: 'editor-tab-trigger',
                }"
                aria-label="Code files"
              />
            </div>
            <div ref="editorHost" class="monaco-host" />
            <div v-if="statusMessage || diagnostics.length" class="editor-status">
              <UAlert
                v-if="statusMessage"
                :color="statusKind === 'error' ? 'error' : statusKind === 'success' ? 'success' : 'info'"
                variant="subtle"
                :title="statusMessage"
              />
              <ul v-if="diagnostics.length" class="diagnostics">
                <li v-for="(diagnostic, index) in diagnostics" :key="index">
                  {{ diagnostic }}
                </li>
              </ul>
            </div>
          </div>
        </div>

        <div
          v-if="!isFloating"
          class="resize-edge"
          role="separator"
          tabindex="0"
          aria-label="Resize editor"
          aria-orientation="vertical"
          @pointerdown="startPanelResize"
          @keydown.left.prevent="panelWidth = clampPanelWidth(panelWidth + 24)"
          @keydown.right.prevent="panelWidth = clampPanelWidth(panelWidth - 24)"
        />
      </div>
    </template>
  </USlideover>
  <UModal
    v-model:open="closeConfirmationOpen"
    title="Unsaved changes"
    description="Save your changes before closing, or discard them."
    :dismissible="!busy"
    :close="false"
    :ui="{ footer: 'justify-end' }"
  >
    <template #footer>
      <UButton
        type="button"
        color="neutral"
        variant="outline"
        :disabled="busy"
        @click="closeConfirmationOpen = false"
      >
        Keep editing
      </UButton>
      <UButton
        type="button"
        color="error"
        variant="outline"
        :disabled="busy"
        @click="discardAndClose"
      >
        Discard changes
      </UButton>
      <UButton
        type="button"
        color="primary"
        :loading="busy"
        :disabled="busy"
        @click="saveAndClose"
      >
        Save and close
      </UButton>
    </template>
  </UModal>
</template>

<style scoped>
.editor-workbench {
  position: relative;
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: visible;
  background: transparent;
}

.editor-close-ear {
  position: absolute;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  top: 50%;
  left: -20px;
  width: 20px;
  min-width: 20px;
  height: 52px;
  min-height: 52px;
  padding: 0;
  transform: translateY(-50%);
  border-right: 0;
  border-radius: 8px 0 0 8px;
  background: var(--color-surface);
  color: var(--color-muted);
}

.editor-close-ear:hover {
  background: var(--color-featured-surface);
  color: var(--color-text);
}

.editor-close-ear-grip {
  display: block;
  width: 2px;
  height: 18px;
  border-radius: 999px;
  background: currentColor;
}

.editor-surface {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border-radius: 12px;
}

.editor-tabbar {
  display: flex;
  min-height: 38px;
  min-width: 0;
  align-items: stretch;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px 0 0;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-featured-surface);
}

.editor-tabbar--draggable {
  cursor: grab;
  touch-action: none;
}

.editor-tabbar--draggable:active {
  cursor: grabbing;
}

.floating-size-bar {
  display: flex;
  flex: 0 0 auto;
  justify-content: flex-end;
  padding: 5px 10px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-surface);
}

.floating-size-buttons {
  display: flex;
  gap: 6px;
}

.editor-tabs {
  min-width: 0;
  flex: 1 1 auto;
}

.editor-tabs :deep([data-slot="list"]) {
  width: 100%;
  height: 100%;
  align-items: stretch;
  justify-content: flex-start;
  padding: 0;
  border-bottom: 0;
}

.editor-tabs :deep([data-slot="indicator"]) {
  display: none;
}

.editor-tabs :deep([data-slot="trigger"]) {
  position: relative;
  height: 37px;
  min-height: 37px;
  padding: 0 14px;
  border-radius: 0;
  border-bottom: 2px solid transparent;
  border-right: 1px solid var(--color-border);
  background: var(--color-featured-surface);
  color: var(--color-muted);
}

.editor-tabs :deep([data-slot="trigger"]:hover:not([data-state="active"])) {
  background: color-mix(
    in srgb,
    var(--color-muted) 6%,
    var(--color-featured-surface)
  );
  color: var(--color-text);
}

.editor-tabs :deep([data-slot="trigger"][data-state="active"]) {
  border-bottom-color: var(--ui-primary);
  background: var(--color-background);
  color: var(--color-text);
}

.editor-tabs :deep([data-slot="trigger"][data-state="active"]::after) {
  display: none;
}

.editor-file-tabbar {
  display: flex;
  min-height: 24px;
  align-items: stretch;
  margin-bottom: 8px;
  padding: 6px 10px 0;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-featured-surface);
}

.editor-file-tabs {
  min-width: 0;
  flex: 1 1 auto;
}

.editor-file-tabs :deep([data-slot="list"]) {
  width: 100%;
  height: 100%;
  align-items: stretch;
  justify-content: flex-start;
  padding: 0;
  border-bottom: 0;
}

.editor-file-tabs :deep([data-slot="indicator"]) {
  display: none;
}

.editor-file-tabs :deep([data-slot="trigger"]) {
  height: 24px;
  min-height: 24px;
  padding-block: 0;
  border-radius: 6px 6px 0 0;
}

.editor-file-tabs :deep([data-slot="trigger"][data-state="active"]) {
  background: color-mix(
    in srgb,
    var(--color-muted) 12%,
    var(--color-featured-surface)
  );
  color: var(--color-text);
}

.editor-file-tabs :deep([data-slot="trigger"][data-state="active"]::after) {
  display: none;
}

.agent-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  background: var(--color-background);
}

.agent-messages {
  width: 100%;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.agent-messages :deep([data-slot="content"]) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.agent-chat-footer {
  display: flex;
  width: min(100%, 760px);
  flex-direction: column;
  gap: 10px;
  margin: 0 auto;
  background: color-mix(in srgb, var(--color-background) 94%, transparent);
  backdrop-filter: blur(12px);
}

.agent-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.agent-suggestion {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.agent-prompt {
  width: 100%;
}

.agent-prompt :deep(textarea) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.agent-prompt-hint {
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.editor-surface .code-pane {
  min-height: 0;
  flex: 1;
}

.editor-tabs-list {
  min-width: 0;
}

.editor-tab-trigger {
  min-width: 0;
}

:global(.editor-overlay-panel) {
  width: var(--editor-panel-width) !important;
  max-width: none !important;
  height: 100dvh;
  border-radius: 12px;
  background-color: color-mix(
    in srgb,
    var(--color-background) 97%,
    transparent
  ) !important;
}

:global(.editor-overlay-panel--floating) {
  position: fixed !important;
  inset: auto !important;
  top: var(--editor-floating-top) !important;
  right: var(--editor-floating-right) !important;
  bottom: auto !important;
  left: auto !important;
  width: var(--editor-floating-width) !important;
  height: var(--editor-floating-height) !important;
  min-width: 0 !important;
  min-height: 0 !important;
  max-height: calc(100dvh - 16px) !important;
  border-radius: 12px !important;
  translate:
    var(--editor-floating-drag-x, 0px)
    var(--editor-floating-drag-y, 0px);
  will-change: translate;
}

.code-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: hidden;
}

.editor-actions {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 6px;
  margin-left: auto;
}

.editor-preset-select {
  width: 150px;
  flex: 0 0 auto;
}

.monaco-host {
  width: 100%;
  min-width: 0;
  min-height: 0;
  flex: 1;
}

.editor-status {
  max-height: 150px;
  overflow: auto;
  padding: 8px 12px;
  border-top: 1px solid var(--color-border);
}

.diagnostics {
  margin: 8px 0 0;
  padding-left: 20px;
  color: var(--color-down);
  font-family: "JetBrains Mono", Consolas, monospace;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.resize-edge {
  position: absolute;
  z-index: 3;
  top: 0;
  bottom: 0;
  left: 0;
  width: 6px;
  cursor: col-resize;
  touch-action: none;
}

.resize-edge::after {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  content: "";
}

.resize-edge:hover::after,
.resize-edge:focus-visible::after {
  background: var(--color-fast);
}

.resize-edge:focus-visible {
  outline: none;
}
</style>
