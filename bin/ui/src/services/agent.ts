import type { WorkspaceDraft } from "@/services/workspace";

export type AgentProposal = {
  proposal_id: string;
  proposal_sha256: string;
  base_revision: string;
  summary: string;
  diff: string;
  files: Array<{
    path: "indicators.ts" | "strategy.ts";
    base_sha256: string;
    monaco_version: number;
    edits: Array<{
      range: {
        startLineNumber: number;
        startColumn: number;
        endLineNumber: number;
        endColumn: number;
      };
      expected_text: string;
      replacement_text: string;
    }>;
  }>;
};

export type AgentOperationResult = {
  kind: "message" | "proposal" | "playback";
  message: string;
  proposal?: AgentProposal;
  playback?: {
    action: "prev" | "next" | "play" | "pause" | "speed" | "batch";
    success: boolean;
    speed?: number;
    batch_size?: number;
    message?: string;
  };
};

export type AgentOperationStatus = {
  protocol_version: "1";
  operation_id: string;
  status:
    | "queued"
    | "running"
    | "awaiting_user"
    | "completed"
    | "failed"
    | "cancelled"
    | "expired";
  stage: string;
  progress: number;
  deadline: string;
  result?: AgentOperationResult;
  error?: { code: string; message: string; retryable: boolean };
};

const AGENT_SESSION_STORAGE_KEY = "backtesting-agent-session-id-v1";

function getAgentSessionId(): string {
  const existing = localStorage.getItem(AGENT_SESSION_STORAGE_KEY);
  if (
    existing &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(existing)
  ) {
    return existing;
  }
  const id = crypto.randomUUID();
  localStorage.setItem(AGENT_SESSION_STORAGE_KEY, id);
  return id;
}

export const agentSessionId = getAgentSessionId();

let workspaceIdPromise: Promise<string> | undefined;

export function getAgentWorkspaceId(): Promise<string> {
  workspaceIdPromise ??= loadWorkspaceId();
  return workspaceIdPromise;
}

async function loadWorkspaceId(): Promise<string> {
  const storageKey = "backtesting-agent-workspace-id-v1";
  const existing = localStorage.getItem(storageKey);
  if (existing && /^[a-f0-9-]{36}$/i.test(existing)) return existing;
  const id = crypto.randomUUID();
  localStorage.setItem(storageKey, id);
  return id;
}

export function getRemoteConsentRemembered(): boolean {
  return localStorage.getItem("backtesting-agent-openrouter-consent-v1") === "true";
}

export function setRemoteConsentRemembered(value: boolean): void {
  if (value) {
    localStorage.setItem("backtesting-agent-openrouter-consent-v1", "true");
  } else {
    localStorage.removeItem("backtesting-agent-openrouter-consent-v1");
  }
}

export async function createAgentOperation(
  message: string,
  locale: string,
  draft: WorkspaceDraft,
  indicatorContent: string,
  monacoVersion: number,
): Promise<{ operation_id: string }> {
  const workspaceId = await getAgentWorkspaceId();
  const snapshot = {
    workspace_revision: draft.workspace_revision,
    files: [
      {
        path: "indicators.ts",
        content: indicatorContent,
        sha256: await sha256(indicatorContent),
        monaco_version: monacoVersion,
        dirty: indicatorContent !== draft.indicators,
      },
    ],
  };
  return requestAgentJson("/agent/v1/operations", {
    method: "POST",
    body: JSON.stringify({
      protocol_version: "1",
      session_id: agentSessionId,
      request_id: crypto.randomUUID(),
      workspace_id: workspaceId,
      locale,
      message,
      editor_snapshot: snapshot,
    }),
  });
}

export async function getAgentOperation(
  operationId: string,
): Promise<AgentOperationStatus> {
  return requestAgentJson(`/agent/v1/operations/${encodeURIComponent(operationId)}`);
}

export async function cancelAgentOperation(operationId: string): Promise<void> {
  await requestAgentJson(`/agent/v1/operations/${encodeURIComponent(operationId)}/cancel`, {
    method: "POST",
  });
}

export async function deleteLocalAgentData(): Promise<void> {
  await requestAgentJson("/agent/v1/data", {
    method: "DELETE",
    body: JSON.stringify({
      protocol_version: "1",
      session_id: agentSessionId,
    }),
  });
}

export async function setAgentRemoteConsent(
  enabled: boolean,
  remember = false,
): Promise<void> {
  const workspaceId = await getAgentWorkspaceId();
  await requestAgentJson("/agent/v1/consent", {
    method: "POST",
    body: JSON.stringify({
      protocol_version: "1",
      session_id: agentSessionId,
      workspace_id: workspaceId,
      provider_id: "openrouter",
      categories: ["user_message", "source_code"],
      enabled,
      remember,
    }),
  });
}

export async function submitAgentApproval(
  operationId: string,
  proposal: AgentProposal,
  decision: "approve" | "reject",
  action: "editor.apply" | "backtest.activate" = "editor.apply",
): Promise<void> {
  await requestAgentJson(
    `/agent/v1/operations/${encodeURIComponent(operationId)}/approval`,
    {
      method: "POST",
      body: JSON.stringify({
        protocol_version: "1",
        decision,
        action,
        proposal_id: proposal.proposal_id,
        proposal_sha256: proposal.proposal_sha256,
        base_revision: proposal.base_revision,
      }),
    },
  );
}

export async function verifyProposalHash(proposal: AgentProposal): Promise<boolean> {
  const { proposal_sha256: expected, ...withoutHash } = proposal;
  return (await sha256(canonicalJson(withoutHash))) === expected;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function requestAgentJson<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: init.signal ?? AbortSignal.timeout(35_000),
    });
  } catch {
    throw new Error("The local agent is unavailable. Check that the agent service is running.");
  }
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      isRecord(value) && isRecord(value.error) && typeof value.error.message === "string"
        ? value.error.message
        : "The agent request failed.";
    throw new Error(error);
  }
  return value as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
