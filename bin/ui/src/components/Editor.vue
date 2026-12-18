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
import { COLOR_THEME } from "../../../shared/theme/colors";
import { INDICATOR_VISUAL_TYPE_DECLARATIONS } from "@open-charts/visual";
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
    if (!value && props.deferApply && dirty.value) {
      statusKind.value = "info";
      statusMessage.value = "Save your changes before closing the editor.";
      return;
    }
    emit("update:open", value);
  },
});
const editorHost = ref<HTMLDivElement | null>(null);
const activeTab = ref<"agent" | WorkspaceFileId>("agent");
const activeFile = ref<WorkspaceFileId>("indicators");
const editorTabs = computed(() => [
  { label: "agent", value: "agent" },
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
const statusMessage = ref("");
const diagnostics = ref<string[]>([]);
const statusKind = ref<"success" | "error" | "info">("info");
const panelWidth = ref(
  typeof window === "undefined" ? 800 : Math.round(window.innerWidth * 0.38),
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
      ${INDICATOR_VISUAL_TYPE_DECLARATIONS}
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
watch(activeTab, async (tab) => {
  if (tab === "agent") return;
  selectFile(tab);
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
    :close="false"
    side="right"
    :overlay="false"
    :modal="false"
    :dismissible="false"
    :unmount-on-hide="false"
    :ui="{
      content: 'editor-overlay-panel overflow-visible !max-w-none',
      header: 'hidden',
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
          aria-label="Close editor"
          title="Close editor"
          @click="isOpen = false"
        >
          <span class="editor-close-ear-grip" aria-hidden="true" />
        </UButton>
        <div class="editor-surface">
          <div class="editor-tabbar">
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
            <div v-if="activeTab !== 'agent'" class="editor-actions">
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
                Apply and restart
              </UButton>
            </div>
          </div>
          <div v-show="activeTab === 'agent'" class="agent-pane" />
          <div v-show="activeTab !== 'agent'" class="code-pane">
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
}

.editor-tabbar {
  display: flex;
  min-height: 44px;
  min-width: 0;
  align-items: stretch;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px 0 14px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-surface);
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
  border-bottom: 0;
}

.editor-tabs :deep([data-slot="trigger"]) {
  min-height: 44px;
  border-radius: 0;
}

.agent-pane {
  min-width: 0;
  min-height: 0;
  flex: 1;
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
  background-color: color-mix(
    in srgb,
    var(--color-background) 97%,
    transparent
  ) !important;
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
