<script setup lang="ts">
import { computed, ref } from 'vue'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/vue'
import type { ContextMenuItem, DropdownMenuItem } from '@nuxt/ui'
import {
  blockLibrary,
  timeframeOptions,
  type StrategyData,
} from '../blocks'
import { useDatasetsStore } from '../stores/datasets'
import { useStrategyStore } from '../stores/strategy'

type StrategyNode = Node<StrategyData, 'strategy'>

const props = defineProps<NodeProps<StrategyNode>>()
const strategyStore = useStrategyStore()
const datasetsStore = useDatasetsStore()
const indicatorChoices = blockLibrary.filter((block) => block.category === 'INDICATORS')
const selectedIndicatorIds = ref<Record<string, string>>({})
const selectedTimeframe = ref('')
const indicators = computed(() => props.data.indicators ?? [])
const timeframes = computed(() => props.data.timeframes ?? [])
const selectedTimeframes = computed(() => {
  const timeframeNode = strategyStore.nodes.find((node) => node.data.blockId === 'timeframe')
  return timeframeNode?.data.timeframes ?? []
})
const indicatorGroups = computed(() =>
  selectedTimeframes.value.map((timeframe) => ({
    timeframe,
    indicators: indicators.value.filter((indicator) => indicator.timeframe === timeframe),
  })),
)
const activeIndicatorCount = computed(() =>
  indicatorGroups.value.reduce((count, group) => count + group.indicators.length, 0),
)
const availableTimeframes = computed(() =>
  timeframeOptions.filter((timeframe) => !timeframes.value.includes(timeframe)),
)
const datasetMetadata = computed(() => {
  const datasetId = props.data.datasetId
  return datasetId ? datasetsStore.datasetMetadata[datasetId] : undefined
})
const nodeTitle = computed(() =>
  props.data.blockId === 'dataset'
    ? (datasetMetadata.value?.symbol ?? props.data.datasetId ?? props.data.title)
    : props.data.title,
)
const nodeSubtitle = computed(() =>
  datasetMetadata.value
    ? `${datasetMetadata.value.granularity} · ${datasetMetadata.value.source}`
    : props.data.subtitle,
)

function deleteBlock() {
  strategyStore.removeBlock(props.id)
}

function addIndicator(timeframe: string) {
  const indicatorId = selectedIndicatorIds.value[timeframe]
  if (!indicatorId) return

  if (strategyStore.addIndicator(props.id, indicatorId, timeframe)) {
    selectedIndicatorIds.value[timeframe] = ''
  }
}

function removeIndicator(indicatorId: string) {
  strategyStore.removeIndicator(props.id, indicatorId)
}

function addTimeframe() {
  if (strategyStore.addTimeframe(props.id, selectedTimeframe.value)) {
    selectedTimeframe.value = ''
  }
}

function removeTimeframe(timeframe: string) {
  strategyStore.removeTimeframe(props.id, timeframe)
}

const contextMenuItems: ContextMenuItem[][] = [
  [
    {
      label: 'Eliminar bloque',
      icon: 'i-lucide-x',
      color: 'error',
      onSelect: deleteBlock,
    },
  ],
]

const dropdownMenuItems: DropdownMenuItem[][] = [
  [
    {
      label: 'Eliminar bloque',
      icon: 'i-lucide-x',
      color: 'error',
      onSelect: deleteBlock,
    },
  ],
]
</script>

<template>
  <UContextMenu :items="contextMenuItems" :ui="{ content: 'strategy-context-menu' }">
    <div
      class="strategy-node"
      :class="{
        'is-selected': selected,
        'strategy-node--indicators': data.blockId === 'indicators',
      }"
    >
      <Handle v-if="data.acceptsInput" type="target" :position="Position.Left" />
      <div class="node-topline">
        <span class="node-type">{{ data.eyebrow }}</span>
        <span class="node-number">{{ data.value }}</span>
      </div>
      <div class="node-main">
        <span class="node-icon">
          <svg v-if="data.icon === 'database'" viewBox="0 0 24 24" aria-hidden="true">
            <ellipse cx="12" cy="5" rx="9" ry="3" />
            <path d="M3 5v14a9 3 0 0 0 18 0V5" />
            <path d="M3 12a9 3 0 0 0 18 0" />
          </svg>
          <svg v-else-if="data.icon === '◷'" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          <template v-else>{{ data.icon }}</template>
        </span>
        <div class="node-copy">
          <strong>{{ nodeTitle }}</strong>
          <small>{{ nodeSubtitle }}</small>
        </div>
      </div>
      <div
        v-if="data.blockId === 'indicators'"
        class="indicator-container nodrag nopan"
        @wheel.stop
      >
        <div class="indicator-container-heading">
          <span>ACTIVE INDICATORS</span>
          <span>{{ activeIndicatorCount }}</span>
        </div>
        <div v-if="indicatorGroups.length" class="indicator-timeframe-list">
          <section
            v-for="group in indicatorGroups"
            :key="group.timeframe"
            class="indicator-timeframe-group"
          >
            <div class="indicator-timeframe-heading">
              <span class="indicator-timeframe-label">{{ group.timeframe }}</span>
              <span class="indicator-timeframe-count">
                {{ group.indicators.length }} {{ group.indicators.length === 1 ? 'indicator' : 'indicators' }}
              </span>
            </div>
            <div v-if="group.indicators.length" class="indicator-list">
              <div v-for="indicator in group.indicators" :key="indicator.id" class="indicator-row">
                <span class="indicator-row-icon">∿</span>
                <span class="indicator-row-copy">
                  <strong>{{ indicator.title }}</strong>
                  <small>{{ indicator.tag }}</small>
                </span>
                <button
                  class="indicator-remove nodrag nopan"
                  type="button"
                  :aria-label="`Remove ${indicator.title} from ${group.timeframe}`"
                  @pointerdown.stop
                  @click.stop="removeIndicator(indicator.id)"
                >×</button>
              </div>
            </div>
            <p v-else class="indicator-empty">No indicators assigned yet.</p>
            <div class="indicator-add">
              <select
                v-model="selectedIndicatorIds[group.timeframe]"
                class="indicator-select nodrag nopan"
                :aria-label="`Select an indicator for ${group.timeframe}`"
                @pointerdown.stop
                @click.stop
              >
                <option value="">Add an indicator…</option>
                <option v-for="choice in indicatorChoices" :key="choice.blockId" :value="choice.blockId">
                  {{ choice.title }}
                </option>
              </select>
              <button
                class="indicator-add-button nodrag nopan"
                type="button"
                :disabled="!selectedIndicatorIds[group.timeframe]"
                :aria-label="`Add indicator to ${group.timeframe}`"
                @pointerdown.stop
                @click.stop="addIndicator(group.timeframe)"
              >+</button>
            </div>
          </section>
        </div>
        <p v-else class="indicator-empty">
          Select timeframes in the Timeframes block to add indicators.
        </p>
      </div>
      <div v-if="data.blockId === 'timeframe'" class="timeframe-container nodrag nopan">
        <div class="indicator-add">
          <select
            v-model="selectedTimeframe"
            class="indicator-select nodrag nopan"
            aria-label="Select a timeframe to add"
            @pointerdown.stop
            @click.stop
          >
            <option value="">Choose a timeframe</option>
            <option v-for="timeframe in availableTimeframes" :key="timeframe" :value="timeframe">
              {{ timeframe }}
            </option>
          </select>
          <button
            class="indicator-add-button nodrag nopan"
            type="button"
            :disabled="!selectedTimeframe"
            aria-label="Add timeframe"
            @pointerdown.stop
            @click.stop="addTimeframe"
          >+</button>
        </div>
        <div class="timeframe-heading">
          <span>Active timeframes</span>
          <span class="timeframe-count">{{ timeframes.length }}</span>
        </div>
        <div v-if="timeframes.length" class="timeframe-list">
          <div v-for="timeframe in timeframes" :key="timeframe" class="timeframe-row">
            <span class="timeframe-row-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
            </span>
            <strong>{{ timeframe }}</strong>
            <button
              class="indicator-remove nodrag nopan"
              type="button"
              :aria-label="`Remove ${timeframe} timeframe`"
              @pointerdown.stop
              @click.stop="removeTimeframe(timeframe)"
            >×</button>
          </div>
        </div>
        <p v-else class="indicator-empty">No timeframes added yet.</p>
      </div>
      <div class="node-bottom">
        <span class="node-status"></span>
        <span>{{ data.tag }}</span>
        <UDropdownMenu
          :items="dropdownMenuItems"
          :content="{ align: 'end', side: 'bottom', sideOffset: 4 }"
          :ui="{ content: 'strategy-context-menu' }"
        >
          <UButton
            class="node-more nodrag nopan"
            type="button"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Opciones del bloque"
            @pointerdown.stop
            @click.stop
          >
            •••
          </UButton>
        </UDropdownMenu>
      </div>
      <Handle type="source" :position="Position.Right" />
    </div>
  </UContextMenu>
</template>

<style scoped>
.strategy-node {
  width: 224px;
  padding: 12px 12px 9px;
  border: 1px solid #393d43;
  border-radius: 8px;
  background: #191b1e;
  color: #d7d9dc;
  box-shadow: 0 8px 24px #0005;
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif;
  font-optical-sizing: auto;
  transition: border-color .15s ease, box-shadow .15s ease;
}

.strategy-node--indicators { width: 300px; }

.strategy-node:hover {
  border-color: #555a62;
  box-shadow: 0 10px 28px #0007;
}

.strategy-node.is-selected {
  border-color: #a0a4aa;
  box-shadow: 0 0 0 2px #c6c9ce1a, 0 9px 28px #0007;
}

.node-topline, .node-bottom { display: flex; align-items: center; }
.node-topline { justify-content: space-between; margin-bottom: 11px; }
.node-type { color: #858a91; font-size: 8px; font-weight: 700; letter-spacing: .9px; }
.node-number { color: #62676e; font-size: 8px; font-variant-numeric: tabular-nums; }
.node-main { display: flex; align-items: center; gap: 10px; padding-bottom: 11px; }
.node-icon { display: flex; width: 34px; height: 34px; flex: 0 0 auto; align-items: center; justify-content: center; box-sizing: border-box; border: 1px solid #41454b; border-radius: 6px; background: #25282c; color: #d2d5d9; font-size: 18px; line-height: 1; text-align: center; }
.node-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.node-copy { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.node-copy strong { overflow: hidden; color: #e0e2e5; font-size: 11px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.node-copy small { overflow: hidden; color: #90949a; font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.node-bottom { gap: 6px; padding-top: 8px; border-top: 1px solid #2e3136; color: #95999f; font-size: 8px; letter-spacing: .55px; }
.node-status { width: 5px; height: 5px; border-radius: 50%; background: #b3b7bd; }
.node-more { width: 22px; min-height: 20px; margin-left: auto; justify-content: center; padding: 0; color: #73777e; letter-spacing: 1px; }
.node-more:hover { color: #d7d9dc; }
.indicator-container { max-height: 480px; padding: 9px 0 8px; overflow-y: auto; border-top: 1px solid #2e3136; scrollbar-color: #3c4046 #191b1e; scrollbar-width: thin; }
.timeframe-container { padding: 9px 0 8px; border-top: 1px solid #2e3136; }
.indicator-container-heading { display: flex; justify-content: space-between; margin-bottom: 7px; color: #858a91; font-size: 7px; font-weight: 700; letter-spacing: .75px; }
.indicator-container-heading span:last-child { color: #b9bdc2; font-variant-numeric: tabular-nums; }
.indicator-timeframe-list { display: flex; flex-direction: column; gap: 8px; }
.indicator-timeframe-group { padding: 7px; border: 1px solid #30343a; border-radius: 6px; background: #1d1f22; }
.indicator-timeframe-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.indicator-timeframe-label { padding: 3px 6px; border: 1px solid #41454b; border-radius: 4px; background: #292c30; color: #e0e2e5; font-size: 9px; font-weight: 650; font-variant-numeric: tabular-nums; }
.indicator-timeframe-count { color: #858a91; font-size: 8px; }
.timeframe-heading { display: flex; align-items: center; justify-content: space-between; margin: 10px 0 7px; color: #b9bdc2; font-size: 9px; font-weight: 600; }
.timeframe-count { min-width: 18px; padding: 2px 5px; border: 1px solid #34383e; border-radius: 999px; background: #202226; color: #d7d9dc; font-size: 8px; line-height: 1; text-align: center; font-variant-numeric: tabular-nums; }
.indicator-list { display: flex; flex-direction: column; gap: 5px; }
.indicator-row { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 6px; border: 1px solid #30343a; border-radius: 5px; background: #202226; }
.indicator-row-icon { display: grid; width: 20px; height: 20px; flex: 0 0 auto; place-items: center; border: 1px solid #41454b; border-radius: 4px; color: #c4c7cb; font-size: 12px; }
.indicator-row-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.indicator-row-copy strong { overflow: hidden; color: #d7d9dc; font-size: 9px; font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.indicator-row-copy small { color: #858a91; font-size: 7px; letter-spacing: .4px; }
.indicator-remove { display: grid; width: 19px; height: 19px; flex: 0 0 auto; place-items: center; border: 0; border-radius: 4px; background: transparent; color: #858a91; font-size: 15px; cursor: pointer; }
.indicator-remove:hover { background: #34373c; color: #e0e2e5; }
.timeframe-list { display: flex; flex-direction: column; gap: 5px; }
.timeframe-row { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 6px; border: 1px solid #30343a; border-radius: 5px; background: #202226; }
.timeframe-row-icon { display: flex; width: 20px; height: 20px; flex: 0 0 auto; align-self: center; align-items: center; justify-content: center; box-sizing: border-box; border: 1px solid #41454b; border-radius: 4px; color: #c4c7cb; font-size: 12px; line-height: 1; text-align: center; }
.timeframe-row-icon svg { display: block; width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.timeframe-row strong { flex: 1; color: #d7d9dc; font-size: 9px; font-weight: 560; }
.indicator-empty { margin: 0 0 8px; color: #777b82; font-size: 8px; line-height: 1.45; }
.indicator-add { display: flex; gap: 5px; margin-top: 8px; }
.indicator-select { min-width: 0; height: 25px; flex: 1; padding: 0 5px; border: 1px solid #34383e; border-radius: 4px; background: #17191c; color: #bfc2c7; font: inherit; font-size: 8px; }
.indicator-select option { background: #17191c; color: #d7d9dc; }
.indicator-add-button { display: grid; width: 25px; height: 25px; flex: 0 0 auto; place-items: center; border: 1px solid #42464d; border-radius: 4px; background: #292c30; color: #d7d9dc; font-size: 15px; cursor: pointer; }
.indicator-add-button:hover:not(:disabled) { background: #383c42; }
.indicator-add-button:disabled { opacity: .45; cursor: not-allowed; }

:deep(.vue-flow__handle) {
  width: 8px;
  height: 8px;
  border: 2px solid #aeb2b8;
  background: #191b1e;
}

:deep(.vue-flow__handle:hover) { background: #d7d9dc; }
</style>
