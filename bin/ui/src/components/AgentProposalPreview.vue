<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import BacktestChart from "@/components/BacktestChart.vue";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";
import {
  previewWorkspaceIndicators,
  WorkspaceError,
} from "@/services/workspace";
import { useBacktestStore } from "@/stores/backtest";

const props = defineProps<{
  source: string;
  expectedRevision: string;
}>();

const emit = defineEmits<{
  "availability-change": [available: boolean];
}>();

const store = useBacktestStore();
const preview = ref<Awaited<
  ReturnType<typeof previewWorkspaceIndicators>
> | null>(null);
const loading = ref(false);
const error = ref("");
const previewCursor = ref<number | null>(null);
const previewChartBars = shallowRef<Record<string, AggregatedOhlcvBar[]>>({});
let requestVersion = 0;

const timeframes = computed(() => {
  const result = preview.value;
  if (!result) return [];
  void store.indicatorPointsVersion;

  const candidateKeys = new Set(
    result.indicators.map(({ name, timeframe }) => `${name}\0${timeframe}`),
  );
  const candidateVisuals = new Map(
    result.indicators.map((entry) => [
      `${entry.name}\0${entry.timeframe}`,
      entry.visual,
    ]),
  );
  const previousVisuals = new Map(
    store.indicatorVisuals.map((entry) => [
      `${entry.name}\0${entry.timeframe}`,
      entry.visual,
    ]),
  );
  const previousValues = new Map(
    store.indicatorPoints.map((point) => [
      `${point.name}\0${point.timeframe}\0${point.completedAtIndex}`,
      point.value,
    ]),
  );
  const previousKeys = new Set([
    ...store.indicatorPointKeys,
    ...previousVisuals.keys(),
  ]);
  const changed = new Set<string>();

  for (const point of result.points) {
    const key = `${point.name}\0${point.timeframe}`;
    const valueKey = `${key}\0${point.completedAtIndex}`;
    if (
      !previousValues.has(valueKey) ||
      !Object.is(previousValues.get(valueKey), point.value)
    ) {
      changed.add(point.timeframe);
    }
  }
  for (const key of store.indicatorPointKeys) {
    if (candidateKeys.has(key)) continue;
    const separator = key.indexOf("\0");
    if (separator >= 0) changed.add(key.slice(separator + 1));
  }
  for (const key of candidateKeys) {
    if (previousKeys.has(key)) continue;
    const separator = key.indexOf("\0");
    if (separator >= 0) changed.add(key.slice(separator + 1));
  }
  for (const [key, visual] of candidateVisuals) {
    if (JSON.stringify(previousVisuals.get(key)) !== JSON.stringify(visual)) {
      const separator = key.indexOf("\0");
      changed.add(key.slice(separator + 1));
    }
  }
  for (const key of previousVisuals.keys()) {
    if (candidateKeys.has(key)) continue;
    const separator = key.indexOf("\0");
    if (separator >= 0) changed.add(key.slice(separator + 1));
  }

  const candidateTimeframes = [
    ...new Set(result.indicators.map(({ timeframe }) => timeframe)),
  ];
  return changed.size > 0
    ? candidateTimeframes.filter((timeframe) => changed.has(timeframe))
        .concat(
          [...changed].filter(
            (timeframe) => !candidateTimeframes.includes(timeframe),
          ),
        )
    : candidateTimeframes;
});

watch(
  [() => props.source, () => props.expectedRevision],
  () => void createPreview(),
  { immediate: true },
);

onBeforeUnmount(() => {
  requestVersion += 1;
});

async function createPreview(): Promise<void> {
  const version = ++requestVersion;
  emit("availability-change", false);
  const cursor = store.cursor;
  if (cursor < 0) {
    preview.value = null;
    previewCursor.value = null;
    error.value = "Todavía no hay velas cargadas para previsualizar.";
    return;
  }

  loading.value = true;
  preview.value = null;
  previewCursor.value = cursor;
  error.value = "";

  const chartBars = Object.fromEntries(
    Object.entries(store.chartBars).map(([timeframe, bars]) => [
      timeframe,
      bars
        .filter(({ completedAtIndex }) => completedAtIndex <= cursor)
        .map(({ completedAtIndex, bar }) => ({
          completedAtIndex,
          bar: { ...bar },
        })),
    ]),
  );
  previewChartBars.value = chartBars;

  try {
    const result = await previewWorkspaceIndicators(
      props.expectedRevision,
      props.source,
      cursor,
      chartBars,
    );
    if (version !== requestVersion) return;
    preview.value = result;
    emit("availability-change", true);
  } catch (previewError) {
    if (version !== requestVersion) return;
    error.value = previewError instanceof WorkspaceError &&
      previewError.diagnostics.length > 0
      ? previewError.diagnostics.join("\n")
      : previewError instanceof Error
        ? previewError.message
        : "No se pudo calcular la vista previa.";
  } finally {
    if (version === requestVersion) loading.value = false;
  }
}
</script>

<template>
  <UCard
    class="agent-proposal-preview"
    variant="subtle"
    :ui="{
      root: 'min-w-0 overflow-hidden',
      header: 'py-2.5',
      body: 'min-w-0 p-2.5',
    }"
  >
    <template #header>
      <div class="preview-heading">
        <div>
          <div class="preview-title">Vista previa de indicadores</div>
          <p class="preview-description">
            Datos del chart hasta la vela {{ (previewCursor ?? -1) + 1 }} ·
            últimas 1.000 velas por timeframe
          </p>
        </div>
        <UBadge color="info" variant="subtle" size="xs">
          Preview
        </UBadge>
      </div>
    </template>

    <UAlert
      v-if="loading"
      color="info"
      variant="subtle"
      title="Calculando la vista previa…"
      :description="
        previewCursor === null
          ? ''
          : `Reproduciendo ${previewCursor + 1} velas del chart hasta el cursor actual.`
      "
    />
    <UAlert
      v-else-if="error"
      color="neutral"
      variant="subtle"
      title="Vista previa no disponible"
      :description="error"
    >
      <template #actions>
        <UButton
          type="button"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-rotate-cw"
          :disabled="store.cursor < 0"
          @click="createPreview"
        >
          Reintentar
        </UButton>
      </template>
    </UAlert>
    <div v-else-if="preview" class="preview-charts">
      <BacktestChart
        v-for="timeframe in timeframes"
        :key="timeframe"
        :timeframe="timeframe"
        :preview-cursor="previewCursor ?? undefined"
        :preview-chart-bars="previewChartBars"
        preview-mode
        :indicator-preview="preview"
        class="preview-chart"
      />
      <p v-if="timeframes.length === 0" class="preview-empty">
        La propuesta no declara indicadores para mostrar.
      </p>
    </div>
  </UCard>
</template>

<style scoped>
.agent-proposal-preview {
  width: min(100%, 760px);
  min-width: 0;
  margin: 0 auto 12px;
}

.preview-heading {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.preview-title {
  color: var(--color-foreground);
  font-size: var(--text-small);
  font-weight: 600;
}

.preview-description,
.preview-empty {
  margin: 2px 0 0;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.preview-charts {
  display: flex;
  max-height: 440px;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
}

.preview-chart {
  flex: 0 0 420px;
  height: 420px;
  min-height: 420px;
}
</style>
