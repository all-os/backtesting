<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import { CalendarDate, DateFormatter } from "@internationalized/date";
import {
  CodeXml,
  FileText,
  Pause,
  Play,
  StepBack,
  StepForward,
} from "@lucide/vue";
import BacktestChart from "@/components/BacktestChart.vue";
import BacktestReport from "@/components/BacktestReport.vue";
import { useBacktestStore } from "@/stores/backtest";
import {
  applyWorkspace,
  getWorkspaceDraft,
  saveWorkspaceAggregator,
  saveWorkspaceFile,
  WorkspaceError,
} from "@/services/workspace";
import {
  readChartIndicatorSelections,
  updateChartIndicatorSelections,
  type ChartEmaPeriod,
  type ChartIndicatorSelection,
} from "@/services/chartIndicators";
import {
  getAvailableDatasets,
  getPlaybackSettings,
  MAX_ADVANCE_BATCH_SIZE,
  MIN_ADVANCE_BATCH_SIZE,
  createBacktest,
  cancelCursorReplay,
  getCursorReplayProgress,
  startFinish,
  startCursorReplay,
  cancelFinish as cancelMasterFinish,
  setPlaybackBatchSize,
  setPlaybackEnabled,
  setPlaybackSpeed,
  setViewUpdateLimit,
  subscribeMasterUpdates,
  type CursorReplayProgress,
  type FinishProgress,
  type MasterUpdate,
  type PlaybackSettings,
} from "@/services/master";

const Editor = defineAsyncComponent(() => import("@/components/Editor.vue"));
const store = useBacktestStore();
const DEFAULT_REPLAY_SPEED = 1;
const DEFAULT_BATCH_SIZE = MIN_ADVANCE_BATCH_SIZE;
const CURSOR_REPLAY_POLL_INTERVAL_MS = 300;
const CURSOR_REPLAY_STALL_TIMEOUT_MS = 5 * 60_000;
const editorOpen = ref(false);
const editorMounted = ref(false);
const settingsOpen = ref(false);
const timeframeRemovalOpen = ref(false);
const timeframeToRemove = ref<string | null>(null);
const timeframeRemovalBusy = ref(false);
const timeframeRemovalError = ref<string | null>(null);
const aggregatorApplyBusy = ref(false);
const tradesOpen = ref(false);
const reportLoading = ref(false);
const reportError = ref<string | null>(null);
type ConfirmedReport = Awaited<ReturnType<typeof store.loadConfirmedReport>>;
const confirmedReport = shallowRef<ConfirmedReport | null>(null);
const setupSymbol = ref("");
const availableSymbols = ref<string[]>([]);
const datasetsLoading = ref(true);
const datasetError = ref<string | null>(null);
const setupBusy = ref(false);
const setupError = ref<string | null>(null);
const aggregatorTimeframes = ref<number[]>([5, 15, 60]);
const aggregatorSettingsLoading = ref(true);
const aggregatorApplyError = ref<string | null>(null);
const chartIndicatorSelections = ref<ChartIndicatorSelection[]>([]);
const indicatorApplyBusyTimeframe = ref<string | null>(null);
const indicatorApplyError = ref<{ timeframe: string; message: string } | null>(
  null,
);
const indicatorSourceUpdate = ref<string | null>(null);
const editorDirty = ref(false);
const customTimeframeMinutes = ref<number | null>(null);
let lastObservedAggregatorTimeframes = [...aggregatorTimeframes.value];
const replaySpeed = ref(DEFAULT_REPLAY_SPEED);
const batchSize = ref(DEFAULT_BATCH_SIZE);
const teleportDate = shallowRef<CalendarDate | null>(null);
const teleportDatePickerOpen = ref(false);
const isPlaying = ref(false);
const isFinishing = ref(false);
const isCancellingFinish = ref(false);
const isResetting = ref(false);
const finishActionError = ref<string | null>(null);
const finishCursorIndex = ref<number | null>(null);
const playbackRequestPending = ref(false);
const limitViewUpdates = ref(true);
const playbackReady = ref(false);
const lastFinishProgress = ref<FinishProgress | null>(null);
const replayIterationDelayMs = computed(
  () => ((100 - replaySpeed.value) * 1_000) / 99,
);
const replayCandleDelayMs = computed(
  () => replayIterationDelayMs.value / batchSize.value,
);
const timeframeOptions = computed(() => {
  const minutes = [
    2, 3, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1_440,
    ...aggregatorTimeframes.value,
  ];
  return [...new Set(minutes)]
    .sort((left, right) => left - right)
    .map((value) => ({ label: formatTimeframe(value), value }));
});
const aggregatorTimeframesLabel = computed(
  () =>
    aggregatorTimeframes.value.map(formatTimeframe).join(", ") ||
    "Sin intervalos",
);
const wouldRemoveLastTimeframe = computed(
  () =>
    timeframeToRemove.value !== null &&
    aggregatorTimeframes.value.length === 1 &&
    aggregatorTimeframes.value.some(
      (minutes) => formatTimeframe(minutes) === timeframeToRemove.value,
    ),
);
const canAddCustomTimeframe = computed(
  () =>
    Number.isSafeInteger(customTimeframeMinutes.value) &&
    (customTimeframeMinutes.value ?? 0) > 1 &&
    !aggregatorTimeframes.value.includes(customTimeframeMinutes.value ?? 0),
);
let stopMasterUpdates: (() => void) | null = null;
let mounted = true;
let pendingMasterUpdate: MasterUpdate | null = null;
let processingMasterUpdates = false;
let speedUpdateTimeout: number | null = null;
let speedUpdateQueue = Promise.resolve();
let batchSizeUpdateTimeout: number | null = null;
let batchSizeUpdateQueue = Promise.resolve();
let confirmedSpeed = DEFAULT_REPLAY_SPEED;
let confirmedBatchSize = DEFAULT_BATCH_SIZE;
const finishJobId = ref<string | null>(null);
let finishRequestId: string | null = null;
let cancelBeforeFinishId = false;

function openEditor() {
  if (indicatorApplyBusyTimeframe.value !== null) return;
  editorMounted.value = true;
  editorOpen.value = true;
}

async function openReport() {
  tradesOpen.value = true;
  reportLoading.value = true;
  reportError.value = null;
  try {
    confirmedReport.value = await store.loadConfirmedReport();
  } catch (error) {
    reportError.value = messageFrom(error);
  } finally {
    reportLoading.value = false;
  }
}

const setupSymbolError = computed(() => {
  if (datasetsLoading.value || datasetError.value) return undefined;
  if (availableSymbols.value.length === 0) {
    return "No hay datasets de 1m disponibles.";
  }
  if (!availableSymbols.value.includes(setupSymbol.value)) {
    return "Selecciona un dataset disponible.";
  }
  return undefined;
});

async function startConfiguredBacktest() {
  if (
    setupBusy.value ||
    !playbackReady.value ||
    aggregatorSettingsLoading.value ||
    editorOpen.value
  ) {
    return;
  }
  setupError.value = null;
  store.error = null;
  if (setupSymbolError.value) {
    setupError.value = setupSymbolError.value;
    return;
  }
  if (aggregatorTimeframes.value.length === 0) {
    setupError.value = "Selecciona al menos un timeframe del agregador.";
    return;
  }

  setupBusy.value = true;
  try {
    await flushPendingPlaybackSettingUpdates();
    const playbackSettings = await setPlaybackEnabled(false);
    isPlaying.value = playbackSettings.playing;
    store.setAnimationPaused(false);
    const viewSettings = await setViewUpdateLimit(limitViewUpdates.value);
    limitViewUpdates.value = viewSettings.limit_view_updates;

    const symbol = setupSymbol.value.trim().toUpperCase();
    const draft = await getWorkspaceDraft();
    const indicatorsWithoutChartDefaults = updateChartIndicatorSelections(
      draft.indicators,
      [],
    );
    if (indicatorsWithoutChartDefaults !== draft.indicators) {
      await saveWorkspaceFile("indicators", indicatorsWithoutChartDefaults);
    }
    applyChartIndicatorSelections([]);
    indicatorSourceUpdate.value = indicatorsWithoutChartDefaults;

    await saveWorkspaceAggregator({
      timeframes: [...new Set(aggregatorTimeframes.value)].sort(
        (left, right) => left - right,
      ),
    });
    await applyWorkspace(symbol);
    await store.initialize();

    if (store.error) throw new Error(store.error);
  } catch (error) {
    setupError.value = messageFrom(error);
  } finally {
    setupBusy.value = false;
  }
}

function selectedIndicatorsFor(timeframe: string): ChartEmaPeriod[] {
  return chartIndicatorSelections.value
    .filter((selection) => selection.timeframe === timeframe)
    .map(({ period }) => period);
}

function readSelectionsSafely(source: string): ChartIndicatorSelection[] {
  try {
    return readChartIndicatorSelections(source);
  } catch {
    return [];
  }
}

function applyChartIndicatorSelections(selections: ChartIndicatorSelection[]) {
  chartIndicatorSelections.value = selections;
}

async function updateChartIndicator(
  timeframe: string,
  period: ChartEmaPeriod,
  enabled: boolean,
) {
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    aggregatorSettingsLoading.value ||
    store.loading ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value ||
    aggregatorApplyBusy.value ||
    timeframeRemovalBusy.value ||
    editorOpen.value ||
    editorDirty.value ||
    (store.isAnimating && !store.animationPaused)
  ) {
    return;
  }

  const cursorToRestore = store.cursor;
  indicatorApplyBusyTimeframe.value = timeframe;
  indicatorApplyError.value = null;
  let savedSource: string | null = null;
  let revisionApplied = false;
  let replayIdToCancel: string | null = null;
  try {
    if (isPlaying.value && !(await updatePlayback(false))) {
      throw new Error("No se pudo pausar la reproducción.");
    }

    const draft = await getWorkspaceDraft();
    const currentSelections = readChartIndicatorSelections(draft.indicators);
    const alreadySelected = currentSelections.some(
      (selection) =>
        selection.timeframe === timeframe && selection.period === period,
    );
    if (alreadySelected === enabled) return;

    const nextSelections = enabled
      ? [...currentSelections, { timeframe, period }]
      : currentSelections.filter(
          (selection) =>
            selection.timeframe !== timeframe || selection.period !== period,
        );
    const nextSource = updateChartIndicatorSelections(
      draft.indicators,
      nextSelections,
    );

    savedSource = draft.indicators;
    await saveWorkspaceFile("indicators", nextSource);
    let appliedBacktestId: string | null = null;
    try {
      ({ backtest: { backtest_id: appliedBacktestId } } =
        await applyWorkspace());
      revisionApplied = true;
    } catch (error) {
      if (error instanceof WorkspaceError && error.status === 503) {
        savedSource = null;
        applyChartIndicatorSelections(
          readChartIndicatorSelections(nextSource),
        );
        indicatorSourceUpdate.value = nextSource;
        throw new Error(
          `No se pudo confirmar si Master activó la revisión. Se conserva el borrador para poder reconciliarlo: ${messageFrom(error)}`,
        );
      }
      try {
        await saveWorkspaceFile("indicators", draft.indicators);
      } catch {
        throw new Error(
          `${messageFrom(error)} No se pudo restaurar indicators.ts.`,
        );
      }
      savedSource = null;
      throw error;
    }

    savedSource = null;
    applyChartIndicatorSelections(readChartIndicatorSelections(nextSource));
    indicatorSourceUpdate.value = nextSource;
    if (appliedBacktestId === null) {
      throw new Error("Master no devolvió el backtest aplicado.");
    }
    const previousAnimationDelay = store.animationDelayMs;
    store.setAnimationDelay(0);
    try {
      await store.initialize();
      if (store.error) throw new Error(store.error);
      if (store.view?.backtest_id !== appliedBacktestId) {
        throw new Error(
          "No se pudo cargar el backtest aplicado antes de recalcular.",
        );
      }

      if (cursorToRestore >= 0) {
        const replay = await startCursorReplay(
          cursorToRestore,
          crypto.randomUUID(),
        );
        replayIdToCancel = replay.replay_id;
        const progress = await waitForCursorReplay(replay);
        replayIdToCancel = null;
        if (progress.status !== "completed") {
          throw new Error(progress.error ?? "No se pudo recalcular el cursor.");
        }
        if (progress.processed_index !== cursorToRestore) {
          throw new Error("El recálculo no llegó a la vela solicitada.");
        }

        await store.initialize();
        if (store.error) throw new Error(store.error);
        if (
          store.view?.backtest_id !== appliedBacktestId ||
          store.cursor !== cursorToRestore
        ) {
          throw new Error(
            "No se pudo restaurar la posición anterior del backtest.",
          );
        }
      }
    } finally {
      store.setAnimationDelay(previousAnimationDelay);
    }
  } catch (error) {
    let message = messageFrom(error);
    if (revisionApplied) {
      message = `La revisión se aplicó, pero no se pudo restaurar el cursor: ${message}`;
    }
    if (replayIdToCancel !== null) {
      try {
        await cancelCursorReplay(replayIdToCancel);
      } catch {
        message = `${message} No se pudo detener el recálculo en Master.`;
      }
    }
    store.error = message;
    if (savedSource !== null) {
      try {
        await saveWorkspaceFile("indicators", savedSource);
      } catch {
        message = `${message} No se pudo restaurar indicators.ts.`;
        store.error = message;
        indicatorApplyError.value = {
          timeframe,
          message,
        };
        return;
      }
    }
    indicatorApplyError.value = { timeframe, message };
  } finally {
    indicatorApplyBusyTimeframe.value = null;
  }
}

async function waitForCursorReplay(
  initialProgress: CursorReplayProgress,
): Promise<CursorReplayProgress> {
  let progress = initialProgress;
  let lastProgressAt = performance.now();
  let lastStatus = progress.status;
  let lastProcessedIndex = progress.processed_index;

  while (progress.status === "queued" || progress.status === "running") {
    await new Promise<void>((resolve) =>
      window.setTimeout(resolve, CURSOR_REPLAY_POLL_INTERVAL_MS),
    );
    const next = await getCursorReplayProgress(progress.replay_id);
    if (
      next.status !== lastStatus ||
      next.processed_index !== lastProcessedIndex
    ) {
      lastProgressAt = performance.now();
      lastStatus = next.status;
      lastProcessedIndex = next.processed_index;
    }
    progress = next;

    if (performance.now() - lastProgressAt >= CURSOR_REPLAY_STALL_TIMEOUT_MS) {
      const cancelled = await cancelCursorReplay(progress.replay_id);
      if (cancelled.status === "completed") return cancelled;
      throw new Error(
        `Cursor Replay se canceló tras ${CURSOR_REPLAY_STALL_TIMEOUT_MS / 60_000} minutos sin progreso.`,
      );
    }
  }

  return progress;
}

async function syncChartIndicatorDraft() {
  try {
    const draft = await getWorkspaceDraft();
    applyChartIndicatorSelections(readSelectionsSafely(draft.indicators));
  } catch (error) {
    store.error = messageFrom(error);
  }
}

async function handleEditorSaved() {
  await syncChartIndicatorDraft();
}

async function handleEditorApplied() {
  await store.initialize();
  await syncChartIndicatorDraft();
}

function requestTimeframeRemoval(timeframe: string) {
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    aggregatorApplyBusy.value ||
    timeframeRemovalBusy.value ||
    aggregatorSettingsLoading.value ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value ||
    store.loading
  ) {
    return;
  }
  timeframeToRemove.value = timeframe;
  timeframeRemovalError.value = null;
  timeframeRemovalOpen.value = true;
}

function cancelTimeframeRemoval() {
  if (timeframeRemovalBusy.value) return;
  timeframeRemovalOpen.value = false;
  timeframeToRemove.value = null;
  timeframeRemovalError.value = null;
}

function restoreAggregatorTimeframes(timeframes: readonly number[]) {
  lastObservedAggregatorTimeframes = [...timeframes];
  aggregatorTimeframes.value = [...timeframes];
}

async function applyNewAggregatorTimeframes(
  timeframes: readonly number[],
  previousTimeframes: readonly number[],
) {
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    aggregatorApplyBusy.value ||
    timeframeRemovalBusy.value ||
    aggregatorSettingsLoading.value ||
    showWelcome.value ||
    store.loading ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value
  ) {
    restoreAggregatorTimeframes(previousTimeframes);
    return;
  }

  aggregatorApplyBusy.value = true;
  store.error = null;
  aggregatorApplyError.value = null;
  let draftSaved = false;
  let workspaceApplied = false;
  try {
    if (isPlaying.value && !(await updatePlayback(false))) {
      throw new Error("No se pudo pausar la reproducción.");
    }
    await saveWorkspaceAggregator({
      timeframes: [...new Set(timeframes)].sort((left, right) => left - right),
    });
    draftSaved = true;
    await applyWorkspace();
    workspaceApplied = true;
    await store.initialize();
  } catch (error) {
    if (!workspaceApplied) {
      if (draftSaved) {
        try {
          await saveWorkspaceAggregator({
            timeframes: [...previousTimeframes],
          });
        } catch {
          store.error = `${messageFrom(error)} No se pudo restaurar la configuración anterior.`;
        }
      }
      restoreAggregatorTimeframes(previousTimeframes);
    }
    aggregatorApplyError.value = messageFrom(error);
    if (!store.error) store.error = aggregatorApplyError.value;
  } finally {
    aggregatorApplyBusy.value = false;
  }
}

async function confirmTimeframeRemoval() {
  const timeframe = timeframeToRemove.value;
  if (!timeframe || timeframeRemovalBusy.value) return;
  const minutesToRemove = aggregatorTimeframes.value.find(
    (minutes) => formatTimeframe(minutes) === timeframe,
  );
  if (
    minutesToRemove === undefined &&
    !store.chartTimeframes.includes(timeframe)
  ) {
    timeframeRemovalError.value =
      "No se encontró el timeframe en la configuración actual.";
    return;
  }

  const previousTimeframes = [...aggregatorTimeframes.value];
  const nextTimeframes = aggregatorTimeframes.value.filter(
    (minutes) => minutes !== minutesToRemove,
  );
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    aggregatorApplyBusy.value ||
    aggregatorSettingsLoading.value ||
    store.loading ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value
  ) {
    timeframeRemovalError.value =
      "Espera a que termine la operación actual antes de eliminar el timeframe.";
    return;
  }

  timeframeRemovalBusy.value = true;
  timeframeRemovalError.value = null;
  let savedNextTimeframes = false;
  let savedNextIndicators = false;
  let previousIndicatorSource: string | null = null;
  let workspaceApplied = false;
  try {
    if (isPlaying.value && !(await updatePlayback(false))) {
      throw new Error("No se pudo pausar la reproducción.");
    }
    const draft = await getWorkspaceDraft();
    const currentSelections = readSelectionsSafely(draft.indicators);
    const nextSelections = currentSelections.filter(
      (selection) => selection.timeframe !== timeframe,
    );
    const nextIndicatorSource =
      nextSelections.length === currentSelections.length
        ? draft.indicators
        : updateChartIndicatorSelections(draft.indicators, nextSelections);

    await saveWorkspaceAggregator({
      timeframes: [...new Set(nextTimeframes)].sort(
        (left, right) => left - right,
      ),
    });
    savedNextTimeframes = true;
    if (nextIndicatorSource !== draft.indicators) {
      previousIndicatorSource = draft.indicators;
      await saveWorkspaceFile("indicators", nextIndicatorSource);
      savedNextIndicators = true;
    }
    await applyWorkspace();
    workspaceApplied = true;
    if (savedNextIndicators) {
      applyChartIndicatorSelections(nextSelections);
      indicatorSourceUpdate.value = nextIndicatorSource;
    }
    lastObservedAggregatorTimeframes = [...nextTimeframes];
    aggregatorTimeframes.value = nextTimeframes;
    await store.initialize();
    timeframeRemovalOpen.value = false;
    timeframeToRemove.value = null;
  } catch (error) {
    let failure = error;
    if (!workspaceApplied) {
      if (savedNextIndicators && previousIndicatorSource !== null) {
        try {
          await saveWorkspaceFile("indicators", previousIndicatorSource);
        } catch {
          failure = new Error(
            `${messageFrom(failure)} No se pudo restaurar indicators.ts.`,
          );
        }
      }
      if (savedNextTimeframes) {
        try {
          await saveWorkspaceAggregator({ timeframes: previousTimeframes });
        } catch {
          failure = new Error(
            `${messageFrom(failure)} No se pudo restaurar la configuración anterior.`,
          );
        }
      }
      restoreAggregatorTimeframes(previousTimeframes);
    }
    timeframeRemovalError.value = messageFrom(failure);
  } finally {
    timeframeRemovalBusy.value = false;
  }
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function addCustomTimeframe() {
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    !canAddCustomTimeframe.value ||
    customTimeframeMinutes.value === null
  ) {
    return;
  }
  aggregatorTimeframes.value = [
    ...new Set([...aggregatorTimeframes.value, customTimeframeMinutes.value]),
  ].sort((left, right) => left - right);
  customTimeframeMinutes.value = null;
}

async function togglePlayback() {
  if (
    indicatorApplyBusyTimeframe.value !== null ||
    isResetting.value ||
    playbackRequestPending.value
  ) {
    return;
  }
  const canResumeAnimation = store.isAnimating && store.animationPaused;
  if (
    !isPlaying.value &&
    !canResumeAnimation &&
    (store.loading || store.isAnimating || !store.canGoNext)
  ) {
    return;
  }
  if (!isPlaying.value && canResumeAnimation && !store.canGoNext) {
    store.setAnimationPaused(false);
    return;
  }
  await updatePlayback(!isPlaying.value);
}

async function updatePlayback(playing: boolean): Promise<boolean> {
  if (isResetting.value || playbackRequestPending.value) return false;
  if (store.finishCompleted) {
    if (playing && !store.canGoNext && !store.animationPaused) return false;
    isPlaying.value = playing;
    store.setAnimationPaused(!playing);
    if (playing && !store.isAnimating) {
      const targetIndex = store.barCount - 1;
      void store
        .animateCursorTo(targetIndex)
        .then(() => {
          if (store.finishCompleted && store.cursor >= targetIndex) {
            isPlaying.value = false;
            store.setAnimationPaused(false);
          }
        })
        .catch((error: unknown) => {
          store.error = messageFrom(error);
          isPlaying.value = false;
        });
    }
    return true;
  }
  playbackRequestPending.value = true;
  const previous = isPlaying.value;
  const wasAnimationPaused = store.animationPaused;
  isPlaying.value = playing;
  store.setAnimationPaused(!playing);
  try {
    const settings = await setPlaybackEnabled(playing);
    isPlaying.value = settings.playing;
    store.setAnimationPaused(!settings.playing);
    return true;
  } catch (error) {
    isPlaying.value = previous;
    store.setAnimationPaused(wasAnimationPaused);
    store.error = messageFrom(error);
    return false;
  } finally {
    playbackRequestPending.value = false;
  }
}

async function stepPrev() {
  if (indicatorApplyBusyTimeframe.value !== null || isResetting.value) return;
  if (isPlaying.value && !(await updatePlayback(false))) return;
  await flushBatchSizeUpdate();
  await store.prev(batchSize.value);
}

async function stepNext() {
  if (indicatorApplyBusyTimeframe.value !== null || isResetting.value) return;
  if (isPlaying.value && !(await updatePlayback(false))) return;
  await flushBatchSizeUpdate();
  await store.next(batchSize.value);
}

function scheduleSpeedUpdate(speed: number) {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
  }
  speedUpdateTimeout = window.setTimeout(() => {
    speedUpdateTimeout = null;
    void queueSpeedUpdate(speed);
  }, 150);
}

function queueSpeedUpdate(speed: number): Promise<void> {
  speedUpdateQueue = speedUpdateQueue
    .then(async () => {
      const settings = await setPlaybackSpeed(speed);
      confirmedSpeed = settings.speed;
      if (replaySpeed.value === speed) replaySpeed.value = settings.speed;
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
      if (replaySpeed.value === speed) replaySpeed.value = confirmedSpeed;
    });
  return speedUpdateQueue;
}

function scheduleBatchSizeUpdate(size: number) {
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
  }
  batchSizeUpdateTimeout = window.setTimeout(() => {
    batchSizeUpdateTimeout = null;
    void queueBatchSizeUpdate(size);
  }, 150);
}

function queueBatchSizeUpdate(size: number): Promise<void> {
  batchSizeUpdateQueue = batchSizeUpdateQueue
    .then(async () => {
      const settings = await setPlaybackBatchSize(size);
      confirmedBatchSize = settings.batch_size;
      if (batchSize.value === size) batchSize.value = settings.batch_size;
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
      if (batchSize.value === size) batchSize.value = confirmedBatchSize;
    });
  return batchSizeUpdateQueue;
}

async function flushBatchSizeUpdate() {
  while (true) {
    if (batchSizeUpdateTimeout !== null) {
      window.clearTimeout(batchSizeUpdateTimeout);
      batchSizeUpdateTimeout = null;
      void queueBatchSizeUpdate(batchSize.value);
    }

    const queuedUpdate = batchSizeUpdateQueue;
    await queuedUpdate;
    if (
      batchSizeUpdateTimeout === null &&
      batchSizeUpdateQueue === queuedUpdate
    ) {
      return;
    }
  }
}

async function updateViewUpdateLimit(enabled: boolean) {
  if (isResetting.value) return;
  const previous = !enabled;
  try {
    const settings = await setViewUpdateLimit(enabled);
    limitViewUpdates.value = settings.limit_view_updates;
  } catch (error) {
    limitViewUpdates.value = previous;
    store.error = messageFrom(error);
  }
}

function applyPlaybackSettings(settings: PlaybackSettings) {
  isPlaying.value = settings.playing;
  store.setAnimationPaused(false);
  replaySpeed.value = settings.speed;
  batchSize.value = settings.batch_size;
  confirmedSpeed = settings.speed;
  confirmedBatchSize = settings.batch_size;
  store.setAnimationDelay(replayCandleDelayMs.value);
  limitViewUpdates.value = settings.limit_view_updates;
  playbackReady.value = true;
}

function cancelPendingPlaybackSettingUpdates() {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
  }
}

async function flushPendingPlaybackSettingUpdates() {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
    if (replaySpeed.value !== confirmedSpeed) {
      void queueSpeedUpdate(replaySpeed.value);
    }
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
    if (batchSize.value !== confirmedBatchSize) {
      void queueBatchSizeUpdate(batchSize.value);
    }
  }
  await Promise.all([speedUpdateQueue, batchSizeUpdateQueue]);
}

async function cancelFinish() {
  if (!isFinishing.value || isCancellingFinish.value) return;
  const finishId = finishJobId.value;
  if (finishId === null) {
    cancelBeforeFinishId = true;
    isCancellingFinish.value = true;
    return;
  }
  finishActionError.value = null;
  isCancellingFinish.value = true;
  try {
    applyFinishProgress(await cancelMasterFinish(finishId));
  } catch (error) {
    finishActionError.value = messageFrom(error);
    isCancellingFinish.value = false;
  }
}

async function finishBacktest() {
  if (
    isResetting.value ||
    isFinishing.value ||
    store.finishCompleted ||
    !store.canGoNext
  ) {
    return;
  }
  isFinishing.value = true;
  isCancellingFinish.value = false;
  finishActionError.value = null;
  finishCursorIndex.value = store.view?.index ?? null;
  finishJobId.value = null;
  lastFinishProgress.value = null;
  cancelBeforeFinishId = false;
  finishRequestId ??= crypto.randomUUID();
  store.setAnimationDelay(0);

  try {
    await flushPendingPlaybackSettingUpdates();
    isPlaying.value = false;
    store.setAnimationPaused(false);
    const progress = await startFinish(finishRequestId);
    applyFinishProgress(progress);
    if (cancelBeforeFinishId) {
      cancelBeforeFinishId = false;
      if (["queued", "running", "cancelling"].includes(progress.status)) {
        isCancellingFinish.value = true;
        applyFinishProgress(await cancelMasterFinish(progress.finish_id));
      }
    }
  } catch (error) {
    cancelBeforeFinishId = false;
    isCancellingFinish.value = false;
    const message = messageFrom(error);
    store.error = message;
    finishActionError.value = message;
    isFinishing.value = false;
    store.setAnimationDelay(replayCandleDelayMs.value);
  }
}

async function resetBacktest() {
  const symbol = store.view?.symbol;
  const revisionId = store.view?.revision_id;
  if (
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value ||
    store.loading ||
    symbol === null ||
    symbol === undefined ||
    revisionId === undefined
  ) {
    return;
  }

  isResetting.value = true;
  store.setAnimationPaused(true);
  store.error = null;
  try {
    await flushPendingPlaybackSettingUpdates();
    const playbackSettings = await setPlaybackEnabled(false);
    isPlaying.value = playbackSettings.playing;
    await createBacktest(symbol, crypto.randomUUID(), revisionId);

    isPlaying.value = false;
    isCancellingFinish.value = false;
    finishActionError.value = null;
    finishCursorIndex.value = null;
    finishJobId.value = null;
    lastFinishProgress.value = null;
    finishRequestId = null;
    cancelBeforeFinishId = false;
    store.setAnimationDelay(replayCandleDelayMs.value);
    await store.initialize();
    if (store.error) throw new Error(store.error);
  } catch (error) {
    store.error = messageFrom(error);
  } finally {
    if (store.isAnimating) store.setAnimationPaused(false);
    isResetting.value = false;
  }
}

function applyFinishProgress(progress: FinishProgress) {
  const previous = lastFinishProgress.value;
  if (previous?.finish_id === progress.finish_id) {
    const terminal = ["cancelled", "completed", "failed"];
    const statusRank: Record<FinishProgress["status"], number> = {
      queued: 0,
      running: 1,
      cancelling: 2,
      cancelled: 3,
      completed: 3,
      failed: 3,
    };
    if (
      terminal.includes(previous.status) ||
      statusRank[progress.status] < statusRank[previous.status] ||
      (previous.processed_index !== null &&
        progress.processed_index !== null &&
        progress.processed_index < previous.processed_index)
    ) {
      return;
    }
  }
  lastFinishProgress.value = progress;
  finishJobId.value = progress.finish_id;
  finishCursorIndex.value = progress.processed_index;
  isCancellingFinish.value = progress.status === "cancelling";

  if (
    progress.status === "queued" ||
    progress.status === "running" ||
    progress.status === "cancelling"
  ) {
    isFinishing.value = true;
    store.setAnimationDelay(0);
    return;
  }

  isFinishing.value = false;
  isCancellingFinish.value = false;
  finishRequestId = null;
  if (progress.status === "failed" && progress.error) {
    store.error = progress.error;
  }
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "Error inesperado";
}

function enqueueMasterUpdate(update: MasterUpdate) {
  const isSameFinishedBacktest =
    store.finishCompleted &&
    update.status.backtest_id === store.view?.backtest_id;
  if (!isSameFinishedBacktest) {
    isPlaying.value = update.playing && update.status.can_next;
  }
  if (
    update.finish_progress !== null &&
    (isFinishing.value ||
      ["queued", "running", "cancelling"].includes(
        update.finish_progress.status,
      ))
  ) {
    applyFinishProgress(update.finish_progress);
  } else if (
    isFinishing.value &&
    update.status.backtest_id === store.view?.backtest_id
  ) {
    finishCursorIndex.value = update.status.index;
  }
  pendingMasterUpdate = update;
  if (processingMasterUpdates) return;
  processingMasterUpdates = true;
  void drainMasterUpdates();
}

async function drainMasterUpdates() {
  try {
    while (mounted && pendingMasterUpdate !== null) {
      const update = pendingMasterUpdate;
      pendingMasterUpdate = null;
      await store.receiveUpdate(update);
      if (
        update.finish_progress !== null &&
        ["cancelled", "completed", "failed"].includes(
          update.finish_progress.status,
        )
      ) {
        store.setAnimationDelay(replayCandleDelayMs.value);
      }
    }
  } catch {
    // The store reports user-facing errors; keep the stream able to recover.
  } finally {
    processingMasterUpdates = false;
    if (mounted && pendingMasterUpdate !== null) {
      enqueueMasterUpdate(pendingMasterUpdate);
    }
  }
}

watch(replaySpeed, (speed) => {
  if (!isFinishing.value) store.setAnimationDelay(replayCandleDelayMs.value);
  if (playbackReady.value && !isFinishing.value && speed !== confirmedSpeed) {
    scheduleSpeedUpdate(speed);
  }
});

watch(batchSize, (size) => {
  if (!isFinishing.value) store.setAnimationDelay(replayCandleDelayMs.value);
  if (
    playbackReady.value &&
    !isFinishing.value &&
    size !== confirmedBatchSize
  ) {
    scheduleBatchSizeUpdate(size);
  }
});

watch(
  aggregatorTimeframes,
  (selectedTimeframes) => {
    const previousTimeframes = lastObservedAggregatorTimeframes;
    const nextTimeframes = [...selectedTimeframes];
    const removedTimeframe = previousTimeframes.find(
      (timeframe) => !nextTimeframes.includes(timeframe),
    );
    const addedTimeframe = nextTimeframes.some(
      (timeframe) => !previousTimeframes.includes(timeframe),
    );
    if (removedTimeframe === undefined && !addedTimeframe) return;

    lastObservedAggregatorTimeframes = nextTimeframes;
    aggregatorApplyError.value = null;
    if (aggregatorSettingsLoading.value || showWelcome.value) return;
    if (removedTimeframe !== undefined) {
      restoreAggregatorTimeframes(previousTimeframes);
      requestTimeframeRemoval(formatTimeframe(removedTimeframe));
      return;
    }

    void applyNewAggregatorTimeframes(
      nextTimeframes,
      previousTimeframes,
    );
  },
  { deep: true },
);

const priceFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const lastPrice = computed(() => store.lastBar?.close);
const animationIsPaused = computed(
  () => store.isAnimating && store.animationPaused,
);
const integerFormatter = new Intl.NumberFormat("es-ES");
const teleportDateFormatter = new DateFormatter("es-ES", {
  dateStyle: "medium",
});
const teleportDateLabel = computed(() =>
  teleportDate.value
    ? teleportDateFormatter.format(teleportDate.value.toDate("UTC"))
    : "Teleport",
);
const datasetHashLabel = computed(
  () => store.view?.dataset_sha256?.slice(0, 8) ?? "—",
);
const backtestIdLabel = computed(
  () => store.view?.backtest_id?.slice(0, 8) ?? "—",
);
const barsProgressLabel = computed(
  () =>
    `${integerFormatter.format(Math.max(store.cursor + 1, 0))} / ${integerFormatter.format(store.barCount)}`,
);
const finishProgressValue = computed(() =>
  Math.min(Math.max((finishCursorIndex.value ?? -1) + 1, 0), store.barCount),
);
const finishProgressLabel = computed(
  () =>
    `${integerFormatter.format(finishProgressValue.value)} / ${integerFormatter.format(store.barCount)}`,
);
const lastPriceLabel = computed(() =>
  lastPrice.value == null ? "—" : priceFormatter.format(lastPrice.value),
);
const showWelcome = computed(() => store.view?.status === "idle");

onMounted(() => {
  void getWorkspaceDraft()
    .then((draft) => {
      lastObservedAggregatorTimeframes = [...draft.aggregator.timeframes];
      aggregatorTimeframes.value = [...draft.aggregator.timeframes];
      applyChartIndicatorSelections(
        readSelectionsSafely(draft.indicators),
      );
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
    })
    .finally(() => {
      aggregatorSettingsLoading.value = false;
    });

  void getAvailableDatasets()
    .then((symbols) => {
      availableSymbols.value = symbols;
      setupSymbol.value = symbols.includes("BTCUSDT")
        ? "BTCUSDT"
        : (symbols[0] ?? "");
    })
    .catch((error: unknown) => {
      datasetError.value = messageFrom(error);
    })
    .finally(() => {
      datasetsLoading.value = false;
    });

  void store.initialize().finally(() => {
    if (!mounted) return;
    void getPlaybackSettings()
      .then(applyPlaybackSettings)
      .catch((error: unknown) => {
        store.error = messageFrom(error);
      })
      .finally(() => {
        if (!mounted) return;
        stopMasterUpdates = subscribeMasterUpdates((update) => {
          enqueueMasterUpdate(update);
        });
      });
  });
});

onUnmounted(() => {
  mounted = false;
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
  }
  stopMasterUpdates?.();
});

watch(timeframeRemovalOpen, (open) => {
  if (open || timeframeRemovalBusy.value) return;
  timeframeToRemove.value = null;
  timeframeRemovalError.value = null;
});
</script>

<template>
  <UApp>
    <main class="app" :class="{ 'app--welcome': showWelcome }">
      <template v-if="showWelcome">
        <section class="welcome-screen" aria-labelledby="welcome-title">
          <div class="welcome-content">
            <span class="welcome-eyebrow">BACKTEST LAB</span>
            <h1 id="welcome-title">Prepara tu backtest</h1>
            <p class="welcome-intro">
              Configura el mercado, la reproducción y tu lógica. El backtest no
              comenzará hasta que confirmes.
            </p>

            <UAlert
              v-if="setupError || store.error || datasetError"
              color="error"
              variant="subtle"
              icon="i-lucide-circle-alert"
              title="No se pudo preparar el backtest"
              :description="
                setupError ?? datasetError ?? store.error ?? undefined
              "
              class="welcome-error"
            />

            <div class="setup-grid">
              <UCard as="section" variant="outline" class="setup-card">
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-database"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Mercado y datos</h2>
                      <p>Elige el símbolo del dataset que quieres recorrer.</p>
                    </div>
                  </div>
                  <UFormField
                    label="Dataset (símbolo)"
                    description="Solo aparecen símbolos que tienen un archivo -1m.parquet disponible."
                    :error="setupSymbolError"
                  >
                    <USelect
                      id="setup-symbol"
                      v-model="setupSymbol"
                      class="setup-symbol-input"
                      :items="availableSymbols"
                      placeholder="Selecciona un dataset"
                      :loading="datasetsLoading"
                      :disabled="
                        datasetsLoading ||
                        availableSymbols.length === 0 ||
                        setupBusy ||
                        editorOpen
                      "
                      aria-label="Seleccionar dataset por símbolo"
                    />
                  </UFormField>
                  <div class="setup-fixed-setting">
                    <span>Intervalo de origen</span>
                    <UBadge color="neutral" variant="soft">1m</UBadge>
                    <span class="setup-fixed-note">
                      El dataset fuente usa velas de un minuto; se procesa
                      completo, sin filtro de fechas.
                    </span>
                  </div>
                  <p class="setup-hint">
                    El backtest nuevo comienza solo con velas OHLC. Añade los
                    indicadores desde el encabezado de cada gráfico.
                  </p>
                </div>
              </UCard>

              <UCard as="section" variant="outline" class="setup-card">
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-gauge"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Reproducción</h2>
                      <p>Ajusta cómo avanzará el cursor al iniciar.</p>
                    </div>
                  </div>
                  <div class="setup-slider">
                    <label for="setup-replay-speed">Velocidad</label>
                    <USlider
                      id="setup-replay-speed"
                      v-model="replaySpeed"
                      aria-label="Velocidad inicial de reproducción"
                      :min="1"
                      :max="100"
                      :step="1"
                      :disabled="!playbackReady || setupBusy || editorOpen"
                      color="neutral"
                      :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
                    />
                    <output>{{ replaySpeed }}%</output>
                  </div>
                  <div class="setup-slider">
                    <label for="setup-batch-size">Velas por avance</label>
                    <USlider
                      id="setup-batch-size"
                      v-model="batchSize"
                      aria-label="Velas por avance"
                      :min="MIN_ADVANCE_BATCH_SIZE"
                      :max="MAX_ADVANCE_BATCH_SIZE"
                      :step="MAX_ADVANCE_BATCH_SIZE / 10"
                      :disabled="!playbackReady || setupBusy || editorOpen"
                      color="neutral"
                      :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
                    />
                    <output>{{ batchSize.toLocaleString() }}</output>
                  </div>
                  <USwitch
                    v-model="limitViewUpdates"
                    color="primary"
                    label="Limitar actualizaciones de vista"
                    description="Reduce las actualizaciones visuales durante la reproducción rápida."
                    :disabled="!playbackReady || setupBusy || editorOpen"
                  />
                </div>
              </UCard>

              <UCard
                as="section"
                variant="outline"
                class="setup-card setup-card--aggregator"
              >
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-letter-t"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Timeframes deseados</h2>
                      <p>Elige los intervalos que tendrá el nuevo backtest.</p>
                    </div>
                  </div>
                  <div class="setup-aggregator-settings">
                    <label for="setup-aggregator-timeframes">
                      Timeframes del Agregador
                    </label>
                    <USelect
                      id="setup-aggregator-timeframes"
                      v-model="aggregatorTimeframes"
                      :items="timeframeOptions"
                      multiple
                      value-key="value"
                      size="sm"
                      color="neutral"
                      :disabled="aggregatorSettingsLoading || setupBusy"
                      placeholder="Elige uno o más"
                      aria-describedby="setup-aggregator-timeframes-help"
                    />
                    <div class="custom-timeframe">
                      <UInput
                        v-model.number="customTimeframeMinutes"
                        type="number"
                        min="2"
                        step="1"
                        size="sm"
                        color="neutral"
                        :disabled="aggregatorSettingsLoading || setupBusy"
                        placeholder="Minutos"
                        aria-label="Nuevo timeframe en minutos"
                      />
                      <UButton
                        size="sm"
                        color="neutral"
                        variant="outline"
                        :disabled="
                          aggregatorSettingsLoading ||
                          setupBusy ||
                          !canAddCustomTimeframe
                        "
                        @click="addCustomTimeframe"
                      >
                        Añadir
                      </UButton>
                    </div>
                    <p
                      id="setup-aggregator-timeframes-help"
                      class="setup-hint"
                    >
                      Elige intervalos o añade minutos enteros mayores que 1.
                      Se aplican desde velas de 1m.
                    </p>
                    <p
                      v-if="aggregatorTimeframes.length === 0"
                      class="setup-timeframe-error"
                      role="status"
                    >
                      Selecciona al menos un timeframe para iniciar.
                    </p>
                  </div>
                </div>
              </UCard>
            </div>

            <div class="setup-footer">
              <p class="welcome-cursor-note">
                El cursor empezará antes de la primera vela. Podrás usar Next o
                Play cuando el backtest haya comenzado.
              </p>
              <UButton
                type="button"
                color="primary"
                size="lg"
                trailing-icon="i-lucide-arrow-right"
                :loading="setupBusy || store.loading"
                :disabled="
                  !playbackReady ||
                  datasetsLoading ||
                  aggregatorSettingsLoading ||
                  availableSymbols.length === 0 ||
                  aggregatorTimeframes.length === 0 ||
                  setupBusy ||
                  editorOpen ||
                  store.loading ||
                  Boolean(setupSymbolError)
                "
                @click="startConfiguredBacktest"
              >
                Continuar
              </UButton>
            </div>
          </div>
        </section>
      </template>

      <template v-else>
        <UProgress
          :model-value="Math.max(store.cursor + 1, 0)"
          :max="store.barCount || 1"
          color="warning"
          size="xs"
          aria-label="Progreso del backtest"
        />

        <header class="app-header">
        <div
          class="market-summary"
          role="group"
          aria-label="Información del dataset y backtest"
        >
          <div class="header-stat app-heading">
            <span>Activo</span>
            <h1>{{ store.symbol ?? "Conectando con Master" }}</h1>
          </div>

          <div class="header-stat last-price">
            <span>Precio</span>
            <strong>{{ lastPriceLabel }}</strong>
          </div>

          <div class="header-stat header-stat-dataset">
            <span>Dataset</span>
            <strong
              :title="store.view?.dataset_sha256 ?? 'Hash no disponible'"
            >
              {{ datasetHashLabel }}
            </strong>
          </div>

          <div class="header-stat header-stat-bars">
            <span>Barras</span>
            <strong title="Barras recorridas / total de barras del dataset">
              {{ barsProgressLabel }}
            </strong>
          </div>

          <div class="header-stat header-stat-backtest">
            <span>Backtest</span>
            <strong :title="store.view?.backtest_id ?? 'Sin backtest activo'">
              {{ backtestIdLabel }}
            </strong>
          </div>

          <UPopover
            :content="{ align: 'end' }"
            :ui="{
              content: 'border border-border bg-floating',
            }"
          >
            <UButton
              type="button"
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-letter-t"
              :loading="aggregatorApplyBusy"
              :aria-label="`Timeframes del Agregador: ${aggregatorTimeframesLabel}`"
              :disabled="
                aggregatorSettingsLoading ||
                aggregatorApplyBusy ||
                indicatorApplyBusyTimeframe !== null ||
                store.loading ||
                isResetting
              "
            >
              <span class="aggregator-trigger-label">
                {{ aggregatorTimeframesLabel }}
              </span>
            </UButton>

            <template #content>
              <div class="aggregator-settings">
                <h2>Timeframes del Agregador</h2>
                <label for="header-aggregator-timeframes">Intervalos</label>
                <USelect
                  id="header-aggregator-timeframes"
                  v-model="aggregatorTimeframes"
                  :items="timeframeOptions"
                  multiple
                  value-key="value"
                  size="sm"
                  color="neutral"
                  :disabled="
                    aggregatorSettingsLoading ||
                    aggregatorApplyBusy ||
                    indicatorApplyBusyTimeframe !== null ||
                    store.loading
                  "
                  placeholder="Elige uno o más"
                  aria-describedby="header-aggregator-timeframes-help"
                />
                <div class="custom-timeframe">
                  <UInput
                    v-model.number="customTimeframeMinutes"
                    type="number"
                    min="2"
                    step="1"
                    size="sm"
                    color="neutral"
                    :disabled="
                      aggregatorSettingsLoading ||
                      aggregatorApplyBusy ||
                      indicatorApplyBusyTimeframe !== null ||
                      store.loading
                    "
                    placeholder="Minutos"
                    aria-label="Nuevo timeframe en minutos"
                  />
                  <UButton
                    size="sm"
                    color="neutral"
                    variant="outline"
                    :disabled="
                      aggregatorSettingsLoading ||
                      aggregatorApplyBusy ||
                      indicatorApplyBusyTimeframe !== null ||
                      store.loading ||
                      !canAddCustomTimeframe
                    "
                    @click="addCustomTimeframe"
                  >
                    Añadir
                  </UButton>
                </div>
                <p id="header-aggregator-timeframes-help">
                  Elige intervalos o añade minutos enteros mayores que 1. Se
                  aplican desde velas de 1m. Los cambios se aplican
                  automáticamente.
                </p>
                <UAlert
                  v-if="aggregatorApplyError"
                  color="error"
                  variant="subtle"
                  title="No se pudo aplicar el timeframe"
                  :description="aggregatorApplyError"
                />
              </div>
            </template>
          </UPopover>
        </div>

        <div class="app-toolbar">
          <div class="header-status-slot">
            <UBadge
              v-if="isPlaying || store.loading || store.error || animationIsPaused"
              class="header-status-badge"
              :color="
                store.error
                  ? 'error'
                  : isPlaying
                    ? 'success'
                    : animationIsPaused
                      ? 'neutral'
                      : 'warning'
              "
              variant="soft"
              size="sm"
            >
              {{
                store.error
                  ? "Error"
                  : isPlaying
                    ? "playing"
                    : animationIsPaused
                      ? "Pausado"
                      : "Procesando"
              }}
            </UBadge>
          </div>
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="outline"
            aria-haspopup="dialog"
            :aria-expanded="editorOpen"
            :disabled="
              isResetting ||
              aggregatorApplyBusy ||
              indicatorApplyBusyTimeframe !== null
            "
            @click="openEditor"
            aria-label="Editor"
          >
            <CodeXml class="header-action-icon" aria-hidden="true" />
            <span class="header-action-label">Editor</span>
          </UButton>
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="outline"
            aria-haspopup="dialog"
            :aria-expanded="settingsOpen"
            :disabled="isResetting"
            @click="settingsOpen = true"
            aria-label="Configuración"
          >
            <UIcon
              name="i-lucide-settings-2"
              class="header-action-icon"
              aria-hidden="true"
            />
            <span class="header-action-label">Configuración</span>
          </UButton>
        </div>
        </header>

        <section class="chart-card" aria-label="Gráficos por timeframe">
          <div class="chart-grid">
            <BacktestChart
              v-for="timeframe in store.chartTimeframes"
              :key="`${store.view?.backtest_id ?? 'idle'}:${store.view?.revision_id ?? 'builtin'}:${timeframe}`"
              :timeframe="timeframe"
              :follow-latest="isPlaying || store.loading"
              :remove-disabled="
                aggregatorSettingsLoading ||
                aggregatorApplyBusy ||
                store.loading ||
                isResetting ||
                isFinishing ||
                playbackRequestPending ||
                timeframeRemovalBusy ||
                indicatorApplyBusyTimeframe !== null
              "
              :selected-indicators="selectedIndicatorsFor(timeframe)"
              :indicator-disabled="
                aggregatorSettingsLoading ||
                timeframeRemovalBusy ||
                store.loading ||
                isResetting ||
                isFinishing ||
                playbackRequestPending ||
                aggregatorApplyBusy ||
                indicatorApplyBusyTimeframe !== null ||
                editorOpen ||
                editorDirty ||
                (store.isAnimating && !store.animationPaused)
              "
              :indicator-busy="indicatorApplyBusyTimeframe === timeframe"
              :indicator-error="
                indicatorApplyError?.timeframe === timeframe
                  ? indicatorApplyError.message
                  : null
              "
              @remove="requestTimeframeRemoval"
              @toggle-indicator="updateChartIndicator"
            />
          </div>
        </section>

        <section class="replay-bar" aria-label="Controles de replay">
        <div class="replay-controls">
          <UButton
            type="button"
            class="replay-button"
            color="neutral"
            variant="outline"
            size="sm"
            :disabled="!store.view?.backtest_id || reportLoading"
            :loading="reportLoading"
            @click="openReport"
          >
            <FileText class="replay-icon" aria-hidden="true" />
            Report
          </UButton>
          <div class="replay-main-controls">
            <div
              class="replay-date-control"
              role="group"
              aria-label="Fecha de destino para teleport"
            >
              <UPopover
                v-model:open="teleportDatePickerOpen"
                :content="{ align: 'center' }"
                :ui="{ content: 'border border-border bg-floating' }"
              >
                <UButton
                  type="button"
                  class="replay-button"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  icon="i-lucide-calendar"
                  :aria-label="`Seleccionar fecha de destino: ${teleportDateLabel}`"
                  title="El desplazamiento al destino estará disponible más adelante"
                >
                  {{ teleportDateLabel }}
                </UButton>

                <template #content>
                  <UCalendar
                    v-model="teleportDate"
                    class="p-2"
                    color="neutral"
                    variant="subtle"
                    size="sm"
                    locale="es-ES"
                    aria-label="Calendario para elegir la fecha de destino"
                    @update:model-value="teleportDatePickerOpen = false"
                  />
                </template>
              </UPopover>
            </div>

            <div class="replay-navigation" role="group" aria-label="Navegación de velas">
              <UButton
                type="button"
                class="replay-button"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="
                  isResetting ||
                  indicatorApplyBusyTimeframe !== null ||
                  store.loading ||
                  isFinishing ||
                  (store.isAnimating && !store.animationPaused) ||
                  !store.canGoPrev
                "
                :title="`Retroceder hasta ${batchSize.toLocaleString()} velas`"
                @click="stepPrev"
              >
                <StepBack class="replay-icon" aria-hidden="true" />
                Prev
              </UButton>

              <UButton
                type="button"
                class="replay-button replay-button-icon"
                color="neutral"
                variant="outline"
                size="sm"
                square
                :disabled="
                  isResetting ||
                  indicatorApplyBusyTimeframe !== null ||
                  playbackRequestPending ||
                  isFinishing ||
                  (!isPlaying &&
                    !(store.isAnimating && store.animationPaused) &&
                    (store.loading || store.isAnimating || !store.canGoNext))
                "
                :aria-label="isPlaying ? 'Pausar reproducción' : 'Iniciar reproducción'"
                :aria-pressed="isPlaying"
                :title="isPlaying ? 'Pausar reproducción' : 'Iniciar reproducción'"
                @click="togglePlayback"
              >
                <Pause v-if="isPlaying" class="replay-icon" aria-hidden="true" />
                <Play v-else class="replay-icon" aria-hidden="true" />
              </UButton>

              <UButton
                type="button"
                class="replay-button"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="
                  isResetting ||
                  indicatorApplyBusyTimeframe !== null ||
                  store.loading ||
                  isFinishing ||
                  (store.isAnimating && !store.animationPaused) ||
                  !store.canGoNext
                "
                :title="`Avanzar hasta ${batchSize.toLocaleString()} velas`"
                @click="stepNext"
              >
                Next
                <StepForward class="replay-icon" aria-hidden="true" />
              </UButton>
            </div>

            <div class="replay-speed" role="group" aria-label="Velocidad de avance">
              <span class="replay-speed-label">Speed</span>
              <USlider
                v-model="replaySpeed"
                aria-label="Velocidad de avance"
                :min="1"
                :max="100"
                :step="1"
                :disabled="
                  isResetting ||
                  isFinishing ||
                  indicatorApplyBusyTimeframe !== null
                "
                size="xs"
                color="neutral"
                :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
              />
              <output class="replay-speed-value">
                {{ replaySpeed }}%
              </output>
            </div>

            <div class="replay-batch-size" role="group" aria-label="Tamaño del batch">
              <span class="replay-speed-label">Batch</span>
              <USlider
                v-model="batchSize"
                aria-label="Velas por evento"
                :min="MIN_ADVANCE_BATCH_SIZE"
                :max="MAX_ADVANCE_BATCH_SIZE"
                :step="MAX_ADVANCE_BATCH_SIZE / 10"
                :disabled="
                  isResetting ||
                  isFinishing ||
                  indicatorApplyBusyTimeframe !== null
                "
                size="xs"
                color="neutral"
                :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
              />
              <output class="replay-speed-value">
                {{ batchSize.toLocaleString() }}
              </output>
            </div>
          </div>

          <UButton
            type="button"
            class="replay-button replay-reset-button"
            color="neutral"
            variant="outline"
            size="sm"
            icon="i-lucide-rotate-ccw"
            title="Reiniciar el backtest desde la primera vela"
            :disabled="
              isResetting ||
              indicatorApplyBusyTimeframe !== null ||
              isFinishing ||
              playbackRequestPending ||
              store.loading ||
              !store.view?.backtest_id
            "
            :loading="isResetting"
            @click="resetBacktest"
          >
            {{ isResetting ? "Resetting…" : "Reset" }}
          </UButton>
          <UButton
            type="button"
            class="replay-button replay-finish-button"
            color="neutral"
            variant="outline"
            size="sm"
            icon="i-lucide-zap"
            :disabled="
              isResetting ||
              indicatorApplyBusyTimeframe !== null ||
              isFinishing ||
              store.finishCompleted ||
              !store.canGoNext
            "
            :loading="isFinishing"
            @click="finishBacktest"
          >
            {{ isFinishing ? "Finishing…" : "Finish" }}
          </UButton>
        </div>
        </section>

        <UModal
          v-model:open="tradesOpen"
          title="Reporte del backtest"
          description="Resumen de rendimiento y operaciones del último estado confirmado."
          scrollable
          :ui="{
            content: 'border border-border bg-background max-w-6xl',
            header: 'border-b border-border',
            body: 'space-y-4',
          }"
        >
          <template #body>
            <div v-if="reportLoading" class="report-loading" role="status">
              <UIcon
                name="i-lucide-loader-circle"
                class="report-loading-icon"
                aria-hidden="true"
              />
              Cargando ejecuciones confirmadas…
            </div>
            <p v-else-if="reportError" class="report-error" role="alert">
              {{ reportError }}
            </p>
            <BacktestReport
              v-else-if="confirmedReport"
              :report="confirmedReport"
            />
            <p v-else class="report-loading">
              Todavía no hay un estado confirmado para mostrar.
            </p>
          </template>
        </UModal>
        <UModal
          v-model:open="timeframeRemovalOpen"
          title="Eliminar timeframe"
          :description="
            timeframeToRemove
              ? `¿Deseas eliminar ${timeframeToRemove} de la configuración del backtest? Se aplicarán los cambios automáticamente.`
              : 'Confirma la eliminación del timeframe.'
          "
          :dismissible="!timeframeRemovalBusy"
          :ui="{
            content: 'border border-border bg-background',
            header: 'border-b border-border',
            body: 'space-y-4',
          }"
        >
          <template #body>
            <p
              v-if="wouldRemoveLastTimeframe"
              class="timeframe-removal-warning"
              role="status"
            >
              El backtest necesita al menos un timeframe. Añade otro antes de
              eliminar este.
            </p>
            <UAlert
              v-if="timeframeRemovalError"
              color="error"
              variant="subtle"
              title="No se pudo aplicar el cambio"
              :description="timeframeRemovalError"
            />
            <div class="timeframe-removal-actions">
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                :disabled="timeframeRemovalBusy"
                @click="cancelTimeframeRemoval"
              >
                Cancelar
              </UButton>
              <UButton
                type="button"
                color="error"
                :loading="timeframeRemovalBusy"
                :disabled="
                  timeframeRemovalBusy ||
                  aggregatorApplyBusy ||
                  wouldRemoveLastTimeframe ||
                  aggregatorSettingsLoading ||
                  store.loading ||
                  isResetting ||
                  isFinishing ||
                  playbackRequestPending
                "
                @click="confirmTimeframeRemoval"
              >
                Eliminar
              </UButton>
            </div>
          </template>
        </UModal>
        <UModal
        v-model:open="settingsOpen"
        title="Configuración"
        description="Opciones de reproducción del backtest."
        :ui="{
          content: 'border border-border bg-background',
          header: 'border-b border-border',
          body: 'space-y-4',
        }"
      >
        <template #body>
          <USwitch
            v-model="limitViewUpdates"
            color="primary"
            label="Limitar frecuencia de actualización de la vista"
            description="Durante la reproducción, limita las actualizaciones a 10 por segundo cuando los batches llegan más rápido. Desactívalo para depurar cada avance."
            @update:model-value="updateViewUpdateLimit"
          />
        </template>
        </UModal>
        <UModal
        :open="isFinishing"
        :dismissible="false"
        :close="false"
        fullscreen
        :ui="{
          content: 'border-0 bg-background',
          overlay: 'bg-background',
        }"
      >
        <template #content>
          <section class="finish-screen" aria-labelledby="finish-screen-title">
            <div class="finish-progress-card">
              <span class="finish-progress-eyebrow">Backtest</span>
              <h2 id="finish-screen-title">Terminando backtest</h2>
              <p>
                Procesando el dataset a máxima velocidad. Puedes cancelar y
                continuar desde el cursor actual.
              </p>
              <UProgress
                :model-value="finishProgressValue"
                :max="Math.max(store.barCount, 1)"
                color="primary"
                aria-label="Progreso del backtest"
              />
              <output class="finish-progress-value" aria-live="polite">
                {{ finishProgressLabel }} velas
              </output>
              <p v-if="finishActionError" class="finish-action-error" role="alert">
                {{ finishActionError }}
              </p>
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                :loading="isCancellingFinish"
                :disabled="isCancellingFinish"
                @click="cancelFinish"
              >
                {{ isCancellingFinish ? "Deteniendo…" : "Cancelar Finish" }}
              </UButton>
            </div>
          </section>
        </template>
        </UModal>
      </template>
      <Editor
        v-if="editorMounted"
        v-model:open="editorOpen"
        v-model:aggregator-timeframes="aggregatorTimeframes"
        :backtest-busy="store.loading"
        :indicator-source-update="indicatorSourceUpdate"
        @dirty-change="editorDirty = $event"
        @saved="handleEditorSaved"
        @applied="handleEditorApplied"
      />
    </main>
  </UApp>
</template>

<style scoped>
:global(html),
:global(body),
:global(#app) {
  height: 100%;
  width: 100%;
  overflow: hidden;
}

:global(body) {
  margin: 0;
  background: var(--color-background);
  color: var(--color-text);
  font-family:
    Inter,
    system-ui,
    -apple-system,
    BlinkMacSystemFont,
    sans-serif;
}

.report-loading {
  display: flex;
  min-height: 180px;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  color: var(--color-muted);
}

.report-loading-icon {
  animation: report-spin 1s linear infinite;
}

.report-error {
  margin: 0;
  padding: 1rem;
  border: 1px solid color-mix(in srgb, var(--color-down) 35%, transparent);
  border-radius: 0.5rem;
  color: var(--color-down);
}

@keyframes report-spin {
  to {
    transform: rotate(360deg);
  }
}

.app {
  --app-header-height: 44px;

  box-sizing: border-box;
  display: grid;
  grid-template-rows:
    2px
    var(--app-header-height)
    minmax(0, 1fr)
    42px;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  overflow: hidden;
  background: var(--color-background);
}

.app--welcome {
  display: block;
  overflow: auto;
}

.welcome-screen {
  box-sizing: border-box;
  display: grid;
  min-height: 100dvh;
  place-items: center;
  padding: clamp(24px, 6vw, 72px);
  background:
    radial-gradient(ellipse at 50% 0%, var(--color-background-glow), transparent 55%),
    var(--color-background);
}

.welcome-content {
  display: grid;
  width: min(100%, 1000px);
  gap: 18px;
}

.welcome-eyebrow {
  color: var(--color-muted);
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.14em;
}

.welcome-content > h1 {
  margin: 0;
  color: var(--color-text);
  font-size: clamp(1.8rem, 5vw, 2.8rem);
  font-weight: 650;
  letter-spacing: -0.045em;
  line-height: 1.1;
}

.welcome-intro {
  max-width: 620px;
  margin: 0;
  color: var(--color-muted);
  font-size: 1rem;
  line-height: 1.6;
}

.welcome-error {
  margin-top: 2px;
}

.setup-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 10px;
}

.setup-card {
  border-color: var(--color-border);
  background: var(--color-surface);
  color: var(--color-text);
}

.setup-card-content {
  display: grid;
  height: 100%;
  align-content: start;
  gap: 18px;
}

.setup-card--aggregator {
  grid-column: 1 / -1;
}

.setup-card-heading {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.setup-card-heading > div {
  display: grid;
  gap: 5px;
}

.setup-symbol-input {
  width: min(100%, 320px);
  text-transform: uppercase;
}

.setup-aggregator-settings {
  display: grid;
  width: min(100%, 560px);
  gap: 9px;
}

.setup-aggregator-settings label {
  color: var(--color-muted);
  font-size: 0.78rem;
  font-weight: 600;
}

.setup-aggregator-settings .custom-timeframe {
  width: min(100%, 360px);
}

.setup-timeframe-error {
  margin: 0;
  color: var(--color-down);
  font-size: 0.77rem;
}

.setup-fixed-setting {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--color-text);
  font-size: 0.8rem;
}

.setup-fixed-note {
  color: var(--color-muted);
  font-size: 0.75rem;
}

.setup-hint {
  margin: 0 !important;
  color: var(--color-muted) !important;
  font-size: 0.77rem !important;
}

.setup-slider {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
}

.setup-slider label {
  grid-column: 1 / -1;
  color: var(--color-muted);
  font-size: 0.78rem;
}

.setup-slider output {
  min-width: 42px;
  color: var(--color-text);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.setup-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.welcome-card-icon {
  width: 24px;
  height: 24px;
  color: var(--color-fast);
}

.setup-card h2 {
  margin: 0;
  color: var(--color-text);
  font-size: 1.05rem;
  font-weight: 600;
}

.setup-card p {
  margin: 6px 0 0;
  color: var(--color-muted);
  font-size: 0.84rem;
  line-height: 1.55;
}

.welcome-cursor-note {
  margin: 0;
  color: var(--color-muted);
  font-size: 0.78rem;
  line-height: 1.5;
}

.welcome-cursor-note strong {
  color: var(--color-text);
}

.app-header {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  padding: 0 16px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-background);
}

.app-heading {
  min-width: 0;
}

.market-summary {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: clamp(10px, 2vw, 24px);
}

.header-stat {
  display: flex;
  min-width: 0;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
}

.header-stat span {
  overflow: hidden;
  color: var(--color-muted);
  font-size: 0.58rem;
  letter-spacing: 0.04em;
  line-height: 1;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.header-stat strong {
  overflow: hidden;
  color: var(--color-text);
  font-size: 0.76rem;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-header h1 {
  overflow: hidden;
  margin: 0;
  font-size: 0.76rem;
  font-weight: 600;
  letter-spacing: -0.02em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.last-price {
  flex: 0 0 104px;
  white-space: nowrap;
}

.header-stat-bars {
  flex: 0 0 116px;
}

.last-price strong {
  color: var(--color-up);
  font-variant-numeric: tabular-nums;
}

.app-toolbar {
  display: flex;
  align-items: center;
  gap: 16px;
}

.header-status-slot {
  display: flex;
  flex: 0 0 76px;
  justify-content: center;
}

.header-status-badge {
  width: 76px;
  justify-content: center;
}

.aggregator-settings {
  display: grid;
  width: min(320px, calc(100vw - 24px));
  gap: 10px;
  padding: 14px;
}

.timeframe-removal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.timeframe-removal-warning {
  margin: 0;
  color: var(--color-slow);
  font-size: 0.8rem;
  line-height: 1.45;
}

.aggregator-settings h2 {
  margin: 0;
  color: var(--color-text);
  font-size: 0.78rem;
  font-weight: 600;
}

.aggregator-settings label {
  margin-bottom: -6px;
  color: var(--color-muted);
  font-size: 0.72rem;
}

.aggregator-settings p {
  margin: 0;
  color: var(--color-muted);
  font-size: 0.7rem;
  line-height: 1.45;
}

.custom-timeframe {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
}

.header-action-icon {
  width: 14px;
  height: 14px;
}

.aggregator-trigger-label {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.replay-controls {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  width: 100%;
  padding: 0 12px;
  gap: 8px;
}

.replay-main-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-inline: auto;
}

.replay-finish-button {
  flex: 0 0 auto;
}

.replay-reset-button {
  flex: 0 0 auto;
}

.finish-screen {
  box-sizing: border-box;
  display: grid;
  width: 100%;
  min-height: 100dvh;
  place-items: center;
  padding: 24px;
  background: var(--color-background);
}

.finish-progress-card {
  box-sizing: border-box;
  display: grid;
  width: min(100%, 440px);
  gap: 16px;
  padding: 28px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-featured-surface);
  box-shadow: 0 20px 70px rgb(0 0 0 / 0.4);
}

.finish-progress-eyebrow {
  color: var(--color-muted);
  font-size: 0.68rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.finish-progress-card h2 {
  margin: 0;
  color: var(--color-text);
  font-size: 1.15rem;
  font-weight: 600;
}

.finish-progress-card p {
  margin: 0;
  color: var(--color-muted);
  font-size: 0.85rem;
  line-height: 1.5;
}

.finish-progress-value {
  color: var(--color-text);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.finish-action-error {
  color: var(--color-down) !important;
}

.replay-navigation {
  display: flex;
  align-items: center;
  gap: 8px;
}

.replay-date-control {
  display: flex;
  align-items: center;
  gap: 6px;
}

.replay-speed {
  display: grid;
  grid-template-columns: auto minmax(48px, 1fr) auto;
  align-items: center;
  width: 200px;
  gap: 6px;
  margin-left: 8px;
}

.replay-batch-size {
  display: grid;
  grid-template-columns: auto minmax(48px, 1fr) auto;
  align-items: center;
  width: 190px;
  gap: 6px;
}

.replay-speed-label {
  color: var(--color-muted);
  font-size: 0.65rem;
  line-height: 1;
  white-space: nowrap;
}

.replay-speed-value {
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
  font-size: 0.65rem;
  text-align: right;
  white-space: nowrap;
}

.replay-bar {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  border-top: 1px solid var(--color-border);
  border-bottom: 1px solid var(--color-border);
  background: var(--color-background);
}

.replay-button {
  min-width: 48px;
  min-height: 28px;
  padding: 3px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 120ms ease,
    border-color 120ms ease,
    color 120ms ease;
}

.replay-button-icon {
  box-sizing: border-box;
  width: 28px;
  min-width: 28px;
  height: 28px;
  min-height: 28px;
  justify-content: center;
  padding: 0;
}

.replay-button:hover:not(:disabled) {
  border-color: var(--color-fast);
  background: var(--color-featured-surface);
  color: var(--color-text);
}

.replay-button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.replay-icon {
  width: 14px;
  height: 14px;
}

.chart-card {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--color-background);
}

.chart-grid {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-auto-rows: minmax(400px, 1fr);
  gap: 8px;
  width: 100%;
  height: 100%;
  overflow: auto;
  padding: 8px;
}

@media (max-height: 560px) {
  .app {
    --app-header-height: 40px;

    grid-template-rows:
      2px
      var(--app-header-height)
      minmax(0, 1fr)
      40px;
  }
}

@media (max-width: 900px) {
  .header-stat-dataset {
    display: none;
  }
}

@media (max-width: 720px) {
  .header-stat-bars,
  .header-stat-backtest {
    display: none;
  }

  .header-action-label {
    display: none;
  }

  .aggregator-trigger-label {
    max-width: 90px;
  }
}

@media (max-width: 560px) {
  .welcome-screen {
    padding: 28px 18px;
  }

  .setup-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .setup-card--aggregator {
    grid-column: auto;
  }

  .setup-footer {
    align-items: stretch;
    flex-direction: column;
  }

  .app {
    --app-header-height: 44px;

    grid-template-rows:
      2px
      var(--app-header-height)
      minmax(0, 1fr)
      64px;
  }

  .app-header {
    padding: 0 9px;
  }

  .app-toolbar {
    flex: 0 0 auto;
    gap: 6px;
  }

  .header-action-label {
    display: none;
  }

  .header-status-slot {
    flex-basis: auto;
  }

  .header-status-badge {
    width: auto;
  }

  .aggregator-trigger-label {
    display: none;
  }

  .market-summary {
    flex: 1 1 auto;
    gap: 8px;
  }

  .market-summary > .app-heading {
    flex: 1 1 0;
  }

  .last-price {
    flex: 0 1 82px;
  }

  .replay-button {
    min-width: 40px;
    min-height: 26px;
    padding: 2px 6px;
  }

  .replay-controls {
    flex-wrap: wrap;
    row-gap: 4px;
  }

  .replay-main-controls {
    flex-wrap: wrap;
    justify-content: center;
  }

  .replay-reset-button {
    margin-left: auto;
  }

  .replay-finish-button {
    margin-left: 0;
  }

  .replay-navigation {
    gap: 4px;
  }

  .replay-speed,
  .replay-batch-size {
    grid-template-columns: minmax(45px, 1fr) auto;
    width: 130px;
    gap: 4px;
    margin-left: 0;
  }

  .replay-batch-size {
    width: 105px;
  }

  .replay-speed-label {
    display: none;
  }

}

@media (max-width: 380px) {
  .last-price {
    display: none;
  }
}
</style>
