<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import type { SplitterItem } from "@nuxt/ui";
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
import FileExplorer from "@/components/FileExplorer.vue";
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
import {
  readChartIndicatorSelections,
  updateChartIndicatorSelections,
} from "@/services/chartIndicators";

type ActiveFile = { id: WorkspaceFileId; label: string };

const props = defineProps<{
  open: boolean;
  backtestBusy?: boolean;
  deferApply?: boolean;
  aggregatorTimeframes: number[];
  indicatorSourceUpdate?: string | null;
}>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  "update:aggregatorTimeframes": [timeframes: number[]];
  "dirty-change": [dirty: boolean];
  saved: [];
  applied: [];
  prepared: [];
}>();

const splitterItems: SplitterItem[] = [
  {
    id: "editor-code-panel",
    slot: "code",
    defaultSize: 72,
    minSize: 45,
    class: "min-h-0 min-w-0 overflow-hidden",
  },
  {
    id: "editor-explorer-panel",
    slot: "explorer",
    defaultSize: 22,
    minSize: 10,
    maxSize: 55,
    class: "min-h-0 min-w-0 overflow-hidden",
  },
];

const isOpen = computed({
  get: () => props.open,
  set: (value: boolean) => {
    if (!value && props.deferApply && dirty.value) {
      statusKind.value = "info";
      statusMessage.value = "Guarda los cambios antes de cerrar el editor.";
      return;
    }
    emit("update:open", value);
  },
});
const editorHost = ref<HTMLDivElement | null>(null);
const activeFile = ref<ActiveFile>({ id: "indicators", label: "indicators.ts" });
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
const statusMessage = ref("");
const diagnostics = ref<string[]>([]);
const statusKind = ref<"success" | "error" | "info">("info");
const panelWidth = ref(
  typeof window === "undefined" ? 800 : Math.round(window.innerWidth * 0.5),
);

let editorInstance: monaco.editor.IStandaloneCodeEditor | undefined;
let resizeCleanup: (() => void) | undefined;
let sdkTypes: monaco.IDisposable | undefined;
const models = new Map<WorkspaceFileId, monaco.editor.ITextModel>();

function clampPanelWidth(width: number) {
  const maxWidth = window.innerWidth;
  return Math.min(maxWidth, Math.max(Math.min(520, maxWidth), width));
}

function updatePanelWidthStyle(width: number) {
  document.documentElement.style.setProperty("--editor-panel-width", `${width}px`);
}

function modelForFile(file: ActiveFile): monaco.editor.ITextModel {
  const existing = models.get(file.id);
  if (existing) return existing;
  const model = monaco.editor.createModel(
    sources[file.id],
    "typescript",
    monaco.Uri.parse(`backtest://workspace/${file.id}.ts`),
  );
  model.onDidChangeContent(() => {
    sources[file.id] = model.getValue();
    diagnostics.value = [];
    statusMessage.value = "";
  });
  models.set(file.id, model);
  return model;
}

function selectFile(file: ActiveFile) {
  activeFile.value = file;
  if (editorInstance) editorInstance.setModel(modelForFile(file));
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
    emit("saved");
    statusKind.value = "success";
    statusMessage.value = "Borrador guardado en tu entorno.";
  } catch (error) {
    showError(error);
  } finally {
    busy.value = false;
  }
}

async function validateDraft() {
  busy.value = true;
  diagnostics.value = [];
  try {
    await persistDraft();
    emit("saved");
    const result = await validateWorkspace();
    diagnostics.value = result.errors;
    statusKind.value = result.valid ? "success" : "error";
    statusMessage.value = result.valid
      ? "La revisión pasó la validación."
      : "Corrige los errores antes de aplicar.";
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
    const result = await applyWorkspace();
    savedSources.indicators = sources.indicators;
    savedSources.strategy = sources.strategy;
    statusKind.value = "success";
    statusMessage.value = `Cambios aplicados. Revisión ${result.revision_id.slice(0, 12)}…; el backtest se reinició.`;
    emit("applied");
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
    emit("saved");
    const result = await validateWorkspace();
    diagnostics.value = result.errors;
    statusKind.value = result.valid ? "success" : "error";
    statusMessage.value = result.valid
      ? "Configuración guardada y validada. Se aplicará al iniciar el backtest."
      : "Corrige los errores antes de iniciar el backtest.";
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
    error instanceof Error ? error.message : "Error inesperado";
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

function beginResize(event: PointerEvent, onResize: (delta: number) => void) {
  if (event.button !== 0) return;
  event.preventDefault();
  const startX = event.clientX;
  const previousCursor = document.body.style.cursor;
  const previousUserSelect = document.body.style.userSelect;
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  const onPointerMove = (moveEvent: PointerEvent) =>
    onResize(startX - moveEvent.clientX);
  const onPointerUp = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
    resizeCleanup = undefined;
  };
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  resizeCleanup = onPointerUp;
}

function startPanelResize(event: PointerEvent) {
  const startWidth = panelWidth.value;
  beginResize(event, (delta) => {
    panelWidth.value = clampPanelWidth(startWidth + delta);
  });
}

function onWindowResize() {
  panelWidth.value = clampPanelWidth(panelWidth.value);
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
      declare function createIndicators(): BacktestIndicatorCalculator[];
      declare function createStrategy(): BacktestStrategy;
    `,
    "file:///backtest-sdk.d.ts",
  );
}

onMounted(async () => {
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
    monaco.editor.defineTheme("backtest-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": "#0e101a",
        "editor.foreground": "#f4f6fc",
        "editorLineNumber.foreground": "#9fa4b3",
        "editorLineNumber.activeForeground": "#f4f6fc",
        "editorCursor.foreground": "#f4f6fc",
        "editor.selectionBackground": "#3987e580",
        "editor.inactiveSelectionBackground": "#3987e540",
        "editor.lineHighlightBackground": "#151722",
        "editorIndentGuide.background1": "#ffffff12",
        "editorIndentGuide.activeBackground1": "#ffffff24",
      },
    });
    editorInstance = monaco.editor.create(editorHost.value, {
      automaticLayout: true,
      fontFamily: "JetBrains Mono, Consolas, monospace",
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      theme: "backtest-dark",
      wordWrap: "on",
    });
    editorInstance.setModel(modelForFile(activeFile.value));
  }
  window.addEventListener("resize", onWindowResize);
  updatePanelWidthStyle(panelWidth.value);
});

watch(panelWidth, updatePanelWidthStyle);
watch(busy, (readOnly) => editorInstance?.updateOptions({ readOnly }));
watch(aggregatorTimeframes, refreshSdkTypes, { deep: true });
watch(
  dirty,
  (value) => emit("dirty-change", value),
  { immediate: true },
);
watch(
  () => props.indicatorSourceUpdate,
  (source) => {
    if (source === undefined || source === null) return;
    let updatedSource = source;
    try {
      updatedSource = updateChartIndicatorSelections(
        sources.indicators,
        readChartIndicatorSelections(source),
      );
    } catch {
      // The persisted template is authoritative if the local draft has no managed section.
    }

    savedSources.indicators = source;
    sources.indicators = updatedSource;
    models.get("indicators")?.setValue(updatedSource);
  },
);
watch(isOpen, async (open) => {
  if (!open) return;
  if (!dirty.value) await loadDraft();
  await nextTick();
  requestAnimationFrame(() => editorInstance?.layout());
});

onUnmounted(() => {
  resizeCleanup?.();
  window.removeEventListener("resize", onWindowResize);
  document.documentElement.style.removeProperty("--editor-panel-width");
  editorInstance?.dispose();
  sdkTypes?.dispose();
  for (const model of models.values()) model.dispose();
});
</script>

<template>
  <USlideover
    v-model:open="isOpen"
    title="Editor"
    close-icon="i-lucide-arrow-right"
    side="right"
    :overlay="false"
    :modal="false"
    :dismissible="false"
    :unmount-on-hide="false"
    :ui="{
      content: 'editor-overlay-panel overflow-visible !max-w-none',
      header: 'relative min-h-12 border-b border-border px-4 py-2',
      title: 'ps-8',
      close: 'start-4 end-auto top-1/2 -translate-y-1/2',
      body: 'min-h-0 overflow-visible !p-0',
    }"
  >
    <template #body>
      <div class="editor-workbench">
        <UButton
          type="button"
          class="editor-close-ear"
          color="neutral"
          variant="outline"
          size="sm"
          square
          aria-label="Cerrar editor"
          title="Cerrar editor"
          @click="isOpen = false"
        >
          <span class="editor-close-ear-grip" aria-hidden="true" />
        </UButton>
        <USplitter
          id="backtest-editor-splitter"
          auto-save-id="backtest-editor-splitter-v3"
          orientation="horizontal"
          :items="splitterItems"
          :ui="{
            root: 'h-full min-h-0 min-w-0',
            panel: 'min-h-0 min-w-0 overflow-hidden',
            handle:
              'relative z-10 w-2 shrink-0 cursor-col-resize bg-transparent transition-colors data-[state=hover]:bg-featured-surface data-[state=drag]:bg-fast',
          }"
          class="editor-splitter"
        >
          <template #code>
            <div class="code-pane">
              <div class="code-tab">
                <UIcon name="i-lucide-file-code-2" aria-hidden="true" />
                <span>{{ activeFile.label }}{{ dirty ? " •" : "" }}</span>
                <div class="editor-actions">
                  <UButton
                    size="xs"
                    color="neutral"
                    variant="outline"
                    :loading="busy"
                    :disabled="busy || !dirty"
                    @click="saveDraft"
                  >
                    Guardar
                  </UButton>
                  <UButton
                    size="xs"
                    color="neutral"
                    variant="outline"
                    :loading="busy"
                    :disabled="busy"
                    @click="validateDraft"
                  >
                    Validar
                  </UButton>
                  <UButton
                    v-if="deferApply"
                    size="xs"
                    color="primary"
                    :loading="busy"
                    :disabled="busy || backtestBusy || !hasTimeframes"
                    @click="prepareDraft"
                  >
                    Guardar y volver
                  </UButton>
                  <UButton
                    v-else
                    size="xs"
                    color="primary"
                    :loading="busy"
                    :disabled="busy || backtestBusy || !hasTimeframes"
                    @click="applyDraft"
                  >
                    Aplicar y reiniciar
                  </UButton>
                </div>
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
          </template>

          <template #explorer>
            <aside class="explorer-pane" aria-label="Archivos editables">
              <FileExplorer @select="selectFile" />
            </aside>
          </template>

          <template #resize-handle>
            <span class="splitter-grip" aria-hidden="true" />
          </template>
        </USplitter>

        <div
          class="resize-edge"
          role="separator"
          tabindex="0"
          aria-label="Cambiar ancho del editor"
          aria-orientation="vertical"
          @pointerdown="startPanelResize"
          @keydown.left.prevent="panelWidth = clampPanelWidth(panelWidth + 24)"
          @keydown.right.prevent="panelWidth = clampPanelWidth(panelWidth - 24)"
        />
      </div>
    </template>
  </USlideover>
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
  background: var(--color-background);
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

.editor-splitter {
  width: 100%;
  height: 100%;
}

:global(.editor-overlay-panel) {
  width: var(--editor-panel-width) !important;
  max-width: none !important;
  height: 100dvh;
}

.code-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: hidden;
}

.code-tab {
  display: flex;
  min-height: 42px;
  align-items: center;
  gap: 8px;
  padding: 4px 10px 4px 14px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 0.75rem;
}

.code-tab :deep(svg) {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  color: var(--color-fast);
}

.code-tab > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.editor-actions {
  display: flex;
  flex: 0 0 auto;
  gap: 6px;
  margin-left: auto;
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
  font-size: 0.72rem;
}

.explorer-pane {
  box-sizing: border-box;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 9px 10px;
  border-left: 1px solid var(--color-border);
  background: var(--color-background);
}

.splitter-grip {
  width: 2px;
  height: 100%;
  margin: 0 auto;
  background: currentColor;
  opacity: 0.35;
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
