<script setup lang="ts">
import { Handle, Position, type Node, type NodeProps, useVueFlow } from '@xyflow/vue'
import type { ContextMenuItem, DropdownMenuItem } from '@nuxt/ui'
import type { StrategyData } from '../blocks'

type StrategyNode = Node<StrategyData, 'strategy'>

const props = defineProps<NodeProps<StrategyNode>>()
const { deleteElements } = useVueFlow()

function deleteBlock() {
  void deleteElements({ nodes: [{ id: props.id }] })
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
    <div class="strategy-node" :class="{ 'is-selected': selected }">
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
          <template v-else>{{ data.icon }}</template>
        </span>
        <div class="node-copy">
          <strong>{{ data.title }}</strong>
          <small>{{ data.subtitle }}</small>
        </div>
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
.node-icon { display: grid; width: 34px; height: 34px; flex: 0 0 auto; place-items: center; border: 1px solid #41454b; border-radius: 6px; background: #25282c; color: #d2d5d9; font-size: 18px; }
.node-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.node-copy { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.node-copy strong { overflow: hidden; color: #e0e2e5; font-size: 11px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.node-copy small { overflow: hidden; color: #90949a; font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.node-bottom { gap: 6px; padding-top: 8px; border-top: 1px solid #2e3136; color: #95999f; font-size: 8px; letter-spacing: .55px; }
.node-status { width: 5px; height: 5px; border-radius: 50%; background: #b3b7bd; }
.node-more { width: 22px; min-height: 20px; margin-left: auto; justify-content: center; padding: 0; color: #73777e; letter-spacing: 1px; }
.node-more:hover { color: #d7d9dc; }

:deep(.vue-flow__handle) {
  width: 8px;
  height: 8px;
  border: 2px solid #aeb2b8;
  background: #191b1e;
}

:deep(.vue-flow__handle:hover) { background: #d7d9dc; }
</style>
