import type { SessionViewBlock } from './user'

export interface AgentModeInput {
  key: string
  source: 'editor_source'
}

export interface AgentMode {
  id: string
  label: string
  description?: string
  inputs: AgentModeInput[]
}

export interface AgentUiManifest {
  schemaVersion: 1
  title: string
  emptyState: {
    title: string
    description: string
    savedChatHint: string
  }
  composer: {
    placeholder: string
    submitLabel: string
    stopLabel: string
    modes: AgentMode[]
  }
  progressStages: Array<{ id: string; label: string }>
}

export interface SessionUpdate {
  schemaVersion: 1
  runId: string
  sequence: number
  sessionId: string | null
  status: string
  terminal: boolean
  blocks: SessionViewBlock[]
}

export interface SessionSnapshot {
  schemaVersion: 1
  runId: string
  sessionId: string | null
  status: string
  lastSequence: number
  events: SessionUpdate[]
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`The agent API returned HTTP ${response.status}.`)
  }
  return (await response.json()) as T
}

export const agentService = {
  getUiManifest(): Promise<AgentUiManifest> {
    return getJson('/api/agent/ui')
  },

  async getSession(runId: string): Promise<SessionSnapshot | null> {
    const response = await fetch(`/api/agent/chat/${encodeURIComponent(runId)}`, {
      cache: 'no-store',
    })
    if (response.status === 404) return null
    if (!response.ok) {
      throw new Error(`The agent API returned HTTP ${response.status}.`)
    }
    return (await response.json()) as SessionSnapshot
  },

  eventsUrl(runId: string, afterSequence: number): string {
    const query = new URLSearchParams({ after: String(afterSequence) })
    return `/api/agent/chat/${encodeURIComponent(runId)}/events?${query}`
  },
}
