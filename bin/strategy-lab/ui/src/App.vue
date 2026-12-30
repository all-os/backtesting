<script setup lang="ts">
import { computed, markRaw, onMounted, ref, watch } from 'vue'
import {
  Background,
  Controls,
  MiniMap,
  VueFlow,
  type Edge,
  type Node,
  type VueFlowInstance,
} from '@xyflow/vue'
import StrategyNode from './components/StrategyNode.vue'

type StrategyData = {
  eyebrow: string
  title: string
  subtitle: string
  icon: string
  tag: string
  value: string
  acceptsInput: boolean
}

type StrategyFlowNode = Node<StrategyData, 'strategy'>

type BlockDefinition = Omit<StrategyData, 'value'> & {
  description: string
}

const blockLibrary: BlockDefinition[] = [
  {
    eyebrow: 'DATA',
    title: 'Dataset',
    subtitle: 'OHLCV market data',
    icon: 'database',
    tag: 'DATASET',
    acceptsInput: false,
    description: 'Load candle data for a selected market and timeframe.',
  },
  {
    eyebrow: 'INDICATOR',
    title: 'Moving average',
    subtitle: 'Trend calculation',
    icon: '∿',
    tag: 'SMA · 20',
    acceptsInput: true,
    description: 'Calculate a moving average from the incoming price series.',
  },
  {
    eyebrow: 'LOGIC',
    title: 'Price crossover',
    subtitle: 'Compare two series',
    icon: '⇄',
    tag: 'CONDITION',
    acceptsInput: true,
    description: 'Create a signal when the fast and slow series cross.',
  },
  {
    eyebrow: 'EXECUTION',
    title: 'Place order',
    subtitle: 'Manage position',
    icon: '⌁',
    tag: 'ACTION',
    acceptsInput: true,
    description: 'Define how the strategy enters or exits a position.',
  },
]

const nodes = ref<StrategyFlowNode[]>([
  {
    id: 'price',
    type: 'strategy',
    position: { x: 80, y: 145 },
    data: {
      eyebrow: 'DATA',
      title: 'Loading datasets…',
      subtitle: 'Loading available market data',
      icon: 'database',
      tag: 'DATASET',
      value: '01',
      acceptsInput: false,
    },
  },
])

const edges = ref<Edge[]>([])

const nodeTypes = { strategy: markRaw(StrategyNode) }
const selectedNode = computed(() => nodes.value.find((node) => node.selected))
const nodeCount = computed(() => String(nodes.value.length).padStart(2, '0'))
const datasets = ref<string[]>([])
const datasetMetadata = ref<Record<string, DatasetMetadata>>({})
const selectedDataset = ref('')
const datasetsLoading = ref(true)
const datasetError = ref('')
const isStrategySettingsOpen = ref(false)
const strategySettingsDialog = ref<HTMLDialogElement | null>(null)
let nextNodeId = 2

type DatasetMetadata = {
  name: string
  symbol: string
  granularity: string
  source: string
}

type DatasetCatalog = {
  datasets: string[]
  metadata: Record<string, DatasetMetadata>
}

async function loadDatasets() {
  datasetsLoading.value = true
  datasetError.value = ''

  try {
    const response = await fetch('/api/strategy-lab/engine/datasets')
    if (!response.ok) throw new Error(`Dataset API returned ${response.status}`)

    const catalog = (await response.json()) as DatasetCatalog
    if (
      !Array.isArray(catalog.datasets) ||
      !catalog.datasets.every((dataset) => typeof dataset === 'string') ||
      !catalog.metadata ||
      typeof catalog.metadata !== 'object' ||
      Array.isArray(catalog.metadata) ||
      !Object.entries(catalog.metadata).every(
        ([dataset, metadata]) =>
          metadata !== null &&
          typeof metadata === 'object' &&
          metadata.name === dataset &&
          typeof metadata.symbol === 'string' &&
          metadata.symbol.trim().length > 0 &&
          typeof metadata.granularity === 'string' &&
          metadata.granularity.trim().length > 0 &&
          typeof metadata.source === 'string' &&
          metadata.source.trim().length > 0,
      )
    ) {
      throw new Error('Dataset API returned an invalid catalog')
    }

    datasets.value = catalog.datasets
    datasetMetadata.value = catalog.metadata
    selectedDataset.value = catalog.datasets[0] ?? ''
  } catch (error) {
    datasetError.value = error instanceof Error ? error.message : 'Unable to load datasets'
  } finally {
    datasetsLoading.value = false
  }
}

function getDatasetBlockContent() {
  const dataset = selectedDataset.value
  if (dataset) {
    const metadata = datasetMetadata.value[dataset]
    return {
      title: metadata?.name ?? dataset,
      subtitle: metadata
        ? `${metadata.symbol} · ${metadata.granularity} · ${metadata.source}`
        : 'OHLCV market data',
    }
  }

  if (datasetsLoading.value) {
    return { title: 'Loading datasets…', subtitle: 'Loading available market data' }
  }
  if (datasetError.value) {
    return { title: 'Dataset unavailable', subtitle: 'Unable to load the dataset catalog' }
  }
  return { title: 'No datasets available', subtitle: 'No market data to select' }
}

function syncDatasetBlocks() {
  const content = getDatasetBlockContent()
  nodes.value = nodes.value.map((node) =>
    node.data.tag === 'DATASET'
      ? { ...node, data: { ...node.data, ...content } }
      : node,
  )
}

watch(
  [selectedDataset, datasetMetadata, datasetsLoading, datasetError],
  syncDatasetBlocks,
  { immediate: true },
)

onMounted(() => {
  void loadDatasets()
})

watch(isStrategySettingsOpen, (isOpen) => {
  const dialog = strategySettingsDialog.value
  if (!dialog) return

  if (isOpen && !dialog.open) dialog.showModal()
  if (!isOpen && dialog.open) dialog.close()
})

function closeStrategySettings() {
  isStrategySettingsOpen.value = false
}

function fitLoadedLayout(flow: VueFlowInstance<StrategyFlowNode>) {
  void flow.fitView()
}

function addBlock(block: BlockDefinition) {
  if (!canAddBlock(block)) return

  const index = nextNodeId++
  const datasetContent = block.tag === 'DATASET' ? getDatasetBlockContent() : undefined
  nodes.value = [
    ...nodes.value,
    {
      id: `block-${index}`,
      type: 'strategy',
      position: {
        x: 370 + ((index - 2) % 3) * 290,
        y: 145 + Math.floor((index - 2) / 3) * 180,
      },
      data: {
        eyebrow: block.eyebrow,
        title: datasetContent?.title ?? block.title,
        subtitle: datasetContent?.subtitle ?? block.subtitle,
        icon: block.icon,
        tag: block.tag,
        value: String(index).padStart(2, '0'),
        acceptsInput: block.acceptsInput,
      },
    },
  ]
}

function canAddBlock(block: BlockDefinition) {
  return (
    block.tag !== 'DATASET' ||
    !nodes.value.some((node) => node.data.tag === 'DATASET')
  )
}
</script>

<template>
  <div class="strategy-app">
    <header class="topbar">
      <a class="brand" href="#" aria-label="Strategy Lab home">
        <span class="brand-mark">S</span>
        <span class="brand-name">STRATEGY<span>LAB</span></span>
      </a>

      <div class="topbar-divider"></div>
      <div class="breadcrumb">
        <span>Workspace</span>
        <span class="breadcrumb-slash">/</span>
        <strong>Untitled strategy</strong>
        <button
          class="strategy-settings-button"
          type="button"
          aria-label="Open strategy settings"
          aria-haspopup="dialog"
          aria-controls="strategy-settings-dialog"
          :aria-expanded="isStrategySettingsOpen"
          @click="isStrategySettingsOpen = true"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0a2.34 2.34 0 0 0 3.319 1.915a2.34 2.34 0 0 1 2.33 4.033a2.34 2.34 0 0 0 0 3.831a2.34 2.34 0 0 1-2.33 4.033a2.34 2.34 0 0 0-3.319 1.915a2.34 2.34 0 0 1-4.659 0a2.34 2.34 0 0 0-3.32-1.915a2.34 2.34 0 0 1-2.33-4.033a2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
        <span class="draft-pill">DRAFT</span>
      </div>

      <div class="topbar-actions">
        <span class="saved-state"><span class="saved-dot"></span> All changes saved</span>
        <button class="icon-button keyboard-button" type="button" aria-label="Keyboard shortcuts">⌘ K</button>
        <button class="run-button" type="button"><span class="play-icon">▶</span> Run backtest</button>
        <button class="avatar" type="button" aria-label="Account menu">JD</button>
      </div>
    </header>

    <nav class="activity-rail" aria-label="Main navigation">
      <button class="rail-button active" type="button" aria-label="Strategy builder">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/><path d="M14 7h3a3 3 0 0 1 3 3v1M10 17H7a3 3 0 0 1-3-3v-1"/></svg>
      </button>
      <button class="rail-button" type="button" aria-label="Strategies">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14M5 12h14M5 19h8"/><circle cx="3" cy="5" r=".5"/><circle cx="3" cy="12" r=".5"/><circle cx="3" cy="19" r=".5"/></svg>
      </button>
      <button class="rail-button" type="button" aria-label="Backtest history">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 2.64-6.36L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>
      </button>
      <div class="rail-spacer"></div>
      <button class="rail-button" type="button" aria-label="Settings">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.8 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.8-1l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.8-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.8 1l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1 0 2Z"/></svg>
      </button>
      <button class="rail-button help-button" type="button" aria-label="Help">?</button>
    </nav>

    <aside class="block-sidebar">
      <div class="sidebar-heading">
        <div>
          <p class="eyebrow">BUILDER</p>
          <h1>Strategy blocks</h1>
        </div>
        <button class="subtle-icon-button" type="button" aria-label="Collapse sidebar">‹</button>
      </div>

      <label class="search-field">
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg>
        <input type="search" placeholder="Find a block..." />
        <kbd>/</kbd>
      </label>

      <div class="section-label"><span>BLOCK LIBRARY</span><button type="button" aria-label="Add block">+</button></div>
      <div class="block-list">
        <p class="group-label">DATA</p>
        <button
          v-for="block in blockLibrary.slice(0, 1)"
          :key="block.title"
          class="library-block"
          type="button"
          :disabled="!canAddBlock(block)"
          @click="addBlock(block)"
        >
          <span class="block-icon data-icon">
            <svg v-if="block.icon === 'database'" viewBox="0 0 24 24" aria-hidden="true">
              <ellipse cx="12" cy="5" rx="9" ry="3" />
              <path d="M3 5v14a9 3 0 0 0 18 0V5" />
              <path d="M3 12a9 3 0 0 0 18 0" />
            </svg>
            <template v-else>{{ block.icon }}</template>
          </span>
          <span class="block-copy"><strong>{{ block.title }}</strong><small>Market input</small></span>
          <span class="add-symbol">+</span>
        </button>

        <p class="group-label">INDICATORS</p>
        <button
          v-for="block in blockLibrary.slice(1, 2)"
          :key="block.title"
          class="library-block"
          type="button"
          @click="addBlock(block)"
        >
          <span class="block-icon indicator-icon">{{ block.icon }}</span>
          <span class="block-copy"><strong>{{ block.title }}</strong><small>Trend &amp; momentum</small></span>
          <span class="add-symbol">+</span>
        </button>

        <p class="group-label">LOGIC</p>
        <button
          v-for="block in blockLibrary.slice(2, 3)"
          :key="block.title"
          class="library-block"
          type="button"
          @click="addBlock(block)"
        >
          <span class="block-icon logic-icon">{{ block.icon }}</span>
          <span class="block-copy"><strong>{{ block.title }}</strong><small>Conditions &amp; signals</small></span>
          <span class="add-symbol">+</span>
        </button>

        <p class="group-label">EXECUTION</p>
        <button
          v-for="block in blockLibrary.slice(3)"
          :key="block.title"
          class="library-block"
          type="button"
          @click="addBlock(block)"
        >
          <span class="block-icon execution-icon">{{ block.icon }}</span>
          <span class="block-copy"><strong>{{ block.title }}</strong><small>Orders &amp; risk</small></span>
          <span class="add-symbol">+</span>
        </button>
      </div>

      <div class="sidebar-footer">
        <span class="shortcut-key">＋</span>
        <span>Click a block to add it to canvas</span>
      </div>
    </aside>

    <main class="workspace">
      <div class="canvas-toolbar">
        <div class="canvas-title">
          <span class="canvas-indicator"></span>
          <span>STRATEGY CANVAS</span>
          <span class="canvas-separator">·</span>
          <span class="canvas-subtitle">{{ nodeCount }} blocks</span>
        </div>
        <div class="canvas-actions">
          <button type="button" class="canvas-tool" aria-label="Undo">↶</button>
          <button type="button" class="canvas-tool" aria-label="Redo">↷</button>
          <span class="tool-divider"></span>
          <button type="button" class="canvas-tool canvas-menu" aria-label="Canvas options">•••</button>
        </div>
      </div>

      <div class="flow-stage">
        <VueFlow
          v-model:nodes="nodes"
          v-model:edges="edges"
          :node-types="nodeTypes"
          :min-zoom="0.25"
          :max-zoom="1.5"
          :default-viewport="{ x: 40, y: 80, zoom: 0.78 }"
          @init="fitLoadedLayout"
          :nodes-connectable="true"
          :elements-selectable="true"
          :delete-key-code="['Backspace', 'Delete']"
          class="strategy-flow"
        >
          <Background pattern-color="#292c30" :gap="22" :size="1" />
          <Controls position="bottom-left" />
          <MiniMap
            position="bottom-right"
            :pannable="true"
            :zoomable="true"
            node-color="#555a61"
            mask-color="rgba(12, 13, 15, 0.72)"
          />
        </VueFlow>
        <div class="canvas-hint"><span class="mouse-hint">↔</span> Drag to pan <span>·</span> Scroll to zoom</div>
      </div>

      <footer class="workspace-status">
        <span><span class="status-light"></span> Ready to backtest</span>
        <span class="status-right">Last edited just now <span class="status-divider">·</span> v1.0</span>
      </footer>
    </main>

    <aside class="inspector">
      <template v-if="selectedNode">
        <div class="inspector-heading">
          <div>
            <p class="eyebrow">CONFIGURATION</p>
            <h2>Block settings</h2>
          </div>
          <button class="subtle-icon-button" type="button" aria-label="More settings">•••</button>
        </div>
        <div class="selected-block">
          <span class="selected-icon">
            <svg v-if="selectedNode.data.icon === 'database'" viewBox="0 0 24 24" aria-hidden="true">
              <ellipse cx="12" cy="5" rx="9" ry="3" />
              <path d="M3 5v14a9 3 0 0 0 18 0V5" />
              <path d="M3 12a9 3 0 0 0 18 0" />
            </svg>
            <template v-else>{{ selectedNode.data.icon }}</template>
          </span>
          <div><small>{{ selectedNode.data.eyebrow }}</small><strong>{{ selectedNode.data.title }}</strong></div>
        </div>
        <div class="settings-section">
          <label class="field-label" for="block-name">Block name</label>
          <input id="block-name" class="text-input" :value="selectedNode.data.title" readonly />
          <label class="field-label field-label-spaced" for="block-description">Description</label>
          <textarea id="block-description" class="text-input text-area" :value="selectedNode.data.subtitle" readonly></textarea>
          <template v-if="selectedNode.data.tag === 'DATASET'">
            <label class="field-label field-label-spaced" for="dataset">Dataset</label>
            <select
              id="dataset"
              v-model="selectedDataset"
              class="select-input"
              :disabled="datasetsLoading || datasets.length === 0"
            >
              <option v-for="dataset in datasets" :key="dataset" :value="dataset">{{ dataset }}</option>
            </select>
            <p v-if="datasetsLoading" class="dataset-message">Loading datasets…</p>
            <p v-else-if="datasetError" class="dataset-message dataset-error">{{ datasetError }}</p>
            <p v-else-if="datasets.length === 0" class="dataset-message">No datasets found.</p>
          </template>
        </div>
        <div class="inspector-note">
          <span class="note-icon">i</span>
          <p>Connect this block to another node to build your strategy workflow.</p>
        </div>
      </template>

      <div class="inspector-bottom">
        <div class="section-label"><span>BACKTEST OVERVIEW</span><button type="button" aria-label="Backtest overview info">i</button></div>
        <div class="overview-row"><span>Data range</span><strong>—</strong></div>
        <div class="overview-row"><span>Commission</span><strong>0.10%</strong></div>
        <div class="overview-row"><span>Slippage</span><strong>0.05%</strong></div>
      </div>
    </aside>

    <dialog
      id="strategy-settings-dialog"
      ref="strategySettingsDialog"
      class="strategy-settings-dialog"
      aria-labelledby="strategy-settings-title"
      @close="isStrategySettingsOpen = false"
      @click.self="closeStrategySettings"
    >
      <div class="strategy-settings-heading">
        <div>
          <p class="eyebrow">CONFIGURATION</p>
          <h2 id="strategy-settings-title">Strategy settings</h2>
        </div>
        <button
          class="subtle-icon-button"
          type="button"
          aria-label="Close strategy settings"
          @click="closeStrategySettings"
        >×</button>
      </div>
      <div class="strategy-summary">
        <div class="summary-icon">⌘</div>
        <div><strong>New strategy</strong><small>Not connected to a backtest</small></div>
      </div>
      <div class="settings-section">
        <label class="field-label" for="strategy-name">Strategy name</label>
        <input id="strategy-name" class="text-input" value="Untitled strategy" />

        <label class="field-label field-label-spaced" for="capital">Initial capital</label>
        <div class="input-with-suffix"><span class="currency-prefix">$</span><input id="capital" value="10,000" /><span class="currency-suffix">USD</span></div>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.strategy-app {
  --app-background: #0c0d0f;
  --workspace-background: #111315;
  --surface-raised: #191b1e;
  --surface-overlay: #202226;
  --border-subtle: #2c2f34;
  --text-primary: #e6e7e9;
  --text-muted: #a0a3a8;
  --accent: #c6c9ce;
  --ui-text-dimmed: #777b82;
  --ui-text-toned: #c0c2c6;
  --ui-text: #d7d9dc;
  --ui-text-highlighted: #f2f3f4;
  --ui-border-muted: #23262a;
  --ui-border-accented: #3a3e44;
  display: grid;
  grid-template-rows: 62px minmax(0, 1fr);
  grid-template-columns: 58px 248px minmax(380px, 1fr) 276px;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--app-background);
  color: var(--ui-text);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: var(--text-small, 0.84rem);
}

.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 18px 0 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: #101113;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 225px;
  color: var(--text-primary);
  text-decoration: none;
}

.brand-mark {
  display: grid;
  width: 27px;
  height: 27px;
  place-items: center;
  border: 1px solid #565b62;
  border-radius: 7px;
  background: #1d2024;
  color: #f1f2f3;
  font-size: 14px;
  font-weight: 700;
}

.brand-name { font-size: 11px; font-weight: 750; letter-spacing: 1.45px; }
.brand-name span { margin-left: 4px; color: var(--text-muted); font-weight: 450; }
.topbar-divider { width: 1px; height: 24px; background: var(--border-subtle); }
.breadcrumb { display: flex; align-items: center; gap: 10px; min-width: 0; padding-left: 23px; color: var(--ui-text-dimmed); font-size: 12px; }
.breadcrumb strong { overflow: hidden; color: var(--ui-text); font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.strategy-settings-button { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; padding: 0; border: 1px solid #34383e; border-radius: 5px; background: transparent; color: #92979e; cursor: pointer; }
.strategy-settings-button:hover { border-color: #50555d; background: #202226; color: #e0e2e5; }
.strategy-settings-button:focus-visible { outline: 2px solid #aeb3ba; outline-offset: 2px; }
.strategy-settings-button svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.breadcrumb-slash { color: #52565c; }
.draft-pill { padding: 3px 6px; border: 1px solid #363a40; border-radius: 4px; color: var(--text-muted); font-size: 9px; font-weight: 700; letter-spacing: .65px; }
.topbar-actions { display: flex; align-items: center; gap: 13px; margin-left: auto; }
.saved-state { display: flex; align-items: center; gap: 7px; color: #888d93; font-size: 11px; white-space: nowrap; }
.saved-dot, .status-light { width: 6px; height: 6px; border-radius: 50%; background: #8e969c; }
.icon-button, .avatar, .run-button { border: 0; cursor: pointer; font-family: inherit; }
.keyboard-button { padding: 5px 8px; border: 1px solid #303338; border-radius: 5px; background: transparent; color: #979ba1; font-size: 10px; }
.run-button { display: flex; align-items: center; gap: 8px; padding: 9px 13px; border-radius: 6px; background: #d5d7da; color: #161719; font-size: 11px; font-weight: 680; }
.run-button:hover { background: #f0f1f2; }
.play-icon { font-size: 9px; }
.avatar { width: 28px; height: 28px; border: 1px solid #464a50; border-radius: 50%; background: #25282c; color: #d3d5d8; font-size: 10px; font-weight: 650; }

.activity-rail { display: flex; flex-direction: column; align-items: center; gap: 9px; padding: 17px 0 12px; border-right: 1px solid var(--border-subtle); background: #101113; }
.rail-button { display: grid; width: 36px; height: 36px; place-items: center; border: 1px solid transparent; border-radius: 7px; background: transparent; color: #777c83; cursor: pointer; }
.rail-button:hover { background: #1b1d20; color: #d0d2d5; }
.rail-button.active { border-color: #363a40; background: #202226; color: #e1e3e5; box-shadow: inset 2px 0 #c6c9ce; }
.rail-button svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
.rail-button svg rect { fill: transparent; }
.rail-spacer { flex: 1; }
.help-button { border: 1px solid #393d42; border-radius: 50%; font-size: 12px; }

.block-sidebar, .inspector { display: flex; min-height: 0; flex-direction: column; background: var(--workspace-background); }
.block-sidebar { border-right: 1px solid var(--border-subtle); }
.sidebar-heading, .inspector-heading { display: flex; align-items: center; justify-content: space-between; padding: 21px 17px 16px; }
.eyebrow { margin: 0 0 6px; color: var(--ui-text-dimmed); font-size: 9px; font-weight: 700; letter-spacing: 1.25px; }
h1, h2 { margin: 0; color: var(--ui-text-highlighted); font-size: var(--text-small, 0.84rem); font-weight: 600; letter-spacing: -.15px; }
.subtle-icon-button { display: grid; width: 25px; height: 25px; place-items: center; border: 1px solid #2e3237; border-radius: 5px; background: transparent; color: #858a90; font-size: 16px; cursor: pointer; }
.search-field { display: flex; align-items: center; gap: 8px; height: 34px; margin: 0 14px 20px; padding: 0 9px; border: 1px solid #303338; border-radius: 6px; background: #17191c; color: #858a90; }
.search-field svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.5; }
.search-field input { width: 100%; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--ui-text); font: inherit; font-size: 11px; }
.search-field input::placeholder { color: #777b82; }
kbd { display: grid; width: 17px; height: 18px; place-items: center; border: 1px solid #363a40; border-radius: 3px; color: #777b82; font: 10px inherit; }
.section-label { display: flex; align-items: center; justify-content: space-between; padding: 0 16px 9px; color: #858990; font-size: 9px; font-weight: 700; letter-spacing: 1.1px; }
.section-label button { border: 0; background: transparent; color: #93979d; font-size: 17px; line-height: 1; cursor: pointer; }
.block-list { min-height: 0; overflow-y: auto; padding: 0 8px; }
.group-label { margin: 17px 8px 7px; color: #70747a; font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.library-block { display: flex; width: 100%; align-items: center; gap: 9px; padding: 8px 7px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--ui-text); text-align: left; cursor: pointer; }
.library-block:hover { border-color: #30343a; background: #191b1e; }
.library-block:disabled { opacity: .48; cursor: not-allowed; }
.library-block:disabled:hover { border-color: transparent; background: transparent; }
.block-icon { display: grid; width: 30px; height: 30px; flex: 0 0 auto; place-items: center; border: 1px solid #383c42; border-radius: 6px; background: #202226; color: #c1c4c8; font-size: 16px; }
.block-icon svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.indicator-icon { color: #b7bbc1; }
.logic-icon { color: #d0d2d5; }
.execution-icon { color: #d2d4d7; }
.block-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; }
.block-copy strong { overflow: hidden; color: #d3d5d8; font-size: 11px; font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.block-copy small { overflow: hidden; color: #777b82; font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.add-symbol { opacity: 0; color: #c4c7cb; font-size: 17px; transition: opacity .15s ease; }
.library-block:hover .add-symbol { opacity: 1; }
.sidebar-footer { display: flex; align-items: center; gap: 8px; margin-top: auto; padding: 13px 15px; border-top: 1px solid #25282c; color: #747980; font-size: 9px; }
.shortcut-key { display: grid; width: 17px; height: 17px; place-items: center; border: 1px solid #35393f; border-radius: 4px; color: #a0a3a8; font-size: 12px; }

.workspace { display: flex; min-width: 0; min-height: 0; flex-direction: column; background: #0e1012; }
.canvas-toolbar { display: flex; height: 46px; flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 17px; border-bottom: 1px solid #25282c; background: #111315; }
.canvas-title { display: flex; align-items: center; gap: 8px; color: #c3c6ca; font-size: 9px; font-weight: 700; letter-spacing: .85px; }
.canvas-indicator { width: 6px; height: 6px; border: 1px solid #8e949b; border-radius: 2px; transform: rotate(45deg); }
.canvas-separator, .canvas-subtitle { color: #72777e; font-weight: 450; letter-spacing: 0; }
.canvas-actions { display: flex; align-items: center; gap: 3px; }
.canvas-tool { display: grid; width: 27px; height: 27px; place-items: center; border: 0; border-radius: 4px; background: transparent; color: #858a90; font-size: 17px; cursor: pointer; }
.canvas-tool:hover { background: #23262a; color: #d5d7da; }
.canvas-menu { font-size: 12px; letter-spacing: 2px; }
.tool-divider { width: 1px; height: 17px; margin: 0 5px; background: #34373c; }
.flow-stage { position: relative; min-height: 0; flex: 1; }
.strategy-flow { background: #0e1012; }
.canvas-hint { position: absolute; z-index: 4; top: 14px; right: 17px; display: flex; align-items: center; gap: 7px; padding: 6px 9px; border: 1px solid #2a2d32; border-radius: 5px; background: rgba(17, 19, 21, .85); color: #7e838a; font-size: 9px; pointer-events: none; }
.canvas-hint > span:not(.mouse-hint) { color: #53575d; }
.mouse-hint { color: #adb1b7; font-size: 13px; }
.workspace-status { display: flex; height: 29px; flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 13px; border-top: 1px solid #25282c; background: #111315; color: #858a90; font-size: 9px; }
.workspace-status > span:first-child { display: flex; align-items: center; gap: 7px; }
.status-light { width: 5px; height: 5px; background: #a2a7ad; }
.status-right { color: #72777e; }
.status-divider { margin: 0 5px; color: #52565c; }

.inspector { border-left: 1px solid var(--border-subtle); }
.inspector-heading { padding: 21px 15px 18px; }
.inspector-heading .eyebrow { margin-bottom: 6px; }
.inspector-heading h2 { font-size: 13px; }
.strategy-summary, .selected-block { display: flex; align-items: center; gap: 10px; margin: 0 14px 19px; padding: 12px 10px; border: 1px solid #30343a; border-radius: 7px; background: #181a1d; }
.summary-icon, .selected-icon { display: grid; width: 31px; height: 31px; flex: 0 0 auto; place-items: center; border: 1px solid #3c4046; border-radius: 6px; background: #23262a; color: #c7cacf; font-size: 16px; }
.selected-icon svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.strategy-summary div:last-child, .selected-block div { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.strategy-summary strong, .selected-block strong { color: #d6d8db; font-size: 11px; font-weight: 580; }
.strategy-summary small, .selected-block small { color: #7d8289; font-size: 9px; }
.settings-section { padding: 0 14px 16px; }
.field-label { display: block; margin-bottom: 7px; color: #9da1a7; font-size: 10px; font-weight: 520; }
.field-label-spaced { margin-top: 17px; }
.text-input, .select-input, .input-with-suffix { width: 100%; height: 34px; padding: 0 10px; border: 1px solid #30343a; border-radius: 5px; outline: 0; background: #17191c; color: #c9cbd0; font-family: inherit; font-size: 10px; }
.text-input:focus, .input-with-suffix:focus-within { border-color: #555a62; }
.text-area { height: 66px; padding-top: 9px; resize: vertical; line-height: 1.5; }
.select-input { display: block; appearance: auto; cursor: pointer; }
.select-input:disabled { color: #777b82; cursor: wait; }
.select-input option { background: #17191c; color: #d7d9dc; }
.dataset-message { margin: 7px 0 0; color: #777b82; font-size: 9px; line-height: 1.4; }
.dataset-error { color: #c58f8f; }
.input-with-suffix { display: flex; align-items: center; gap: 7px; padding: 0 9px; }
.input-with-suffix input { width: 100%; border: 0; outline: 0; background: transparent; color: #d1d3d6; font: inherit; }
.currency-prefix, .currency-suffix { color: #7e8389; font-size: 10px; }
.currency-suffix { padding-left: 7px; border-left: 1px solid #373a40; }
.inspector-note { display: flex; gap: 8px; margin: 3px 14px; padding: 10px; border: 1px solid #2b2e33; border-radius: 5px; background: #151719; }
.note-icon { display: grid; width: 14px; height: 14px; flex: 0 0 auto; place-items: center; border: 1px solid #646970; border-radius: 50%; color: #a7abb0; font-size: 9px; }
.inspector-note p { margin: 0; color: #888d94; font-size: 9px; line-height: 1.55; }
.inspector-bottom { margin-top: auto; padding: 14px 0 12px; border-top: 1px solid #292c30; }
.inspector-bottom .section-label { padding-bottom: 9px; font-size: 8px; letter-spacing: .9px; }
.inspector-bottom .section-label button { display: grid; width: 14px; height: 14px; place-items: center; border: 1px solid #4a4e54; border-radius: 50%; color: #90949a; font-size: 9px; }
.overview-row { display: flex; justify-content: space-between; padding: 7px 15px; color: #858a90; font-size: 9px; }
.overview-row strong { color: #c0c3c7; font-weight: 500; }

.strategy-settings-dialog { width: min(440px, calc(100vw - 32px)); max-width: unset; max-height: calc(100vh - 40px); margin: auto; padding: 0; overflow: auto; border: 1px solid #383c42; border-radius: 10px; background: #141619; color: var(--ui-text); box-shadow: 0 24px 80px #000a; }
.strategy-settings-dialog::backdrop { background: rgba(5, 6, 8, .72); backdrop-filter: blur(3px); }
.strategy-settings-heading { display: flex; align-items: center; justify-content: space-between; padding: 22px 20px 18px; border-bottom: 1px solid #292c30; }
.strategy-settings-heading .eyebrow { margin-bottom: 6px; }
.strategy-settings-heading h2 { font-size: 15px; }
.strategy-settings-dialog .strategy-summary { margin: 18px 20px; }
.strategy-settings-dialog .settings-section { padding: 0 20px 22px; }

:deep(.vue-flow__controls) { bottom: 17px; left: 16px; display: flex; gap: 4px; overflow: hidden; padding: 3px; border: 1px solid #30343a; border-radius: 6px; background: #191b1e; box-shadow: 0 5px 18px #0005; }
:deep(.vue-flow__controls-button) { width: 24px; height: 24px; border: 0; border-radius: 4px; background: transparent; fill: #a7abb0; }
:deep(.vue-flow__controls-button:hover) { background: #2b2e33; }
:deep(.vue-flow__controls-button svg) { max-width: 12px; max-height: 12px; }
:deep(.vue-flow__minimap) { right: 15px; bottom: 15px; overflow: hidden; border: 1px solid #35393f; border-radius: 6px; background: #16181a; }
:deep(.vue-flow__minimap-mask) { fill: rgba(12, 13, 15, .65); }
:deep(.vue-flow__edge-path) { stroke: #777d85; stroke-width: 1.4; }
:deep(.vue-flow__edge.animated path) { stroke-dasharray: 4 5; animation: edge-flow 1s linear infinite; }
:deep(.vue-flow__connection-path) { stroke: #c6c9ce; stroke-width: 1.5; }

@keyframes edge-flow { to { stroke-dashoffset: -9; } }

@media (max-width: 1180px) {
  .strategy-app { grid-template-columns: 54px 218px minmax(340px, 1fr) 245px; }
  .brand { width: 210px; }
  .saved-state { display: none; }
}

@media (max-width: 920px) {
  .strategy-app { grid-template-columns: 52px 210px minmax(320px, 1fr); }
  .inspector { display: none; }
  .topbar-actions { gap: 9px; }
}

@media (max-width: 650px) {
  .strategy-app { grid-template-columns: minmax(0, 1fr); grid-template-rows: 56px minmax(0, 1fr); }
  .activity-rail, .block-sidebar, .topbar-divider, .breadcrumb > span, .keyboard-button, .avatar { display: none; }
  .topbar { padding: 0 12px; }
  .brand { width: auto; }
  .breadcrumb { flex: 1; gap: 7px; padding-left: 10px; }
  .topbar-actions { gap: 0; }
  .run-button { padding: 8px 10px; }
  .canvas-hint, :deep(.vue-flow__minimap) { display: none; }
}
</style>
