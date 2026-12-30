import { isRecord } from '@cra2/protocol/record';
import type {
  EphemeralEvent,
  EventEnvelope,
  PlanItem,
  SessionDetailResponse,
  ToolCall,
  UsageSummary,
} from '@cra2/protocol';

export interface ChatMessageView {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  kind: string;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  seq?: number;
  turnId?: string;
  createdAt?: string;
  local?: boolean;
}

export interface StreamingEntry {
  text: string;
  reasoning: string;
}

export interface ToolEventView {
  toolCallId: string;
  tool: string;
  argsSummary: string;
  purpose?: string;
  status: 'started' | 'completed';
  ok?: boolean;
  durationMs?: number;
  preview?: string;
  error?: string;
  truncated?: boolean;
  fullOutputPath?: string;
  liveOutput?: string;
}

export interface AgentStatusView {
  cwd?: string;
  plan?: PlanItem[];
  toolCallCount?: number;
  round?: number;
  maxRounds?: number;
  contextTokens?: number;
  maxContextTokens?: number;
  pendingApprovals?: number;
  note?: string;
}

export interface ContextNotice {
  id: string;
  text: string;
}

export interface ChatStreamState {
  messages: ChatMessageView[];
  streaming: Record<string, StreamingEntry>;
  tools: Record<string, ToolEventView>;
  toolOrder: string[];
  status?: AgentStatusView;
  plan: PlanItem[];
  usage?: UsageSummary;
  lastSeq: number;
  running: boolean;
  activeRunId?: string;
  notices: ContextNotice[];
  /** Bumped whenever pending approvals should be re-fetched. */
  approvalsRevision: number;
  /** Bumped on run terminal events so the detail view can refresh. */
  refreshRevision: number;
}

/** True when the session was created by a review run (review records or review-kind runs). */
export function isReviewSessionDetail(
  detail: Pick<SessionDetailResponse, 'runs' | 'reviews'>,
): boolean {
  return detail.reviews.length > 0 || detail.runs.some((run) => run.kind === 'review');
}

export function createChatState(partial: Partial<ChatStreamState> = {}): ChatStreamState {
  return {
    messages: [],
    streaming: {},
    tools: {},
    toolOrder: [],
    plan: [],
    lastSeq: 0,
    running: false,
    notices: [],
    approvalsRevision: 0,
    refreshRevision: 0,
    ...partial,
  };
}

const HIDDEN_KINDS = new Set([
  'internal_status',
  'internal_memory',
  'internal_environment',
  'internal_summary',
]);

export function messagesFromDetail(detail: SessionDetailResponse): ChatMessageView[] {
  const result: ChatMessageView[] = [];
  for (const message of detail.messages) {
    if (message.kind.startsWith('internal_')) {
      continue;
    }
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') {
      continue;
    }
    if (HIDDEN_KINDS.has(message.kind)) {
      continue;
    }
    result.push({
      id: message.id,
      role: message.role,
      kind: message.kind,
      content: message.content,
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      seq: message.seq,
      ...(message.turnId !== undefined ? { turnId: message.turnId } : {}),
      createdAt: message.createdAt,
    });
  }
  return result;
}

function upsertMessage(messages: ChatMessageView[], message: ChatMessageView): ChatMessageView[] {
  const index = messages.findIndex((entry) => entry.id === message.id);
  if (index >= 0) {
    const next = [...messages];
    next[index] = message;
    return next;
  }
  return [...messages, message];
}

function addNotice(notices: ContextNotice[], text: string): ContextNotice[] {
  const next = [...notices, { id: `${String(notices.length + 1)}`, text }];
  return next.slice(-6);
}

/** Applies one durable event envelope to the chat state (pure reducer). */
export function applyDurableEvent(state: ChatStreamState, envelope: EventEnvelope): ChatStreamState {
  if (envelope.seq <= state.lastSeq) {
    return state;
  }
  const base: ChatStreamState = { ...state, lastSeq: envelope.seq };
  const data = isRecord(envelope.data) ? envelope.data : {};
  switch (envelope.type) {
    case 'run.started': {
      const runId = typeof data.runId === 'string' ? data.runId : envelope.runId;
      return { ...base, running: true, ...(runId !== undefined ? { activeRunId: runId } : {}) };
    }
    case 'run.completed':
    case 'run.failed':
    case 'run.cancelled': {
      return {
        ...base,
        running: false,
        // A cancelled/failed stream has no message.completed event, so any
        // partial delta buffers of the finished run must be discarded.
        streaming: {},
        refreshRevision: base.refreshRevision + 1,
      };
    }
    case 'message.completed': {
      const messageId = typeof data.messageId === 'string' ? data.messageId : undefined;
      const role = data.role;
      const content = typeof data.content === 'string' ? data.content : '';
      if (messageId === undefined || (role !== 'user' && role !== 'assistant' && role !== 'tool')) {
        return base;
      }
      const toolCalls = Array.isArray(data.toolCalls) ? (data.toolCalls as ToolCall[]) : undefined;
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
      const turnId = typeof data.turnId === 'string' ? data.turnId : undefined;
      const message: ChatMessageView = {
        id: messageId,
        role,
        kind: role,
        content,
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
      };
      const streaming = { ...base.streaming };
      delete streaming[messageId];
      return {
        ...base,
        messages: upsertMessage(base.messages, message),
        streaming,
      };
    }
    case 'tool.started': {
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
      const tool = typeof data.tool === 'string' ? data.tool : undefined;
      if (toolCallId === undefined || tool === undefined) {
        return base;
      }
      const existing = base.tools[toolCallId];
      const entry: ToolEventView = {
        ...(existing ?? { toolCallId, tool, argsSummary: '' }),
        tool,
        argsSummary: typeof data.argsSummary === 'string' ? data.argsSummary : (existing?.argsSummary ?? ''),
        ...(typeof data.purpose === 'string' ? { purpose: data.purpose } : {}),
        status: 'started',
      };
      return {
        ...base,
        tools: { ...base.tools, [toolCallId]: entry },
        toolOrder: base.toolOrder.includes(toolCallId) ? base.toolOrder : [...base.toolOrder, toolCallId],
      };
    }
    case 'tool.completed': {
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
      if (toolCallId === undefined) {
        return base;
      }
      const existing = base.tools[toolCallId];
      const entry: ToolEventView = {
        ...(existing ?? { toolCallId, tool: 'tool', argsSummary: '' }),
        status: 'completed',
        ok: data.ok === true,
        ...(typeof data.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
        ...(typeof data.preview === 'string' ? { preview: data.preview } : {}),
        ...(typeof data.error === 'string' ? { error: data.error } : {}),
        ...(data.truncated === true ? { truncated: true } : {}),
        ...(typeof data.fullOutputPath === 'string' ? { fullOutputPath: data.fullOutputPath } : {}),
      };
      return {
        ...base,
        tools: { ...base.tools, [toolCallId]: entry },
        toolOrder: base.toolOrder.includes(toolCallId) ? base.toolOrder : [...base.toolOrder, toolCallId],
      };
    }
    case 'approval.requested':
    case 'approval.resolved': {
      return {
        ...base,
        approvalsRevision: base.approvalsRevision + 1,
        ...(envelope.type === 'approval.resolved' ? { refreshRevision: base.refreshRevision + 1 } : {}),
      };
    }
    case 'plan.updated': {
      const items = Array.isArray(data.items) ? (data.items as PlanItem[]) : [];
      return { ...base, plan: items, status: { ...(base.status ?? {}), plan: items } };
    }
    case 'status.updated': {
      if (!isRecord(data.status)) {
        return base;
      }
      const status = data.status as unknown as AgentStatusView;
      return {
        ...base,
        status,
        ...(Array.isArray(status.plan) ? { plan: status.plan } : {}),
      };
    }
    case 'usage.updated': {
      const sessionTotals = isRecord(data.sessionTotals)
        ? (data.sessionTotals as unknown as UsageSummary)
        : isRecord(data.usage)
          ? (data.usage as unknown as UsageSummary)
          : undefined;
      return sessionTotals !== undefined ? { ...base, usage: sessionTotals } : base;
    }
    case 'context.compacted': {
      const epoch = typeof data.epoch === 'number' ? data.epoch : 0;
      const before = typeof data.tokensBefore === 'number' ? data.tokensBefore : 0;
      const after = typeof data.tokensAfter === 'number' ? data.tokensAfter : 0;
      return {
        ...base,
        notices: addNotice(base.notices, `上下文已压缩至 epoch ${String(epoch)}（${String(before)} → ${String(after)} tokens）`),
      };
    }
    case 'cache.prefix_changed': {
      const reason = typeof data.reason === 'string' ? data.reason : 'unknown';
      return {
        ...base,
        notices: addNotice(base.notices, `缓存前缀变化：${reason}`),
      };
    }
    case 'session.model_changed':
    case 'permission.mode_changed':
    case 'session.updated':
    case 'turn.undone': {
      return { ...base, refreshRevision: base.refreshRevision + 1 };
    }
    default:
      return base;
  }
}

/** Applies one ephemeral delta event (never persisted, no sequence number). */
export function applyEphemeralEvent(state: ChatStreamState, event: EphemeralEvent): ChatStreamState {
  if (event.type === 'message.delta' || event.type === 'reasoning.delta') {
    const messageId = event.messageId;
    if (messageId === undefined) {
      return state;
    }
    const delta = isRecord(event.data) && typeof event.data.delta === 'string' ? event.data.delta : '';
    if (delta === '') {
      return state;
    }
    const current = state.streaming[messageId] ?? { text: '', reasoning: '' };
    const next: StreamingEntry =
      event.type === 'message.delta'
        ? { ...current, text: current.text + delta }
        : { ...current, reasoning: current.reasoning + delta };
    return { ...state, streaming: { ...state.streaming, [messageId]: next } };
  }
  if (event.type === 'tool.delta') {
    const toolCallId = event.toolCallId;
    if (toolCallId === undefined) {
      return state;
    }
    const delta = isRecord(event.data) && typeof event.data.delta === 'string' ? event.data.delta : '';
    if (delta === '') {
      return state;
    }
    const existing = state.tools[toolCallId] ?? {
      toolCallId,
      tool: 'run_command',
      argsSummary: '',
      status: 'started' as const,
    };
    const entry: ToolEventView = {
      ...existing,
      liveOutput: (existing.liveOutput ?? '') + delta,
    };
    return {
      ...state,
      tools: { ...state.tools, [toolCallId]: entry },
      toolOrder: state.toolOrder.includes(toolCallId) ? state.toolOrder : [...state.toolOrder, toolCallId],
    };
  }
  return state;
}

/** Finds the persisted tool result message matching a tool call id. */
export function toolResultContent(messages: readonly ChatMessageView[], toolCallId: string): string | undefined {
  return messages.find((message) => message.role === 'tool' && message.toolCallId === toolCallId)?.content;
}
