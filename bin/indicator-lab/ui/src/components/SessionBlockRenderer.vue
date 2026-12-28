<script setup lang="ts">
import { computed } from 'vue'
import { diffLines } from 'open-diff'
import type { SessionViewBlock } from '../services/user'

interface BlockAction {
  id: string
  label: string
}

interface ProgressStep {
  id: string
  label: string
  status: string
  message: string
  attempt?: number
  maxAttempts?: number
}

const props = defineProps<{
  block: SessionViewBlock
  active?: boolean
  allowedActions: string[]
}>()

const emit = defineEmits<{
  action: [action: BlockAction, block: SessionViewBlock]
}>()

function stringField(name: string): string {
  const value = props.block[name]
  return typeof value === 'string' ? value : ''
}

const title = computed(() => stringField('title'))
const message = computed(() => stringField('message') || stringField('text'))
const content = computed(() => stringField('content'))
const before = computed(() => stringField('before'))
const after = computed(() => stringField('after'))
const mediaType = computed(() => stringField('mediaType'))
const steps = computed<ProgressStep[]>(() => {
  if (!Array.isArray(props.block.steps)) return []
  return props.block.steps.flatMap((value, index) => {
    if (!value || typeof value !== 'object') return []
    const step = value as Record<string, unknown>
    return [{
      id: typeof step.id === 'string' ? step.id : `step-${index}`,
      label: typeof step.label === 'string' ? step.label : 'Progress',
      status: typeof step.status === 'string' ? step.status : 'updated',
      message: typeof step.message === 'string' ? step.message : '',
      ...(typeof step.attempt === 'number' ? { attempt: step.attempt } : {}),
      ...(typeof step.maxAttempts === 'number' ? { maxAttempts: step.maxAttempts } : {}),
    }]
  })
})
const actions = computed<BlockAction[]>(() => {
  if (!Array.isArray(props.block.actions)) return []
  return props.block.actions.flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const action = value as Record<string, unknown>
    return typeof action.id === 'string' &&
      typeof action.label === 'string' &&
      props.allowedActions.includes(action.id) &&
      !(props.block.applied === true && action.id === 'apply_edit') &&
      !(props.block.stale === true && action.id === 'apply_edit')
      ? [{ id: action.id, label: action.label }]
      : []
  })
})
const linkUrl = computed(() => {
  const value = stringField('url')
  if (value.startsWith('/') && !value.startsWith('//')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : ''
  } catch {
    return ''
  }
})
const diffRows = computed(() =>
  diffLines(before.value, after.value).map(({ type, value }) => ({
    type: type === 'insert' ? 'added' : type === 'delete' ? 'removed' : 'unchanged',
    value,
  })),
)
const fallbackJson = computed(() => JSON.stringify(props.block, null, 2))

function requestAction(action: BlockAction): void {
  emit('action', action, props.block)
}
</script>

<template>
  <section v-if="block.kind === 'progress'" class="session-block session-progress" role="status" aria-live="polite">
    <div v-if="message" class="session-progress-message">
      <UChatShimmer v-if="active" :text="message" />
      <p v-else>{{ message }}</p>
    </div>
    <ol v-if="steps.length" class="session-progress-list">
      <li
        v-for="step in steps"
        :key="step.id"
        class="session-progress-step"
        :class="`session-progress-step--${step.status}`"
        :aria-current="step.status === 'started' || step.status === 'updated' ? 'step' : undefined"
      >
        <UIcon
          :name="
            step.status === 'completed'
              ? 'i-lucide-circle-check'
              : step.status === 'failed'
                ? 'i-lucide-circle-x'
                : 'i-lucide-loader-circle'
          "
          aria-hidden="true"
        />
        <span>
          <strong>{{ step.label }}</strong>
          <span v-if="step.message || step.attempt" class="session-progress-detail">
            {{ step.message }}
            <template v-if="step.attempt && step.maxAttempts">
              (Attempt {{ step.attempt }} of {{ step.maxAttempts }})
            </template>
          </span>
        </span>
      </li>
    </ol>
  </section>

  <section v-else-if="block.kind === 'notice'" class="session-block session-notice" :data-status="block.status">
    <strong v-if="title">{{ title }}</strong>
    <p>{{ message }}</p>
  </section>

  <section v-else-if="block.kind === 'document'" class="session-block session-document">
    <strong v-if="title">{{ title }}</strong>
    <p v-if="message">{{ message }}</p>
    <pre>{{ content }}</pre>
  </section>

  <section v-else-if="block.kind === 'artifact'" class="session-block session-artifact">
    <div class="session-block-heading">
      <UIcon name="i-lucide-code-xml" aria-hidden="true" />
      <strong>{{ title || 'Artifact' }}</strong>
    </div>
    <p v-if="message">{{ message }}</p>
    <p v-if="mediaType" class="session-block-meta">{{ mediaType }}</p>
    <pre v-if="content" class="session-block-content">{{ content }}</pre>
    <div class="session-block-actions">
      <UButton
        v-for="action in actions"
        :key="action.id"
        size="xs"
        color="neutral"
        variant="subtle"
        @click="requestAction(action)"
      >
        {{ action.label }}
      </UButton>
    </div>
  </section>

  <section v-else-if="block.kind === 'diff'" class="session-block session-diff">
    <strong v-if="title">{{ title }}</strong>
    <p v-if="message">{{ message }}</p>
    <p v-if="block.applied === true" role="status">This change has been applied.</p>
    <p v-else-if="block.stale === true" role="alert">
      The source changed after this result was created; applying it is disabled.
    </p>
    <ol class="session-diff-list" aria-label="Before and after diff">
      <li
        v-for="(row, index) in diffRows"
        :key="`${index}-${row.type}`"
        :class="`session-diff-row--${row.type}`"
      >
        <span aria-hidden="true">{{ row.type === 'added' ? '+' : row.type === 'removed' ? '−' : ' ' }}</span>
        <code>{{ row.value || ' ' }}</code>
      </li>
    </ol>
    <div class="session-block-actions">
      <UButton
        v-for="action in actions"
        :key="action.id"
        size="xs"
        color="neutral"
        variant="subtle"
        @click="requestAction(action)"
      >
        {{ action.label }}
      </UButton>
    </div>
  </section>

  <a
    v-else-if="block.kind === 'link' && linkUrl"
    class="session-block session-link"
    :href="linkUrl"
    target="_blank"
    rel="noopener noreferrer"
  >
    {{ stringField('label') || linkUrl }}
  </a>

  <pre v-else class="session-block session-unknown" aria-label="Unsupported session content">{{ fallbackJson }}</pre>
</template>

<style scoped>
.session-block {
  min-width: 0;
  margin: 8px 0;
  color: var(--text-primary);
}

.session-progress-list,
.session-diff-list {
  display: grid;
  gap: 7px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}

.session-progress-step {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
}

.session-progress-detail {
  display: block;
  color: var(--text-secondary);
}

.session-block-heading,
.session-block-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.session-block-actions {
  flex-wrap: wrap;
  margin-top: 10px;
}

.session-block-meta {
  color: var(--text-secondary);
  font-size: 11px;
}

.session-document pre,
.session-block-content,
.session-unknown {
  overflow: auto;
  max-height: 360px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--surface-raised);
  white-space: pre-wrap;
}

.session-diff-list {
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}

.session-diff-list li {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  padding: 1px 6px;
}

.session-diff-row--added {
  background: rgb(34 197 94 / 12%);
}

.session-diff-row--removed {
  background: rgb(239 68 68 / 12%);
}

.session-diff-list code {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.session-link {
  color: var(--text-link, #60a5fa);
  text-decoration: underline;
}

.session-unknown {
  font-size: 11px;
}
</style>
