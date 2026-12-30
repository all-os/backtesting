import { computed, shallowRef, ref } from 'vue'
import { defineStore } from 'pinia'
import type { Edge, Node } from '@xyflow/vue'
import {
  blockLibrary,
  requiredBlockIds,
  timeframeOptions,
  type BlockDefinition,
  type IndicatorEntry,
  type StrategyData,
} from '../blocks'
import type { PublishedIndicator } from '../services/indicators'

type StrategyFlowNode = Node<StrategyData, 'strategy'>

const blockLayout = {
  gap: 55,
  standardWidth: 233,
  wideWidth: 377,
  startX: 80,
  startY: 145,
}

const initialBlockPositions: Record<string, { x: number; y: number }> = {
  dataset: { x: blockLayout.startX, y: blockLayout.startY },
  timeframe: {
    x: blockLayout.startX + blockLayout.standardWidth + blockLayout.gap,
    y: blockLayout.startY,
  },
  indicators: {
    x: blockLayout.startX + (blockLayout.standardWidth + blockLayout.gap) * 2,
    y: blockLayout.startY,
  },
  strategy: {
    x: blockLayout.startX
      + (blockLayout.standardWidth + blockLayout.gap) * 2
      + blockLayout.wideWidth
      + blockLayout.gap,
    y: blockLayout.startY,
  },
}

function getBlockPosition(blockId: string, index: number) {
  const preset = initialBlockPositions[blockId]
  if (preset) return { ...preset }

  const column = (index - 2) % 3
  const row = Math.floor((index - 2) / 3)
  const columnWidth = blockLayout.wideWidth + blockLayout.gap
  const rowHeight = 610

  return {
    x: blockLayout.startX + column * columnWidth,
    y: blockLayout.startY + row * rowHeight,
  }
}

function getRequiredBlock(blockId: string): BlockDefinition {
  const block = blockLibrary.find((candidate) => candidate.blockId === blockId)
  if (!block) throw new Error(`Block definition '${blockId}' is missing`)
  return block
}

function createBlockData(block: BlockDefinition, value: string): StrategyData {
  return {
    blockId: block.blockId,
    eyebrow: block.eyebrow,
    title: block.title,
    subtitle: block.subtitle,
    icon: block.icon,
    tag: block.tag,
    value,
    acceptsInput: block.acceptsInput,
  }
}

function createInitialNodes(): StrategyFlowNode[] {
  const datasetBlock = getRequiredBlock('dataset')
  const timeframeBlock = getRequiredBlock('timeframe')
  const indicatorsBlock = getRequiredBlock('indicators')
  const strategyBlock = getRequiredBlock('strategy')

  return [
    {
      id: 'price',
      type: 'strategy',
      deletable: false,
      position: getBlockPosition('dataset', 1),
      data: createBlockData(datasetBlock, '01'),
    },
    {
      id: 'timeframe',
      type: 'strategy',
      deletable: false,
      position: getBlockPosition('timeframe', 2),
      data: { ...createBlockData(timeframeBlock, '02'), timeframes: [] },
    },
    {
      id: 'indicators',
      type: 'strategy',
      deletable: false,
      position: getBlockPosition('indicators', 3),
      data: { ...createBlockData(indicatorsBlock, '03'), indicators: [] },
    },
    {
      id: 'strategy',
      type: 'strategy',
      deletable: false,
      position: getBlockPosition('strategy', 4),
      data: { ...createBlockData(strategyBlock, '04'), code: '' },
    },
  ]
}

function createInitialEdges(): Edge[] {
  return [
    { id: 'edge-price-timeframe', source: 'price', target: 'timeframe' },
    { id: 'edge-timeframe-indicators', source: 'timeframe', target: 'indicators' },
    { id: 'edge-indicators-strategy', source: 'indicators', target: 'strategy' },
  ]
}

export const useStrategyStore = defineStore('strategy', () => {
  const nodes = shallowRef<StrategyFlowNode[]>(createInitialNodes())
  const edges = shallowRef<Edge[]>(createInitialEdges())
  const strategyName = ref('Untitled strategy')
  const initialCapital = ref(10_000)
  let nextNodeId = 5
  let nextIndicatorId = 1

  const selectedNode = computed(() => nodes.value.find((node) => node.selected))
  const nodeCount = computed(() => String(nodes.value.length).padStart(2, '0'))

  function canAddBlock(block: BlockDefinition) {
    const instances = nodes.value.filter((node) => node.data.blockId === block.blockId).length
    const maxInstances = requiredBlockIds.includes(block.blockId)
      ? 1
      : (block.maxInstances ?? Number.POSITIVE_INFINITY)
    return instances < maxInstances
  }

  function addBlock(block: BlockDefinition, datasetId = '') {
    if (!canAddBlock(block)) return

    const index = nextNodeId++
    const data = createBlockData(block, String(index).padStart(2, '0'))
    if (block.blockId === 'dataset') data.datasetId = datasetId

    nodes.value = [
      ...nodes.value,
      {
        id: `block-${index}`,
        type: 'strategy',
        position: getBlockPosition(block.blockId, index),
        data,
      },
    ]
  }

  function updateNodeData(nodeId: string, update: Partial<StrategyData>) {
    if (!nodes.value.some((node) => node.id === nodeId)) return
    nodes.value = nodes.value.map((node) =>
      node.id === nodeId ? { ...node, data: { ...node.data, ...update } } : node,
    )
  }

  function setDataset(nodeId: string, datasetId: string) {
    updateNodeData(nodeId, { datasetId })
  }

  function setStrategyCode(nodeId: string, code: string) {
    const node = nodes.value.find(
      (candidate) => candidate.id === nodeId && candidate.data.blockId === 'strategy',
    )
    if (!node) return
    updateNodeData(nodeId, { code })
  }

  function removeBlock(nodeId: string) {
    const node = nodes.value.find((candidate) => candidate.id === nodeId)
    if (node && requiredBlockIds.includes(node.data.blockId)) return

    nodes.value = nodes.value.filter((node) => node.id !== nodeId)
    edges.value = edges.value.filter(
      (edge) => edge.source !== nodeId && edge.target !== nodeId,
    )
  }

  function addIndicator(
    nodeId: string,
    indicatorId: string,
    catalogMetadata: Pick<PublishedIndicator, 'name' | 'description' | 'contractSchemaVersion'>,
    timeframe: string,
  ) {
    const node = nodes.value.find(
      (candidate) => candidate.id === nodeId && candidate.data.blockId === 'indicators',
    )
    const timeframeNode = nodes.value.find((candidate) => candidate.data.blockId === 'timeframe')
    if (!indicatorId || !node || !timeframeNode?.data.timeframes?.includes(timeframe)) return false

    const indicator: IndicatorEntry = {
      id: `${nodeId}-indicator-${nextIndicatorId++}`,
      indicatorId,
      title: catalogMetadata.name,
      subtitle: catalogMetadata.description,
      tag: `v${catalogMetadata.contractSchemaVersion}`,
      timeframe,
    }
    updateNodeData(nodeId, { indicators: [...(node.data.indicators ?? []), indicator] })
    return true
  }

  function removeIndicator(nodeId: string, indicatorId: string) {
    const node = nodes.value.find((candidate) => candidate.id === nodeId)
    if (!node) return
    updateNodeData(nodeId, {
      indicators: (node.data.indicators ?? []).filter((indicator) => indicator.id !== indicatorId),
    })
  }

  function addTimeframe(nodeId: string, timeframe: string) {
    if (!timeframeOptions.some((option) => option === timeframe)) return false

    const node = nodes.value.find(
      (candidate) => candidate.id === nodeId && candidate.data.blockId === 'timeframe',
    )
    if (!node) return false

    const timeframes = node.data.timeframes ?? []
    if (timeframes.includes(timeframe)) return false
    updateNodeData(nodeId, { timeframes: [...timeframes, timeframe] })
    return true
  }

  function removeTimeframe(nodeId: string, timeframe: string) {
    const node = nodes.value.find((candidate) => candidate.id === nodeId)
    if (!node) return
    updateNodeData(nodeId, {
      timeframes: (node.data.timeframes ?? []).filter(
        (activeTimeframe) => activeTimeframe !== timeframe,
      ),
    })
  }

  function setInitialCapital(value: number) {
    if (Number.isFinite(value) && value >= 0) initialCapital.value = value
  }

  return {
    nodes,
    edges,
    strategyName,
    initialCapital,
    selectedNode,
    nodeCount,
    canAddBlock,
    addBlock,
    setDataset,
    setStrategyCode,
    removeBlock,
    addIndicator,
    removeIndicator,
    addTimeframe,
    removeTimeframe,
    setInitialCapital,
  }
})
