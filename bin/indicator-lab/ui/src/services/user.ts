export interface ScriptSummary {
  id: string
  name: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface ScriptRecord extends ScriptSummary {
  source: string
}

export type ProgressStatus = 'started' | 'updated' | 'completed' | 'failed'

export interface WorkflowProgress {
  stage: string
  label?: string
  status: ProgressStatus
  message: string
  attempt?: number
  max_attempts?: number
}

export interface SessionViewBlock {
  kind: string
  [key: string]: unknown
}

export type AgentPart =
  | { type: 'text'; text: string }
  | { type: 'indicator'; source: string }
  | { type: 'specification'; markdown: string; path: string }
  | { type: 'timeline'; sessionId: string }
  | {
      type: 'activity'
      message: string
      steps: WorkflowProgress[]
      runId?: string
      lastSequence?: number
      mode?: string
      inputs?: Record<string, string>
    }
  | { type: 'view'; block: SessionViewBlock }
  | {
      type: 'quick_edit'
      source: string
      originalSource: string
      applied: boolean
    }

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  parts: AgentPart[]
}

export interface ChatSummary {
  id: string
  title: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface ChatRecord extends ChatSummary {
  messages: AgentMessage[]
}

export interface ChatPage {
  items: ChatSummary[]
  nextOffset: number | null
}

export class UserServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'UserServiceError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    })
  } catch (error) {
    throw new UserServiceError(
      error instanceof Error ? error.message : 'The user service could not be reached.',
      0,
    )
  }

  if (response.status === 204) {
    if (!response.ok) throw new UserServiceError('The request failed.', response.status)
    return undefined as T
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    if (!response.ok) {
      throw new UserServiceError(
        `The user service returned HTTP ${response.status}.`,
        response.status,
      )
    }
    throw new UserServiceError('The user service returned an invalid response.', response.status)
  }

  if (!response.ok) {
    const body =
      payload && typeof payload === 'object'
        ? (payload as { message?: unknown; code?: unknown })
        : undefined
    throw new UserServiceError(
      typeof body?.message === 'string'
        ? body.message
        : `The user service returned HTTP ${response.status}.`,
      response.status,
      typeof body?.code === 'string' ? body.code : undefined,
    )
  }

  return payload as T
}

function jsonBody(value: unknown): RequestInit {
  return { body: JSON.stringify(value) }
}

export const userService = {
  listScripts(): Promise<ScriptSummary[]> {
    return request('/api/user/scripts')
  },

  getScript(id: string): Promise<ScriptRecord> {
    return request(`/api/user/scripts/${encodeURIComponent(id)}`)
  },

  createScript(input: { name: string; source: string }): Promise<ScriptRecord> {
    return request('/api/user/scripts', {
      method: 'POST',
      ...jsonBody(input),
    })
  },

  updateScript(
    id: string,
    input: { expectedRevision: number; name?: string; source?: string },
  ): Promise<ScriptRecord> {
    return request(`/api/user/scripts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      ...jsonBody(input),
    })
  },

  deleteScript(id: string): Promise<void> {
    return request(`/api/user/scripts/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },

  listChats(offset = 0, limit = 30): Promise<ChatPage> {
    const query = new URLSearchParams({ offset: String(offset), limit: String(limit) })
    return request(`/api/user/chats?${query}`)
  },

  getChat(id: string): Promise<ChatRecord> {
    return request(`/api/user/chats/${encodeURIComponent(id)}`)
  },

  createChat(): Promise<ChatRecord> {
    return request('/api/user/chats', { method: 'POST' })
  },

  updateChat(
    id: string,
    input: { expectedRevision: number; title: string; messages: AgentMessage[] },
  ): Promise<ChatRecord> {
    return request(`/api/user/chats/${encodeURIComponent(id)}`, {
      method: 'PUT',
      ...jsonBody(input),
    })
  },

  deleteChat(id: string): Promise<void> {
    return request(`/api/user/chats/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },
}
