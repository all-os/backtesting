<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js'
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution.js'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker.js?worker'

const props = defineProps<{
  modelValue: string
  quickEditApply: { source: string; id: number } | null
  status: string
  errors: string[]
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  save: []
  import: [source: string]
}>()

const editorElement = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const fileImportError = ref('')
let editor: monaco.editor.IStandaloneCodeEditor | undefined
let contentSubscription: monaco.IDisposable | undefined
let saveAction: monaco.IDisposable | undefined

function openImport(): void {
  fileInput.value?.click()
}

defineExpose({ openImport })

async function importFile(event: Event): Promise<void> {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return

  const file = input.files?.[0]
  input.value = ''
  fileImportError.value = ''
  if (!file) return
  if (!file.name.toLowerCase().endsWith('.ts')) {
    fileImportError.value = 'Choose a .ts file to import.'
    return
  }

  try {
    const contents = await file.arrayBuffer()
    emit('import', new TextDecoder('utf-8', { fatal: true }).decode(contents))
  } catch (error) {
    fileImportError.value =
      error instanceof TypeError
        ? 'The selected file is not valid UTF-8.'
        : error instanceof Error
          ? `Could not read the file: ${error.message}`
          : 'Could not read the file.'
  }
}

const monacoEnvironment = self as typeof self & {
  MonacoEnvironment?: monaco.Environment
}

monacoEnvironment.MonacoEnvironment = {
  getWorker: (_workerId, label) =>
    label === 'typescript' || label === 'javascript'
      ? new TypeScriptWorker()
      : new EditorWorker(),
}

onMounted(() => {
  if (!editorElement.value) return

  monaco.editor.defineTheme('indicator-matte-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#111214',
      'editor.foreground': '#e7e8ea',
      'editorCursor.foreground': '#d4d6da',
      'editor.lineHighlightBackground': '#191b1f',
      'editor.selectionBackground': '#3a3d43',
      'editor.inactiveSelectionBackground': '#2b2e33',
      'editorLineNumber.foreground': '#777b82',
      'editorLineNumber.activeForeground': '#d0d2d6',
      'editorGutter.background': '#111214',
      'editorIndentGuide.background1': '#2b2e33',
      'editorIndentGuide.activeBackground1': '#555a62',
      'editorWidget.background': '#17191d',
      'editorWidget.border': '#2b2e33',
      'scrollbarSlider.background': '#666a7266',
      'scrollbarSlider.hoverBackground': '#858a9366',
      'scrollbarSlider.activeBackground': '#a0a5ae66',
    },
  })

  editor = monaco.editor.create(editorElement.value, {
    value: props.modelValue,
    language: 'typescript',
    theme: 'indicator-matte-dark',
    automaticLayout: true,
    minimap: { enabled: false },
    fontSize: 14,
    lineHeight: 22,
    padding: { top: 18 },
    scrollBeyondLastLine: false,
    roundedSelection: false,
  })

  contentSubscription = editor.onDidChangeModelContent(() => {
    emit('update:modelValue', editor?.getValue() ?? '')
  })

  saveAction = editor.addAction({
    id: 'indicator-agent.save-source',
    label: 'Save script to server',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => emit('save'),
  })
})

watch(
  () => props.modelValue,
  (value) => {
    if (editor && editor.getValue() !== value) editor.setValue(value)
  },
)

watch(
  () => props.quickEditApply,
  (request) => {
    if (!editor || !request || editor.getValue() === request.source) return
    const model = editor.getModel()
    if (!model) return

    editor.pushUndoStop()
    editor.executeEdits('indicator-agent-quick-edit', [
      {
        range: model.getFullModelRange(),
        text: request.source,
        forceMoveMarkers: true,
      },
    ])
    editor.pushUndoStop()
  },
)

onBeforeUnmount(() => {
  contentSubscription?.dispose()
  saveAction?.dispose()
  editor?.dispose()
})
</script>

<template>
  <section class="editor-panel" aria-label="Code editor">
    <input
      ref="fileInput"
      class="file-input"
      type="file"
      accept=".ts,text/typescript"
      aria-label="Choose a TypeScript contract file"
      @change="importFile"
    >
    <header class="panel-header">
      <span class="file-indicator" aria-hidden="true"></span>
      <h1>Editor</h1>
    </header>
    <div ref="editorElement" class="editor-surface"></div>
    <footer
      v-if="status || errors.length > 0 || fileImportError"
      class="editor-status"
      :class="{ 'editor-status--error': errors.length > 0 || !!fileImportError }"
      :role="errors.length > 0 || fileImportError ? 'alert' : 'status'"
      aria-live="polite"
    >
      <p v-if="status">{{ status }}</p>
      <p v-if="fileImportError">{{ fileImportError }}</p>
      <ul v-if="errors.length > 0">
        <li v-for="(error, index) in errors" :key="`${index}-${error}`">
          {{ error }}
        </li>
      </ul>
    </footer>
  </section>
</template>

<style scoped>
.editor-panel {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
  background: var(--workspace-background);
}

.panel-header {
  display: flex;
  height: var(--panel-header-height);
  flex: 0 0 var(--panel-header-height);
  align-items: center;
  gap: 10px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-raised);
  color: var(--text-primary);
}

.panel-header h1 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.file-indicator {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px rgb(196 199 204 / 28%);
}

.editor-surface {
  width: 100%;
  min-height: 0;
  flex: 1;
}

.file-input {
  display: none;
}

.editor-status {
  max-height: 120px;
  overflow: auto;
  padding: 8px 14px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface-raised);
  color: #91d4bd;
  font-size: 12px;
}

.editor-status p {
  margin: 0;
}

.editor-status ul {
  margin: 4px 0 0;
  padding-left: 18px;
}

.editor-status--error {
  color: #ff929b;
}

@media (max-width: 760px) {
  .editor-panel {
    min-height: 440px;
    border-right: 0;
    border-bottom: 1px solid var(--border-subtle);
  }
}

</style>
