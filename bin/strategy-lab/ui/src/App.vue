<script setup lang="ts">
import { computed, markRaw, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import {
  Background,
  MiniMap,
  Panel,
  VueFlow,
  type Node,
  type VueFlowInstance,
} from '@xyflow/vue'
import { blockLibrary, type BlockDefinition, type StrategyData } from './blocks'
import StrategyNode from './components/StrategyNode.vue'
import { lucideIcons } from './icons'
import { useDatasetsStore } from './stores/datasets'
import { useStrategyStore } from './stores/strategy'

type StrategyFlowNode = Node<StrategyData, 'strategy'>

const blockGroups = computed(() => {
  const groups = new Map<string, typeof blockLibrary>()
  for (const block of blockLibrary) {
    const group = groups.get(block.category) ?? []
    group.push(block)
    groups.set(block.category, group)
  }
  return Array.from(groups, ([category, blocks]) => ({ category, blocks }))
})

const strategyStore = useStrategyStore()
const datasetsStore = useDatasetsStore()
const {
  nodes,
  edges,
  selectedNode,
  nodeCount,
  strategyName,
  initialCapital,
} = storeToRefs(strategyStore)
const {
  datasets,
  datasetMetadata,
  isLoading: datasetsLoading,
  error: datasetError,
} = storeToRefs(datasetsStore)
const nodeTypes = { strategy: markRaw(StrategyNode) }
const flowInstance = ref<VueFlowInstance<StrategyFlowNode> | null>(null)
const fitViewOptions = {
  padding: { left: '3%', right: '3%', top: '2%', bottom: '2%' },
} as const
const isBlockSidebarOpen = ref(true)
const isStrategySettingsOpen = ref(false)
const strategySettingsDialog = ref<HTMLDialogElement | null>(null)
const selectedNodeTitle = computed(() => {
  const node = selectedNode.value
  if (!node) return ''

  const datasetId = node.data.datasetId
  const metadata = datasetId ? datasetMetadata.value[datasetId] : undefined
  return node.data.blockId === 'dataset'
    ? (metadata?.symbol ?? datasetId ?? node.data.title)
    : node.data.title
})
const selectedNodeSubtitle = computed(() => {
  const node = selectedNode.value
  if (!node) return ''

  const datasetId = node.data.datasetId
  const metadata = datasetId ? datasetMetadata.value[datasetId] : undefined
  return metadata
    ? `${metadata.granularity} · ${metadata.source}`
    : node.data.subtitle
})
const formattedInitialCapital = computed(() =>
  initialCapital.value.toLocaleString('en-US'),
)

async function initializeDatasets() {
  await datasetsStore.loadDatasets()

  const datasetNode = strategyStore.nodes.find((node) => node.data.blockId === 'dataset')
  if (!datasetNode) return

  const currentDataset = datasetNode.data.datasetId
  const nextDataset = currentDataset && datasetsStore.datasets.includes(currentDataset)
    ? currentDataset
    : (datasetsStore.datasets[0] ?? '')

  if (nextDataset !== currentDataset) strategyStore.setDataset(datasetNode.id, nextDataset)
}

onMounted(() => {
  void initializeDatasets()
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

function updateSelectedDataset(event: Event) {
  const node = selectedNode.value
  if (!node) return

  strategyStore.setDataset(node.id, (event.target as HTMLSelectElement).value)
}

function addBlock(block: BlockDefinition) {
  const datasetId = block.blockId === 'dataset' ? (datasets.value[0] ?? '') : ''
  strategyStore.addBlock(block, datasetId)
}

function updateInitialCapital(event: Event) {
  const input = event.target as HTMLInputElement
  const rawValue = input.value.replaceAll(',', '').trim()
  const value = Number(rawValue)

  if (!rawValue || !Number.isFinite(value) || value < 0) {
    input.value = formattedInitialCapital.value
    return
  }

  strategyStore.setInitialCapital(value)
}

function fitLoadedLayout(flow: VueFlowInstance<StrategyFlowNode>) {
  flowInstance.value = flow
  void flow.fitView(fitViewOptions)
}

function zoomIn() {
  void flowInstance.value?.zoomIn()
}

function zoomOut() {
  void flowInstance.value?.zoomOut()
}

function fitView() {
  void flowInstance.value?.fitView(fitViewOptions)
}
</script>

<template>
  <div class="strategy-app" :class="{ 'sidebar-collapsed': !isBlockSidebarOpen }">
    <header class="topbar">
      <a class="brand" href="#" aria-label="Strategy Lab home">
        <span class="brand-name">OPEN <span>STRATEGY</span></span>
      </a>

      <div class="topbar-divider"></div>
      <div class="breadcrumb">
        <span>Workspace</span>
        <span class="breadcrumb-slash">/</span>
        <strong>{{ strategyName }}</strong>
        <UButton
          class="strategy-settings-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Open strategy settings"
          aria-haspopup="dialog"
          aria-controls="strategy-settings-dialog"
          :aria-expanded="isStrategySettingsOpen"
          @click="isStrategySettingsOpen = true"
        >
          <component :is="lucideIcons.settings" :size="15" aria-hidden="true" />
        </UButton>
        <span class="draft-pill">DRAFT</span>
      </div>

      <div class="topbar-actions">
        <span class="saved-state"><span class="saved-dot"></span> All changes saved</span>
        <UButton class="run-button" type="button" color="neutral" variant="solid" size="xs"><component :is="lucideIcons.play" :size="11" aria-hidden="true" /> Run backtest</UButton>
      </div>
    </header>

    <nav class="activity-rail" aria-label="Main navigation">
      <UButton class="rail-button active" type="button" color="neutral" variant="ghost" size="xs" aria-label="Strategy builder">
        <component :is="lucideIcons.workflow" :size="17" aria-hidden="true" />
      </UButton>
      <UButton class="rail-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Strategies">
        <component :is="lucideIcons.list" :size="17" aria-hidden="true" />
      </UButton>
      <UButton class="rail-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Backtest history">
        <component :is="lucideIcons.history" :size="17" aria-hidden="true" />
      </UButton>
      <div class="rail-spacer"></div>
      <UButton class="rail-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Settings">
        <component :is="lucideIcons.settings" :size="17" aria-hidden="true" />
      </UButton>
      <UButton class="rail-button help-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Help">
        <component :is="lucideIcons.circleHelp" :size="17" aria-hidden="true" />
      </UButton>
    </nav>

    <aside v-if="isBlockSidebarOpen" class="block-sidebar">
      <div class="sidebar-heading">
        <div>
          <p class="eyebrow">BUILDER</p>
          <h1>Strategy blocks</h1>
        </div>
        <UButton
          class="subtle-icon-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Collapse sidebar"
          aria-expanded="true"
          @click="isBlockSidebarOpen = false"
        ><component :is="lucideIcons.panelLeftClose" :size="15" aria-hidden="true" /></UButton>
      </div>

      <div class="block-list">
        <section v-for="group in blockGroups" :key="group.category">
          <p class="group-label">{{ group.category }}</p>
          <UButton
            v-for="block in group.blocks"
            :key="block.blockId"
            class="library-block"
            type="button"
            color="neutral"
            variant="ghost"
            size="xs"
            :disabled="!strategyStore.canAddBlock(block)"
            @click="addBlock(block)"
          >
            <span class="block-icon" :class="block.iconClass"><component :is="lucideIcons[block.icon]" :size="17" aria-hidden="true" /></span>
            <span class="block-copy">
              <strong>{{ block.title }}</strong>
              <small>{{ block.librarySubtitle }}</small>
            </span>
            <span class="add-symbol"><component :is="lucideIcons.plus" :size="14" aria-hidden="true" /></span>
          </UButton>
        </section>
      </div>

      <div class="sidebar-footer">
        <span class="shortcut-key"><component :is="lucideIcons.plus" :size="11" aria-hidden="true" /></span>
        <span>Click a block to add it to canvas</span>
      </div>
    </aside>

    <main class="workspace">
      <div class="canvas-toolbar">
        <div class="canvas-title">
          <UButton
            v-if="!isBlockSidebarOpen"
            type="button"
            class="canvas-tool sidebar-reopen"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Show strategy blocks"
            @click="isBlockSidebarOpen = true"
          ><component :is="lucideIcons.panelLeftOpen" :size="15" aria-hidden="true" /></UButton>
          <span class="canvas-indicator"></span>
          <span>STRATEGY CANVAS</span>
          <span class="canvas-separator">·</span>
          <span class="canvas-subtitle">{{ nodeCount }} blocks</span>
        </div>
        <div class="canvas-actions">
          <UButton type="button" class="canvas-tool" color="neutral" variant="ghost" size="xs" aria-label="Undo"><component :is="lucideIcons.undo" :size="15" aria-hidden="true" /></UButton>
          <UButton type="button" class="canvas-tool" color="neutral" variant="ghost" size="xs" aria-label="Redo"><component :is="lucideIcons.redo" :size="15" aria-hidden="true" /></UButton>
          <span class="tool-divider"></span>
          <UButton type="button" class="canvas-tool canvas-menu" color="neutral" variant="ghost" size="xs" aria-label="Canvas options"><component :is="lucideIcons.more" :size="16" aria-hidden="true" /></UButton>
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
          <Panel position="bottom-left" label="Canvas controls">
            <div class="flow-controls">
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Zoom in" @click="zoomIn">
                <component :is="lucideIcons.zoomIn" :size="14" aria-hidden="true" />
              </UButton>
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Zoom out" @click="zoomOut">
                <component :is="lucideIcons.zoomOut" :size="14" aria-hidden="true" />
              </UButton>
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Fit view" @click="fitView">
                <component :is="lucideIcons.maximize" :size="14" aria-hidden="true" />
              </UButton>
            </div>
          </Panel>
          <MiniMap
            position="bottom-right"
            :pannable="true"
            :zoomable="true"
            node-color="#555a61"
            mask-color="rgba(12, 13, 15, 0.72)"
          />
        </VueFlow>
        <div class="canvas-hint"><component :is="lucideIcons.move" class="mouse-hint" :size="13" aria-hidden="true" /> Drag to pan <span>·</span> Scroll to zoom</div>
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
          <UButton class="subtle-icon-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="More settings">
            <component :is="lucideIcons.more" :size="16" aria-hidden="true" />
          </UButton>
        </div>
        <div class="selected-block">
          <span class="selected-icon">
            <component :is="lucideIcons[selectedNode.data.icon]" :size="16" aria-hidden="true" />
          </span>
          <div><small>{{ selectedNode.data.eyebrow }}</small><strong>{{ selectedNodeTitle }}</strong></div>
        </div>
        <div class="settings-section">
          <label class="field-label" for="block-name">Block name</label>
          <input id="block-name" class="text-input" :value="selectedNodeTitle" readonly />
          <label class="field-label field-label-spaced" for="block-description">Description</label>
          <textarea id="block-description" class="text-input text-area" :value="selectedNodeSubtitle" readonly></textarea>
          <template v-if="selectedNode.data.tag === 'DATASET'">
            <label class="field-label field-label-spaced" for="dataset">Dataset</label>
            <select
              id="dataset"
              :value="selectedNode.data.datasetId ?? ''"
              class="select-input"
              :disabled="datasetsLoading || datasets.length === 0"
              @change="updateSelectedDataset"
            >
              <option v-for="dataset in datasets" :key="dataset" :value="dataset">{{ dataset }}</option>
            </select>
            <p v-if="datasetsLoading" class="dataset-message">Loading datasets…</p>
            <p v-else-if="datasetError" class="dataset-message dataset-error">{{ datasetError }}</p>
            <p v-else-if="datasets.length === 0" class="dataset-message">No datasets found.</p>
          </template>
        </div>
        <div class="inspector-note">
          <span class="note-icon"><component :is="lucideIcons.info" :size="11" aria-hidden="true" /></span>
          <p>Connect this block to another node to build your strategy workflow.</p>
        </div>
      </template>

      <div class="inspector-bottom">
        <div class="section-label">
          <span>BACKTEST OVERVIEW</span>
          <UButton type="button" color="neutral" variant="ghost" size="xs" aria-label="Backtest overview info">
            <component :is="lucideIcons.info" :size="10" aria-hidden="true" />
          </UButton>
        </div>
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
        <UButton
          class="subtle-icon-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Close strategy settings"
          @click="closeStrategySettings"
        ><component :is="lucideIcons.x" :size="15" aria-hidden="true" /></UButton>
      </div>
      <div class="strategy-summary">
        <div class="summary-icon"><component :is="lucideIcons.workflow" :size="17" aria-hidden="true" /></div>
        <div><strong>{{ strategyName }}</strong><small>Not connected to a backtest</small></div>
      </div>
      <div class="settings-section">
        <label class="field-label" for="strategy-name">Strategy name</label>
        <input id="strategy-name" v-model="strategyName" class="text-input" />

        <label class="field-label field-label-spaced" for="capital">Initial capital</label>
        <div class="input-with-suffix"><span class="currency-prefix">$</span><input id="capital" :value="formattedInitialCapital" inputmode="decimal" @change="updateInitialCapital" /><span class="currency-suffix">USD</span></div>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.strategy-app {
  --fib-8: 8px;
  --fib-13: 13px;
  --fib-21: 21px;
  --fib-34: 34px;
  --fib-55: 55px;
  --layout-rail: 55px;
  --layout-panel: 233px;
  --layout-canvas-min: 377px;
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
  grid-template-rows: var(--fib-55) minmax(0, 1fr);
  grid-template-columns:
    var(--layout-rail)
    var(--layout-panel)
    minmax(var(--layout-canvas-min), 1fr)
    var(--layout-panel);
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--app-background);
  color: var(--ui-text);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: var(--text-small, 0.84rem);
}

.strategy-app.sidebar-collapsed {
  grid-template-columns:
    var(--layout-rail)
    minmax(var(--layout-canvas-min), 1fr)
    var(--layout-panel);
}
.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 var(--fib-13);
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

.brand-name { font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif; font-size: 11px; font-weight: 750; letter-spacing: 1.45px; }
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
.topbar-actions { display: flex; align-items: center; gap: var(--fib-8); margin-left: auto; }
.saved-state { display: flex; align-items: center; gap: 7px; color: #888d93; font-size: 11px; white-space: nowrap; }
.saved-dot, .status-light { width: 6px; height: 6px; border-radius: 50%; background: #8e969c; }
.run-button { border: 0; cursor: pointer; font-family: inherit; }
.run-button { display: flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 6px; background: #d5d7da; color: #161719; font-size: var(--text-chart-legend, 0.72rem); line-height: var(--text-chart-legend--line-height, 1.4); font-weight: 680; }
.run-button:hover { background: #f0f1f2; }

.activity-rail { display: flex; flex-direction: column; align-items: center; gap: 9px; padding: 17px 0 12px; border-right: 1px solid var(--border-subtle); background: #101113; }
.rail-button { display: grid; width: 36px; height: 36px; place-items: center; border: 1px solid transparent; border-radius: 7px; background: transparent; color: #777c83; cursor: pointer; }
.rail-button:hover { background: #1b1d20; color: #d0d2d5; }
.rail-button.active { border-color: #363a40; background: #202226; color: #e1e3e5; box-shadow: inset 2px 0 #c6c9ce; }
.rail-button svg { width: 17px; height: 17px; }
.rail-spacer { flex: 1; }
.help-button { border: 1px solid #393d42; border-radius: 50%; font-size: 12px; }

.block-sidebar, .inspector { display: flex; min-height: 0; flex-direction: column; background: var(--workspace-background); }
.block-sidebar { border-right: 1px solid var(--border-subtle); }
.sidebar-heading, .inspector-heading { display: flex; align-items: center; justify-content: space-between; padding: 21px 17px 16px; }
.sidebar-heading { border-bottom: 1px solid var(--border-subtle); }
.eyebrow { margin: 0 0 6px; color: var(--ui-text-dimmed); font-size: 9px; font-weight: 700; letter-spacing: 1.25px; }
h1, h2 { margin: 0; color: var(--ui-text-highlighted); font-size: var(--text-small, 0.84rem); font-weight: 600; letter-spacing: -.15px; }
.subtle-icon-button { display: grid; width: 25px; height: 25px; min-height: 25px; place-items: center; padding: 0; border: 1px solid #2e3237; border-radius: 5px; background: transparent; color: #858a90; cursor: pointer; }
.block-list { min-height: 0; overflow-y: auto; padding: 0 8px; }
.group-label { margin: 17px 8px 7px; color: #70747a; font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.library-block { display: flex; width: 100%; align-items: center; gap: 9px; padding: 8px 7px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--ui-text); text-align: left; cursor: pointer; }
.library-block:hover { border-color: #30343a; background: #191b1e; }
.library-block:disabled { opacity: .48; cursor: not-allowed; }
.library-block:disabled:hover { border-color: transparent; background: transparent; }
.block-icon { display: grid; width: 30px; height: 30px; flex: 0 0 auto; place-items: center; border: 1px solid #383c42; border-radius: 6px; background: #202226; color: #c1c4c8; font-size: 16px; }
.block-icon svg { width: 17px; height: 17px; }
.indicator-icon { color: #b7bbc1; }
.logic-icon { color: #d0d2d5; }
.execution-icon { color: #d2d4d7; }
.block-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; }
.block-copy strong { overflow: hidden; color: #d3d5d8; font-size: 11px; font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.block-copy small { overflow: hidden; color: #777b82; font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.add-symbol { display: grid; place-items: center; opacity: 0; color: #c4c7cb; transition: opacity .15s ease; }
.library-block:hover .add-symbol { opacity: 1; }
.sidebar-footer { display: flex; align-items: center; gap: 8px; margin-top: auto; padding: 13px 15px; border-top: 1px solid #25282c; color: #747980; font-size: 9px; }
.shortcut-key { display: grid; width: 17px; height: 17px; place-items: center; border: 1px solid #35393f; border-radius: 4px; color: #a0a3a8; }

.workspace { display: flex; min-width: 0; min-height: 0; flex-direction: column; background: #0e1012; }
.canvas-toolbar { display: flex; height: var(--fib-34); flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 var(--fib-13); border-bottom: 1px solid #25282c; background: #111315; }
.canvas-title { display: flex; align-items: center; gap: 8px; color: #c3c6ca; font-size: 9px; font-weight: 700; letter-spacing: .85px; }
.canvas-indicator { width: 6px; height: 6px; border: 1px solid #8e949b; border-radius: 2px; transform: rotate(45deg); }
.canvas-separator, .canvas-subtitle { color: #72777e; font-weight: 450; letter-spacing: 0; }
.canvas-actions { display: flex; align-items: center; gap: 3px; }
.canvas-tool { display: grid; width: 27px; height: 27px; min-height: 27px; place-items: center; padding: 0; border: 0; border-radius: 4px; background: transparent; color: #858a90; cursor: pointer; }
.canvas-tool:hover { background: #23262a; color: #d5d7da; }
.canvas-menu { letter-spacing: 0; }
.flow-controls { display: flex; gap: 4px; padding: 3px; border: 1px solid #30343a; border-radius: 6px; background: #191b1e; box-shadow: 0 5px 18px #0005; }
.flow-control-button { display: grid; width: 24px; height: 24px; min-height: 24px; place-items: center; padding: 0; border: 0; border-radius: 4px; color: #a7abb0; }
.flow-control-button:hover { background: #2b2e33; color: #e0e2e5; }
.tool-divider { width: 1px; height: 17px; margin: 0 5px; background: #34373c; }
.flow-stage { position: relative; min-height: 0; flex: 1; }
.strategy-flow { background: #0e1012; }
.canvas-hint { position: absolute; z-index: 4; top: 14px; right: 17px; display: flex; align-items: center; gap: 7px; padding: 6px 9px; border: 1px solid #2a2d32; border-radius: 5px; background: rgba(17, 19, 21, .85); color: #7e838a; font-size: 9px; pointer-events: none; }
.canvas-hint > span:not(.mouse-hint) { color: #53575d; }
.mouse-hint { color: #adb1b7; }
.workspace-status { display: flex; height: var(--fib-21); flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 var(--fib-13); border-top: 1px solid #25282c; background: #111315; color: #858a90; font-size: 9px; }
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
.selected-icon svg { width: 16px; height: 16px; }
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
.note-icon { display: grid; width: 14px; height: 14px; flex: 0 0 auto; place-items: center; border: 1px solid #646970; border-radius: 50%; color: #a7abb0; }
.inspector-note p { margin: 0; color: #888d94; font-size: 9px; line-height: 1.55; }
.inspector-bottom { margin-top: auto; padding: 14px 0 12px; border-top: 1px solid #292c30; }
.inspector-bottom .section-label { padding-bottom: 9px; font-size: 8px; letter-spacing: .9px; }
.inspector-bottom .section-label button { display: grid; width: 14px; height: 14px; min-height: 14px; place-items: center; padding: 0; border: 1px solid #4a4e54; border-radius: 50%; color: #90949a; }
.overview-row { display: flex; justify-content: space-between; padding: 7px 15px; color: #858a90; font-size: 9px; }
.overview-row strong { color: #c0c3c7; font-weight: 500; }

.strategy-settings-dialog { width: min(440px, calc(100vw - 32px)); max-width: unset; max-height: calc(100vh - 40px); margin: auto; padding: 0; overflow: auto; border: 1px solid #383c42; border-radius: 10px; background: #141619; color: var(--ui-text); box-shadow: 0 24px 80px #000a; }
.strategy-settings-dialog::backdrop { background: rgba(5, 6, 8, .72); backdrop-filter: blur(3px); }
.strategy-settings-heading { display: flex; align-items: center; justify-content: space-between; padding: 22px 20px 18px; border-bottom: 1px solid #292c30; }
.strategy-settings-heading .eyebrow { margin-bottom: 6px; }
.strategy-settings-heading h2 { font-size: 15px; }
.strategy-settings-dialog .strategy-summary { margin: 18px 20px; }
.strategy-settings-dialog .settings-section { padding: 0 20px 22px; }

:deep(.vue-flow__minimap) { right: 15px; bottom: 15px; overflow: hidden; border: 1px solid #35393f; border-radius: 6px; background: #16181a; }
:deep(.vue-flow__minimap-mask) { fill: rgba(12, 13, 15, .65); }
:deep(.vue-flow__edge-path) { stroke: #777d85; stroke-width: 1.4; }
:deep(.vue-flow__edge.animated path) { stroke-dasharray: 4 5; animation: edge-flow 1s linear infinite; }
:deep(.vue-flow__connection-path) { stroke: #c6c9ce; stroke-width: 1.5; }

@keyframes edge-flow { to { stroke-dashoffset: -9; } }

@media (max-width: 1180px) {
  .strategy-app {
    grid-template-columns:
      var(--layout-rail)
      var(--layout-panel)
      minmax(var(--layout-canvas-min), 1fr)
      var(--layout-panel);
  }
  .strategy-app.sidebar-collapsed {
    grid-template-columns:
      var(--layout-rail)
      minmax(var(--layout-canvas-min), 1fr)
      var(--layout-panel);
  }
  .brand { width: var(--layout-panel); }
  .saved-state { display: none; }
}

@media (max-width: 920px) {
  .strategy-app {
    grid-template-columns:
      var(--layout-rail)
      var(--layout-panel)
      minmax(var(--layout-canvas-min), 1fr);
  }
  .strategy-app.sidebar-collapsed {
    grid-template-columns:
      var(--layout-rail)
      minmax(var(--layout-canvas-min), 1fr);
  }
  .inspector { display: none; }
  .topbar-actions { gap: 9px; }
}

@media (max-width: 650px) {
  .strategy-app { grid-template-columns: minmax(0, 1fr); grid-template-rows: var(--fib-55) minmax(0, 1fr); }
  .activity-rail, .block-sidebar, .topbar-divider, .breadcrumb > span { display: none; }
  .sidebar-reopen { display: none; }
  .topbar { padding: 0 12px; }
  .brand { width: auto; }
  .breadcrumb { flex: 1; gap: 7px; padding-left: 10px; }
  .topbar-actions { gap: 0; }
  .canvas-hint, :deep(.vue-flow__minimap) { display: none; }
}
</style>
