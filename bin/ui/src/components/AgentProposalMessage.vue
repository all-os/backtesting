<script setup lang="ts">
import AgentProposalPreview from "@/components/AgentProposalPreview.vue";
import type { AgentProposal } from "@/services/agent";

defineProps<{
  proposal: AgentProposal;
  source: string;
}>();

const emit = defineEmits<{
  "view-in-code": [];
}>();
</script>

<template>
  <div class="agent-proposal-message">
    <div class="proposal-message-heading">
      <div class="proposal-message-copy">
        <p class="proposal-message-title">Propuesta de indicadores</p>
        <p class="proposal-message-summary">{{ proposal.summary }}</p>
      </div>
      <UButton
        type="button"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-code-xml"
        :disabled="!source"
        @click="emit('view-in-code')"
      >
        View in Code
      </UButton>
    </div>
    <AgentProposalPreview
      :source="source"
      :expected-revision="proposal.base_revision"
    />
  </div>
</template>

<style scoped>
.agent-proposal-message {
  width: min(100%, 760px);
  min-width: 0;
  margin-top: 10px;
}

.proposal-message-heading {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.proposal-message-copy {
  min-width: 0;
}

.proposal-message-title {
  margin: 0;
  color: var(--color-foreground);
  font-size: var(--text-small);
  font-weight: 600;
}

.proposal-message-summary {
  margin: 2px 0 0;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}
</style>
