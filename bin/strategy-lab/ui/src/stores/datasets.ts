import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

export type DatasetMetadata = {
  name: string
  symbol: string
  granularity: string
  source: string
}

type DatasetCatalog = {
  datasets: string[]
  metadata: Record<string, DatasetMetadata>
}

function isDatasetCatalog(value: unknown): value is DatasetCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false

  const catalog = value as Record<string, unknown>
  if (
    !Array.isArray(catalog.datasets) ||
    !catalog.datasets.every((dataset) => typeof dataset === 'string') ||
    !catalog.metadata ||
    typeof catalog.metadata !== 'object' ||
    Array.isArray(catalog.metadata)
  ) {
    return false
  }

  return Object.entries(catalog.metadata).every(
    ([dataset, value]) =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'name' in value &&
      value.name === dataset &&
      'symbol' in value &&
      typeof value.symbol === 'string' &&
      value.symbol.trim().length > 0 &&
      'granularity' in value &&
      typeof value.granularity === 'string' &&
      value.granularity.trim().length > 0 &&
      'source' in value &&
      typeof value.source === 'string' &&
      value.source.trim().length > 0,
  )
}

export const useDatasetsStore = defineStore('datasets', () => {
  const datasets = ref<string[]>([])
  const datasetMetadata = ref<Record<string, DatasetMetadata>>({})
  const status = ref<'idle' | 'loading' | 'success' | 'error'>('idle')
  const error = ref('')
  const isLoading = computed(() => status.value === 'loading')

  async function loadDatasets() {
    status.value = 'loading'
    error.value = ''

    try {
      const response = await fetch('/api/strategy-lab/engine/datasets')
      if (!response.ok) throw new Error(`Dataset API returned ${response.status}`)

      const catalog: unknown = await response.json()
      if (!isDatasetCatalog(catalog)) {
        throw new Error('Dataset API returned an invalid catalog')
      }

      datasets.value = catalog.datasets
      datasetMetadata.value = catalog.metadata
      status.value = 'success'
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : 'Unable to load datasets'
      status.value = 'error'
    }
  }

  return { datasets, datasetMetadata, status, error, isLoading, loadDatasets }
})
