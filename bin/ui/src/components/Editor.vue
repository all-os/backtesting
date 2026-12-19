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
  saveWorkspaceBatch,
  validateWorkspace,
  WorkspaceError,
  type WorkspaceAggregator,
  type WorkspaceFileId,
} from "@/services/workspace";
import {
  cancelAgentOperation,
  createAgentOperation,
  deleteLocalAgentData,
  getAgentOperation,
  getRemoteConsentRemembered,
  setAgentRemoteConsent,
  setRemoteConsentRemembered,
  submitAgentApproval,
  verifyProposalHash,
  type AgentOperationResult,
  type AgentProposal,
} from "@/services/agent";

interface AgentMessage {
  id: string;
  role: "user" | "assistant";
  parts: { type: "text"; text: string }[];
}

interface PendingAgentProposal {
  operationId: string;
  proposal: AgentProposal;
  baseContent: string;
  baseVersion: number;
}

interface AgentProposalUndo {
  file: WorkspaceFileId;
  edits: Array<{ expectedText: string; restoreText: string }>;
}

type FloatingSize = "medium" | "large";

const FLOATING_SIZE_OPTIONS: {
  value: FloatingSize;
  label: string;
  icon: string;
}[] = [
  { value: "medium", label: "Medium", icon: "i-lucide-minus" },
  { value: "large", label: "Large", icon: "i-lucide-plus" },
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
const agentConversationLocale = ref("en");
const remoteConsentOpen = ref(false);
const deleteAgentDataOpen = ref(false);
const remoteConsentAccepted = ref(false);
const rememberRemoteConsent = ref(false);
const rememberedRemoteConsent = ref(false);
const pendingAgentMessage = ref("");
const agentOperationId = ref<string | null>(null);
const agentStopRequested = ref(false);
const pendingAgentProposal = ref<PendingAgentProposal | null>(null);
const showProposalCode = ref(false);
const proposalUndo = ref<AgentProposalUndo | null>(null);
const proposalCode = computed(() => {
  const pending = pendingAgentProposal.value;
  const file = pending?.proposal.files.find((entry) => entry.path === "indicators.ts");
  if (!pending || !file) return "";
  let content = pending.baseContent;
  for (const edit of [...file.edits].sort((left, right) =>
    right.range.startLineNumber - left.range.startLineNumber ||
    right.range.startColumn - left.range.startColumn,
  )) {
    const start = monacoOffset(content, edit.range.startLineNumber, edit.range.startColumn);
    const end = monacoOffset(content, edit.range.endLineNumber, edit.range.endColumn);
    content = `${content.slice(0, start)}${edit.replacement_text}${content.slice(end)}`;
  }
  return content;
});
const agentMessages = ref<AgentMessage[]>([
  {
    id: "agent-welcome",
    role: "assistant",
    parts: [
      {
        type: "text",
        text: "¡Hola! Puedo orientarte sobre cómo configurar indicadores, estrategias y validar los cambios de tu backtest, además de consultar su estado actual. ¿Qué quieres hacer?",
      },
    ],
  },
]);
const agentSuggestions = [
  "¿Cuál es el estado actual del backtest?",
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
  return groups;
});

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
  const files: Partial<Record<WorkspaceFileId, string>> = {};
  for (const id of ["indicators", "strategy"] as const) {
    if (sources[id] !== savedSources[id]) files[id] = sources[id];
  }
  const nextAggregator: WorkspaceAggregator = {
    timeframes: normalizeTimeframes(aggregatorTimeframes.value),
  };
  const aggregatorChanged = !sameTimeframes(
    nextAggregator.timeframes,
    savedAggregatorTimeframes.value,
  );
  if (Object.keys(files).length > 0 || aggregatorChanged) {
    await saveWorkspaceBatch(
      files,
      aggregatorChanged ? nextAggregator : undefined,
    );
    savedSources.indicators = sources.indicators;
    savedSources.strategy = sources.strategy;
    if (aggregatorChanged) {
      savedAggregatorTimeframes.value = [...nextAggregator.timeframes];
    }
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

function sendAgentMessage() {
  const text = agentInput.value.trim();
  if (!text || agentStatus.value !== "ready") return;

  agentInput.value = "";
  addAgentMessage("user", text);
  if (pendingAgentProposal.value) {
    void handleProposalReply(text);
    return;
  }
  agentConversationLocale.value = detectRequestLocale(text);
  pendingAgentMessage.value = text;
  if (rememberedRemoteConsent.value) {
    rememberRemoteConsent.value = true;
    void startAgentOperation(text);
  } else {
    remoteConsentAccepted.value = false;
    rememberRemoteConsent.value = false;
    agentStatus.value = "submitted";
    remoteConsentOpen.value = true;
  }
}

function sendAgentSuggestion(suggestion: string) {
  agentInput.value = suggestion;
  sendAgentMessage();
}

function stopAgentReply() {
  if (remoteConsentOpen.value) {
    cancelRemoteConsent();
    return;
  }
  agentStopRequested.value = true;
  const operationId = agentOperationId.value;
  if (operationId) {
    void cancelAgentOperation(operationId).catch(() => undefined);
  }
}

async function confirmRemoteConsent() {
  if (!remoteConsentAccepted.value || !pendingAgentMessage.value) return;
  remoteConsentOpen.value = false;
  try {
    await setAgentRemoteConsent(true, rememberRemoteConsent.value);
    await startAgentOperation(pendingAgentMessage.value, true);
  } catch (error) {
    addAgentMessage(
      "assistant",
      error instanceof Error ? error.message : "Could not save your consent.",
    );
    agentStatus.value = "ready";
    remoteConsentOpen.value = true;
  }
}

async function revokeRemoteConsent() {
  agentStopRequested.value = true;
  if (agentOperationId.value) {
    await cancelAgentOperation(agentOperationId.value).catch(() => undefined);
  }
  let revoked = false;
  try {
    await setAgentRemoteConsent(false);
    revoked = true;
  } catch (error) {
    statusKind.value = "error";
    statusMessage.value =
      error instanceof Error ? error.message : "Could not revoke remote consent.";
  } finally {
    rememberedRemoteConsent.value = false;
    setRemoteConsentRemembered(false);
    addAgentMessage("assistant", revoked
      ? "Remote consent was revoked. If the request had already reached OpenRouter, it cannot be recalled."
      : "Remembered consent is disabled in this UI, but the agent could not confirm revocation. No new request will be sent until you explicitly consent again.");
  }
}

async function confirmDeleteAgentData() {
  if (agentStatus.value === "submitted") return;
  agentStatus.value = "submitted";
  try {
    await deleteLocalAgentData();
    rememberedRemoteConsent.value = false;
    setRemoteConsentRemembered(false);
    pendingAgentProposal.value = null;
    proposalUndo.value = null;
    showProposalCode.value = false;
    agentMessages.value = [
      {
        id: "agent-welcome",
        role: "assistant",
        parts: [{
          type: "text",
          text: "Los metadatos locales y el índice de conocimiento del agente se eliminaron. Los borradores del workspace no se modificaron.",
        }],
      },
    ];
    deleteAgentDataOpen.value = false;
  } catch (error) {
    addAgentMessage(
      "assistant",
      error instanceof Error ? error.message : "Could not delete agent data.",
    );
  } finally {
    agentStatus.value = "ready";
  }
}

async function startAgentOperation(message: string, temporaryConsentGranted = false) {
  agentStatus.value = "submitted";
  agentStopRequested.value = false;
  agentOperationId.value = null;
  try {
    const draft = await getWorkspaceDraft();
    const model = modelForFile("indicators");
    const baseContent = model.getValue();
    const baseVersion = model.getVersionId();
    const accepted = await createAgentOperation(
      message,
      detectRequestLocale(message),
      draft,
      baseContent,
      baseVersion,
    );
    agentOperationId.value = accepted.operation_id;
    let completed = false;
    while (!completed) {
      if (agentStopRequested.value) {
        await cancelAgentOperation(accepted.operation_id).catch(() => undefined);
        throw new Error("Operation cancelled.");
      }
      const state = await getAgentOperation(accepted.operation_id);
      if (state.status === "failed" || state.status === "cancelled" || state.status === "expired") {
        if (state.error?.code === "remote_consent_required") {
          rememberedRemoteConsent.value = false;
          setRemoteConsentRemembered(false);
          rememberRemoteConsent.value = false;
          remoteConsentAccepted.value = false;
          pendingAgentMessage.value = message;
          remoteConsentOpen.value = true;
        }
        throw new Error(state.error?.message ?? "The agent operation did not complete.");
      }
      if (state.status === "awaiting_user" || state.status === "completed") {
        if (!state.result) throw new Error("The agent returned an incomplete operation result.");
        await displayAgentResult(state.operation_id, state.result, baseContent, baseVersion);
        completed = true;
      } else {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 350));
      }
    }
    pendingAgentMessage.value = "";
  } catch (error) {
    addAgentMessage(
      "assistant",
      error instanceof Error ? error.message : "The agent operation failed.",
    );
  } finally {
    if (temporaryConsentGranted && !rememberRemoteConsent.value) {
      await setAgentRemoteConsent(false).catch(() => undefined);
    }
    if (temporaryConsentGranted && rememberRemoteConsent.value) {
      rememberedRemoteConsent.value = true;
      setRemoteConsentRemembered(true);
    }
    agentOperationId.value = null;
    agentStatus.value = "ready";
    agentStopRequested.value = false;
  }
}

async function displayAgentResult(
  operationId: string,
  result: AgentOperationResult,
  baseContent: string,
  baseVersion: number,
) {
  if (result.kind === "proposal" && result.proposal) {
    if (!(await verifyProposalHash(result.proposal))) {
      throw new Error("The proposal integrity hash is invalid; no changes were applied.");
    }
    const file = result.proposal.files.find((entry) => entry.path === "indicators.ts");
    if (!file || result.proposal.files.length !== 1) {
      throw new Error("The agent proposed a file outside this indicator request.");
    }
    pendingAgentProposal.value = {
      operationId,
      proposal: result.proposal,
      baseContent,
      baseVersion,
    };
    const preview = file.edits[0]?.replacement_text ?? "";
    const previewLines = preview.split("\n").slice(0, 7).join("\n");
    const truncated = preview.split("\n").length > 7 ? "\n…" : "";
    addAgentMessage(
      "assistant",
      `${result.message}\n\n${agentCopy("Preview:", "Vista previa:")}\n\`\`\`ts\n${previewLines}${truncated}\n\`\`\``,
    );
    return;
  }
  addAgentMessage("assistant", result.message);
}

function viewProposalInCode() {
  if (!pendingAgentProposal.value) return;
  activeFile.value = "indicators";
  showProposalCode.value = true;
  activeTab.value = "code";
}

async function handleProposalReply(message: string) {
  const decision = classifyApprovalReply(message);
  if (decision === "approve") {
    await applyAgentProposal();
  } else if (decision === "reject") {
    await rejectAgentProposal();
  } else {
    addAgentMessage(
      "assistant",
      agentCopy(
        "Please confirm clearly with “apply” or “reject”, or use the proposal buttons. No editor changes were made.",
        "Confirma claramente con «aplicar» o «rechazar», o usa los botones de la propuesta. No se modificó el editor.",
      ),
    );
  }
}

async function applyAgentProposal() {
  const pending = pendingAgentProposal.value;
  if (!pending) return;
  agentStatus.value = "submitted";
  try {
    const prepared = await prepareProposalEdits(pending);
    await submitAgentApproval(
      pending.operationId,
      pending.proposal,
      "approve",
      "editor.apply",
    );
    const latestDraft = await getWorkspaceDraft();
    if (latestDraft.workspace_revision !== pending.proposal.base_revision) {
      throw new Error("The workspace changed while approval was recorded; proposal is stale.");
    }
    const verifiedAgain = await prepareProposalEdits(pending);
    if (verifiedAgain.model !== prepared.model) {
      throw new Error("The editor model changed; no proposal edits were applied.");
    }
    prepared.model.pushEditOperations(
      [],
      prepared.edits,
      () => null,
    );
    sources.indicators = prepared.model.getValue();
    proposalUndo.value = {
      file: "indicators",
      edits: pending.proposal.files[0]!.edits.map((edit) => ({
        expectedText: edit.replacement_text,
        restoreText: edit.expected_text,
      })),
    };
    pendingAgentProposal.value = null;
    showProposalCode.value = false;
    statusKind.value = "success";
    statusMessage.value = "Proposal applied to the editor only; it is still unsaved and inactive.";
    addAgentMessage(
      "assistant",
      agentCopy(
        "Applied to indicators.ts in the editor. The change is still unsaved and has not been activated.",
        "Se aplicó a indicators.ts en el editor. El cambio sigue sin guardarse y no se ha activado.",
      ),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /changed|stale|hash|range|expected text/i.test(error.message)
    ) {
      pendingAgentProposal.value = null;
      showProposalCode.value = false;
    }
    addAgentMessage(
      "assistant",
      error instanceof Error
        ? error.message
        : agentCopy("The proposal could not be applied.", "No se pudo aplicar la propuesta."),
    );
  } finally {
    agentStatus.value = "ready";
  }
}

async function prepareProposalEdits(pending: PendingAgentProposal) {
  const draft = await getWorkspaceDraft();
  const model = modelForFile("indicators");
  const proposedFile = pending.proposal.files[0];
  if (
    draft.workspace_revision !== pending.proposal.base_revision ||
    proposedFile?.path !== "indicators.ts" ||
    proposedFile.base_sha256 !== (await hashEditorText(pending.baseContent)) ||
    proposedFile.monaco_version !== pending.baseVersion ||
    model.getVersionId() !== pending.baseVersion ||
    model.getValue() !== pending.baseContent ||
    !(await verifyProposalHash(pending.proposal))
  ) {
    throw new Error("The editor or workspace changed. Review or regenerate this proposal before applying it.");
  }
  const edits = proposedFile.edits.map((edit) => {
    const range = new monaco.Range(
      edit.range.startLineNumber,
      edit.range.startColumn,
      edit.range.endLineNumber,
      edit.range.endColumn,
    );
    if (
      edit.range.startLineNumber < 1 ||
      edit.range.startColumn < 1 ||
      edit.range.endLineNumber < edit.range.startLineNumber ||
      edit.range.endColumn < 1 ||
      !model.validateRange(range).equalsRange(range) ||
      model.getValueInRange(range) !== edit.expected_text
    ) {
      throw new Error("A proposal edit range or expected text did not match Monaco.");
    }
    return { range, text: edit.replacement_text };
  });
  const ordered = [...proposedFile.edits].sort((left, right) =>
    left.range.startLineNumber - right.range.startLineNumber ||
    left.range.startColumn - right.range.startColumn,
  );
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    const previousEnd = [previous.range.endLineNumber, previous.range.endColumn];
    const currentStart = [current.range.startLineNumber, current.range.startColumn];
    const overlaps =
      currentStart[0]! < previousEnd[0]! ||
      (currentStart[0] === previousEnd[0] && currentStart[1]! < previousEnd[1]!);
    const duplicateInsertion =
      previous.range.startLineNumber === current.range.startLineNumber &&
      previous.range.startColumn === current.range.startColumn &&
      previous.range.endLineNumber === previous.range.startLineNumber &&
      previous.range.endColumn === previous.range.startColumn &&
      current.range.endLineNumber === current.range.startLineNumber &&
      current.range.endColumn === current.range.startColumn;
    if (overlaps || duplicateInsertion) {
      throw new Error("The proposal contains overlapping or duplicate edits.");
    }
  }
  return { model, edits };
}

async function rejectAgentProposal() {
  const pending = pendingAgentProposal.value;
  if (!pending) return;
  agentStatus.value = "submitted";
  try {
    await submitAgentApproval(
      pending.operationId,
      pending.proposal,
      "reject",
      "editor.apply",
    );
    pendingAgentProposal.value = null;
    showProposalCode.value = false;
    addAgentMessage(
      "assistant",
      agentCopy(
        "Proposal rejected. The editor was left unchanged.",
        "Se rechazó la propuesta. El editor no se modificó.",
      ),
    );
  } catch (error) {
    addAgentMessage(
      "assistant",
      error instanceof Error
        ? error.message
        : agentCopy("The proposal could not be rejected.", "No se pudo rechazar la propuesta."),
    );
  } finally {
    agentStatus.value = "ready";
  }
}

function undoAgentProposal() {
  const undo = proposalUndo.value;
  if (!undo) return;
  const model = modelForFile(undo.file);
  const inverseEdits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
  for (const edit of undo.edits) {
    if (!edit.expectedText) {
      statusKind.value = "error";
      statusMessage.value = "Undo is unsafe because the proposed edit removed text and its location is no longer identifiable.";
      return;
    }
    const matches = model.findMatches(edit.expectedText, false, false, true, null, false);
    if (matches.length !== 1) {
      statusKind.value = "error";
      statusMessage.value = "Undo was not applied because the proposal text was edited or is no longer unique. Your later edits were preserved.";
      return;
    }
    inverseEdits.push({
      range: matches[0]!.range,
      text: edit.restoreText,
    });
  }
  model.pushEditOperations([], inverseEdits, () => null);
  sources[undo.file] = model.getValue();
  proposalUndo.value = null;
  statusKind.value = "success";
  statusMessage.value = "The proposal change was undone without removing later edits.";
}

function cancelRemoteConsent() {
  remoteConsentOpen.value = false;
  pendingAgentMessage.value = "";
  agentStatus.value = "ready";
}

async function hashEditorText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function monacoOffset(text: string, lineNumber: number, column: number): number {
  const lines = text.split("\n");
  if (lineNumber < 1 || lineNumber > lines.length || column < 1) {
    throw new Error("Proposal contains an invalid Monaco position.");
  }
  let offset = 0;
  for (let index = 0; index < lineNumber - 1; index += 1) {
    offset += lines[index]!.length + 1;
  }
  const line = lines[lineNumber - 1]!;
  if (column - 1 > line.length) {
    throw new Error("Proposal column is outside the Monaco line.");
  }
  return offset + column - 1;
}

function detectRequestLocale(message: string): string {
  if (
    /[áéíóúñ¿¡]/i.test(message) ||
    /\b(crea|crear|indicador|indicadores|estrategia|por favor|quiero|agrega|añade|aplica|velocidad|lote|siguiente|anterior|pausa|reanuda)\b/i.test(message)
  ) return "es";
  if (/[\u3040-\u30ff]/u.test(message)) return "ja";
  if (/[\u4e00-\u9fff]/u.test(message)) return "zh";
  if (/[\u0600-\u06ff]/u.test(message)) return "ar";
  if (/[\u0400-\u04ff]/u.test(message)) return "ru";
  if (/\b(oui|bonjour|créer|indicateur|vitesse)\b/i.test(message)) return "fr";
  if (/\b(ja|bitte|indikator|geschwindigkeit)\b/i.test(message)) return "de";
  if (/\b(sì|per favore|indicatore|velocità)\b/i.test(message)) return "it";
  return "en";
}

function agentCopy(english: string, spanish: string): string {
  return agentConversationLocale.value.toLowerCase().startsWith("es")
    ? spanish
    : english;
}

function classifyApprovalReply(message: string): "approve" | "reject" | "ambiguous" {
  const normalized = message
    .trim()
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[.!?¿¡,]/g, "")
    .trim();
  const approvals = new Set([
    "yes", "yes apply", "apply", "apply it", "go ahead", "sure", "y",
    "si", "si aplicalo", "dale", "hazlo", "aplicalo",
    "oui", "oui applique", "appliquer", "d accord",
    "ja", "anwenden", "mach das",
    "sim", "aplique", "pode aplicar",
    "sì", "applica", "va bene",
    "да", "применить", "да применить",
    "是", "应用", "好的",
    "はい", "適用", "お願いします",
    "نعم", "طبق", "طبقه",
  ]);
  const rejections = new Set([
    "no", "no thanks", "reject", "cancel",
    "no aplicarlo", "no lo apliques", "rechazar", "rechazo",
    "non", "refuser", "nein", "ablehnen", "nao", "não", "rejeitar",
    "нет", "отклонить", "不", "拒绝", "いいえ", "拒否", "لا",
  ]);
  if (approvals.has(normalized)) return "approve";
  if (rejections.has(normalized)) return "reject";
  return "ambiguous";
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
  rememberedRemoteConsent.value = getRemoteConsentRemembered();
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
  if (agentOperationId.value) {
    void cancelAgentOperation(agentOperationId.value).catch(() => undefined);
  }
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
              <template v-if="activeTab === 'code' && !showProposalCode">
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
                  icon="i-lucide-save"
                  aria-label="Save"
                  title="Save"
                  @click="saveDraft"
                />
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
                v-else-if="activeTab === 'code'"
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
              <UButton
                type="button"
                size="xs"
                color="neutral"
                variant="outline"
                icon="i-lucide-x"
                aria-label="Close editor"
                title="Close editor"
                @click="isOpen = false"
              />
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
              <UButton
                type="button"
                size="xs"
                square
                color="neutral"
                variant="outline"
                icon="i-lucide-move-diagonal-2"
                :ui="{ leadingIcon: 'size-3' }"
                aria-label="Dock editor"
                title="Dock editor"
                @click="toggleFloating"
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
                  <UAlert
                    v-if="pendingAgentProposal"
                    color="info"
                    variant="subtle"
                    title="Indicator proposal ready"
                    description="Review the complete diff before applying it to the editor. It will remain unsaved and inactive."
                  >
                    <template #actions>
                      <div class="agent-proposal-actions">
                        <UButton
                          type="button"
                          size="xs"
                          color="neutral"
                          variant="outline"
                          @click="viewProposalInCode"
                        >
                          View in Code
                        </UButton>
                        <UButton
                          type="button"
                          size="xs"
                          color="primary"
                          :disabled="agentStatus !== 'ready'"
                          @click="applyAgentProposal"
                        >
                          Apply to editor
                        </UButton>
                        <UButton
                          type="button"
                          size="xs"
                          color="neutral"
                          variant="ghost"
                          :disabled="agentStatus !== 'ready'"
                          @click="rejectAgentProposal"
                        >
                          Reject
                        </UButton>
                      </div>
                    </template>
                  </UAlert>
                  <div class="agent-privacy-notice">
                    <span>Provider: OpenRouter. Playback classification sends only your request text. Indicator coding may also send indicators.ts and relevant local technical references. No market data/results are attached.</span>
                    <div class="agent-proposal-actions">
                      <UButton
                        v-if="rememberedRemoteConsent"
                        type="button"
                        size="xs"
                        color="neutral"
                        variant="link"
                        :disabled="agentStatus === 'submitted'"
                        @click="revokeRemoteConsent"
                      >
                        Revoke consent
                      </UButton>
                      <UButton
                        type="button"
                        size="xs"
                        color="neutral"
                        variant="link"
                        :disabled="agentStatus === 'submitted'"
                        @click="deleteAgentDataOpen = true"
                      >
                        Delete local agent data
                      </UButton>
                    </div>
                  </div>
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
            <div
              v-if="showProposalCode && pendingAgentProposal"
              class="proposal-code-preview"
            >
              <div class="proposal-code-toolbar">
                <span>Proposed indicators.ts — read-only</span>
                <div class="agent-proposal-actions">
                  <UButton
                    type="button"
                    size="xs"
                    color="neutral"
                    variant="outline"
                    @click="showProposalCode = false"
                  >
                    Back to editor
                  </UButton>
                  <UButton
                    type="button"
                    size="xs"
                    color="primary"
                    :disabled="agentStatus !== 'ready'"
                    @click="applyAgentProposal"
                  >
                    Apply to editor
                  </UButton>
                  <UButton
                    type="button"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    :disabled="agentStatus !== 'ready'"
                    @click="rejectAgentProposal"
                  >
                    Reject
                  </UButton>
                </div>
              </div>
              <pre class="proposal-code">{{ proposalCode }}</pre>
              <details class="proposal-diff">
                <summary>Full diff</summary>
                <pre>{{ pendingAgentProposal.proposal.diff }}</pre>
              </details>
            </div>
            <div
              ref="editorHost"
              class="monaco-host"
              :class="{ 'monaco-host--hidden': showProposalCode && pendingAgentProposal }"
            />
            <div v-if="proposalUndo" class="proposal-undo">
              <UButton
                type="button"
                size="xs"
                color="neutral"
                variant="outline"
                @click="undoAgentProposal"
              >
                Undo agent change
              </UButton>
            </div>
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
  <UModal
    v-model:open="remoteConsentOpen"
    title="Enable remote generation?"
    description="Before this operation, review the provider and data categories that may leave this device."
    :dismissible="false"
    :close="false"
    :ui="{ footer: 'justify-end' }"
  >
    <template #body>
      <UAlert
        color="warning"
        variant="subtle"
        title="OpenRouter (DeepSeek)"
        description="Playback intent classification sends only your request text. Indicator-coding requests may also send current indicators.ts source and relevant local engine/TA-Lib references. Market data and backtest results are not included. Nothing is sent until you confirm."
      />
      <div class="consent-options">
        <UCheckbox
          v-model="remoteConsentAccepted"
          label="I explicitly consent to sending this request text and, for indicator coding, indicators.ts and relevant local technical references to OpenRouter."
          description="You can revoke this permission at any time."
        />
        <UCheckbox
          v-model="rememberRemoteConsent"
          label="Remember this consent for this local workspace and provider."
        />
      </div>
    </template>
    <template #footer>
      <UButton
        type="button"
        color="neutral"
        variant="outline"
        @click="cancelRemoteConsent"
      >
        Cancel
      </UButton>
      <UButton
        type="button"
        color="primary"
        :disabled="!remoteConsentAccepted"
        @click="confirmRemoteConsent"
      >
        Allow and continue
      </UButton>
    </template>
  </UModal>
  <UModal
    v-model:open="deleteAgentDataOpen"
    title="Delete local agent data?"
    description="This removes agent operation metadata, approvals, saved consent and the derived local knowledge index. Workspace drafts and active backtests are not changed."
    :dismissible="agentStatus !== 'submitted'"
    :close="false"
    :ui="{ footer: 'justify-end' }"
  >
    <template #footer>
      <UButton
        type="button"
        color="neutral"
        variant="outline"
        :disabled="agentStatus === 'submitted'"
        @click="deleteAgentDataOpen = false"
      >
        Cancel
      </UButton>
      <UButton
        type="button"
        color="error"
        :loading="agentStatus === 'submitted'"
        :disabled="agentStatus === 'submitted'"
        @click="confirmDeleteAgentData"
      >
        Delete local data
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
  gap: 20px;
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

.agent-proposal-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.agent-privacy-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
}

.proposal-code-preview {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: auto;
  background: var(--color-background);
}

.proposal-code-toolbar {
  display: flex;
  min-height: 40px;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  color: var(--color-muted);
  font-size: var(--text-small);
}

.proposal-code,
.proposal-diff pre {
  margin: 0;
  padding: 14px;
  overflow: auto;
  color: var(--color-foreground);
  font-family: "JetBrains Mono", Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  tab-size: 2;
  white-space: pre;
}

.proposal-code {
  min-height: 0;
  flex: 1;
}

.proposal-diff {
  border-top: 1px solid var(--color-border);
  color: var(--color-muted);
}

.proposal-diff summary {
  padding: 10px 14px;
  cursor: pointer;
}

.proposal-undo {
  padding: 8px 12px;
  border-top: 1px solid var(--color-border);
}

.consent-options {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 16px;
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

.monaco-host--hidden {
  display: none;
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
