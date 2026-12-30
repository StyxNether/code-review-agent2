import type {
  Approval,
  ApprovalDecisionRequest,
  AuthSessionRequest,
  BootstrapResponse,
  ConfigSnapshot,
  ConfigTestRequest,
  ConfigWriteRequest,
  EnvKeyWriteRequest,
  EnvKeyWriteResponse,
  FileContentResponse,
  FileTreeResponse,
  MemoryEntry,
  MemoryEvent,
  MemoryPatchRequest,
  MemorySearchResponse,
  OnboardingRequest,
  OnboardingResponse,
  ProbeResultDto,
  ProviderModelsRequest,
  ProviderModelsResponse,
  ReviewCreateRequest,
  ReviewCreateResponse,
  ReviewRecord,
  SendMessageRequest,
  SessionCreateRequest,
  SessionDetailResponse,
  SessionDto,
  SessionPatchRequest,
  ToolArtifactResponse,
  UndoResponse,
  UsageResponse,
  WorkspaceDto,
} from '@cra2/protocol';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface ErrorEnvelopeShape {
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
}

async function requestText(path: string, init: RequestInit = {}): Promise<string> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    let envelope: ErrorEnvelopeShape | undefined;
    try {
      envelope = JSON.parse(text) as ErrorEnvelopeShape;
    } catch {
      envelope = undefined;
    }
    throw new ApiClientError(
      response.status,
      envelope?.error?.code ?? 'http_error',
      envelope?.error?.message ?? `请求失败（HTTP ${String(response.status)}）`,
      envelope?.error?.details,
    );
  }
  return text;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const text = await requestText(path, init);
  if (text === '') {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, body: JSON.stringify(body) };
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

export interface MemoryListQuery {
  scope?: 'project' | 'user' | 'all';
  projectId?: string;
  status?: string;
  includeQuarantined?: boolean;
  includeDeleted?: boolean;
}

export const api = {
  login(token: string): Promise<{ authenticated: true }> {
    const body: AuthSessionRequest = { token };
    return request('/api/auth/session', jsonInit('POST', body));
  },
  bootstrap(): Promise<BootstrapResponse> {
    return request('/api/bootstrap');
  },
  getConfig(): Promise<ConfigSnapshot> {
    return request('/api/config');
  },
  putConfig(body: ConfigWriteRequest): Promise<ConfigSnapshot> {
    return request('/api/config', jsonInit('PUT', body));
  },
  setEnvKey(body: EnvKeyWriteRequest): Promise<EnvKeyWriteResponse> {
    return request('/api/config/env-key', jsonInit('POST', body));
  },
  testConfig(body: ConfigTestRequest): Promise<ProbeResultDto> {
    return request('/api/config/test', jsonInit('POST', body));
  },
  providerModels(body: ProviderModelsRequest): Promise<ProviderModelsResponse> {
    return request('/api/config/provider-models', jsonInit('POST', body));
  },
  onboarding(body: OnboardingRequest): Promise<OnboardingResponse> {
    return request('/api/onboarding', jsonInit('POST', body));
  },
  importLegacy(
    overwrite = false,
  ): Promise<{ imported: boolean; reason?: string; providers: number; defaultModel?: string }> {
    return request('/api/config/import-legacy', jsonInit('POST', { overwrite }));
  },
  workspaces(): Promise<{ workspaces: WorkspaceDto[] }> {
    return request('/api/workspaces');
  },
  addWorkspace(path: string, name?: string): Promise<{ workspace: WorkspaceDto }> {
    return request('/api/workspaces', jsonInit('POST', { path, ...(name !== undefined ? { name } : {}) }));
  },
  sessions(includeArchived = false): Promise<{ sessions: SessionDto[] }> {
    return request(`/api/sessions${includeArchived ? '?includeArchived=true' : ''}`);
  },
  createSession(body: SessionCreateRequest): Promise<{ session: SessionDto }> {
    return request('/api/sessions', jsonInit('POST', body));
  },
  sessionDetail(id: string): Promise<SessionDetailResponse> {
    return request(`/api/sessions/${encodeURIComponent(id)}`);
  },
  patchSession(
    id: string,
    patch: SessionPatchRequest,
  ): Promise<{ session: SessionDto; needsCompaction?: boolean }> {
    return request(`/api/sessions/${encodeURIComponent(id)}`, jsonInit('PATCH', patch));
  },
  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  sendMessage(
    id: string,
    body: SendMessageRequest,
  ): Promise<{ runId: string; turnId: string; userMessageSeq: number; duplicate?: boolean }> {
    return request(`/api/sessions/${encodeURIComponent(id)}/messages`, jsonInit('POST', body));
  },
  cancel(id: string, reason?: string): Promise<{ cancelled: boolean }> {
    return request(
      `/api/sessions/${encodeURIComponent(id)}/cancel`,
      jsonInit('POST', reason !== undefined ? { reason } : {}),
    );
  },
  undo(id: string, restoreFiles: boolean): Promise<UndoResponse> {
    return request(`/api/sessions/${encodeURIComponent(id)}/undo`, jsonInit('POST', { restoreFiles }));
  },
  events(
    id: string,
    after = 0,
  ): Promise<{ events: unknown[]; latestSeq: number }> {
    return request(`/api/sessions/${encodeURIComponent(id)}/events?after=${String(after)}`);
  },
  sessionExportUrl(id: string, format: 'md' | 'json'): string {
    return `/api/sessions/${encodeURIComponent(id)}/export?format=${format}`;
  },
  sessionArtifact(id: string, toolCallId: string): Promise<ToolArtifactResponse> {
    return request(
      `/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(toolCallId)}`,
    );
  },
  approvals(status?: string, sessionId?: string): Promise<{ approvals: Approval[] }> {
    return request(`/api/approvals${query({ ...(status !== undefined ? { status } : {}), ...(sessionId !== undefined ? { sessionId } : {}) })}`);
  },
  decideApproval(id: string, body: ApprovalDecisionRequest): Promise<{ approval: Approval }> {
    return request(`/api/approvals/${encodeURIComponent(id)}/decision`, jsonInit('POST', body));
  },
  fileTree(workspaceId: string, path = '.', depth = 2): Promise<FileTreeResponse> {
    return request(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/tree${query({ path, depth })}`,
    );
  },
  fileContent(
    workspaceId: string,
    path: string,
    offset?: number,
    limit?: number,
  ): Promise<FileContentResponse> {
    return request(
      `/api/files/content${query({
        workspaceId,
        path,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })}`,
    );
  },
  reviews(params: { sessionId?: string; kind?: string } = {}): Promise<{ reviews: ReviewRecord[] }> {
    return request(`/api/reviews${query(params)}`);
  },
  createReview(body: ReviewCreateRequest): Promise<ReviewCreateResponse> {
    return request('/api/reviews', jsonInit('POST', body));
  },
  reviewReportText(runId: string, format: 'md' | 'json'): Promise<string> {
    return requestText(`/api/reviews/${encodeURIComponent(runId)}/report?format=${format}`);
  },
  memories(params: MemoryListQuery = {}): Promise<{ memories: MemoryEntry[] }> {
    return request(
      `/api/memory${query({
        scope: params.scope,
        projectId: params.projectId,
        status: params.status,
        includeQuarantined: params.includeQuarantined,
        includeDeleted: params.includeDeleted,
      })}`,
    );
  },
  createMemory(body: Record<string, unknown>): Promise<{
    memory: MemoryEntry;
    action: string;
    mirrorStale: boolean;
  }> {
    return request('/api/memory', jsonInit('POST', body));
  },
  memoryDetail(id: string): Promise<{ memory: MemoryEntry; events: MemoryEvent[] }> {
    return request(`/api/memory/${encodeURIComponent(id)}`);
  },
  patchMemory(
    id: string,
    patch: MemoryPatchRequest,
  ): Promise<{ memory: MemoryEntry; mirrorStale: boolean }> {
    return request(`/api/memory/${encodeURIComponent(id)}`, jsonInit('PATCH', patch));
  },
  deleteMemory(id: string): Promise<{ memory: MemoryEntry; mirrorStale: boolean }> {
    return request(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  searchMemory(
    q: string,
    params: { scope?: string; projectId?: string; limit?: number } = {},
  ): Promise<MemorySearchResponse> {
    return request(`/api/memory/search${query({ q, ...params })}`);
  },
  usage(sessionId?: string): Promise<UsageResponse> {
    return request(`/api/usage${query({ ...(sessionId !== undefined ? { sessionId } : {}) })}`);
  },
};
