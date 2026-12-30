import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import {
  ConfigError,
  createCore,
  createCoreReadModel,
  createRuntimeAgentCache,
  createRuntimeContextManager,
  createRuntimeLlmSummarizer,
  createRuntimeReviewRunner,
  createRuntimeSessionAgent,
  createRuntimeSessionService,
  createSessionMemoryExtractor,
  createWorkspace,
  createWorkspaceService,
  type ChatModelPort,
  type ContextManager,
  type CoreReadModel,
  type CoreRuntime,
  type EnvInput,
  type MemoryService,
  type PermissionAuditEvent,
  type PermissionEngine,
  type ReviewRunner,
  type SessionAgent,
  type SessionRecord,
  type SessionService,
  type Workspace,
  type WorkspaceService,
  maskSecrets,
} from '@cra2/core';
import type { AgentEvent } from '@cra2/core';
import type { DurableEventType, EventEnvelope } from '@cra2/protocol';
import { ApiError } from './errors.js';
import { EventHub } from './sse.js';
import type { ServerLogger, ServerOptions } from './types.js';

export interface SessionRuntime {
  agent: SessionAgent;
  permission: PermissionEngine;
  workspace: Workspace;
}

export interface ServerContext {
  options: ServerOptions;
  core: CoreRuntime;
  config: CoreRuntime['config'];
  workspaces: WorkspaceService;
  readModel: CoreReadModel;
  context: ContextManager;
  sessionService: SessionService;
  memory: MemoryService;
  reviewRunner: ReviewRunner;
  hub: EventHub;
  token: string;
  appHome: string;
  dataDir: string;
  env: EnvInput;
  heartbeatMs: number;
  webDistDir?: string;
  logger: ServerLogger;
  defaultCwd: string;
  llmForSession(session: SessionRecord): ChatModelPort;
  ensureModelAvailable(session: SessionRecord): void;
  defaultModelRef(): string;
  getOrCreateAgent(sessionId: string): SessionRuntime;
  getAgent(sessionId: string): SessionRuntime | undefined;
  removeAgent(sessionId: string): void;
  isSessionDeleting(sessionId: string): boolean;
  markSessionDeleting(sessionId: string): void;
  unmarkSessionDeleting(sessionId: string): void;
  publishNewEvents(sessionId: string, afterSeq: number): void;
  close(): Promise<void>;
}

/** Stringifies an arbitrary value without narrowing it to an object type. */
function stringifyUnknown(value: unknown): string {
  return String(value);
}

const DEFAULT_LOGGER: ServerLogger = {
  info: (message) => {
    process.stderr.write(`[cra2] ${maskSecrets(message)}\n`);
  },
  error: (message, error) => {
    const detail =
      error === undefined ? undefined : error instanceof Error ? error.message : stringifyUnknown(error);
    process.stderr.write(
      `[cra2] ${maskSecrets(message)}${detail !== undefined && detail !== '' ? `：${maskSecrets(detail)}` : ''}\n`,
    );
  },
};

/**
 * Wires core services for the Hono server (Design §3.1/§12): the server owns
 * no SQL or business storage; it composes core ports and runtime services.
 */
export async function createServerContext(options: ServerOptions): Promise<ServerContext> {
  const env: EnvInput = options.env ?? process.env;
  const logger = options.logger ?? DEFAULT_LOGGER;
  const core = await createCore({
    appHome: options.appHome,
    env,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.envWriter !== undefined ? { envWriter: options.envWriter } : {}),
    onArtifactCleanupError: ({ sessionId, path: artifactPath, error }) => {
      logger.error(`会话 ${sessionId} 删除后 artifacts 清理失败（${artifactPath}）`, error);
    },
  });
  const config = core.config;
  const storage = core.storage.current;
  const workspaces = createWorkspaceService(storage.workspaces);
  const readModel = createCoreReadModel({
    storage,
    workspaceFactory: (root) => core.tools.workspaceFactory(root),
  });
  const appHome = config.paths.appHome;
  const dataDir = config.paths.dataDir;
  mkdirSync(appHome, { recursive: true });
  const settings = config.readSettings().settings;
  // ServerOptions.maxContextTokens is a test/fixture override; otherwise each
  // session resolves its budget from the current model's context_window (Design §8.2).
  const context = createRuntimeContextManager({
    storage,
    config,
    compactionThreshold: () => config.readSettings().settings.compaction.threshold,
    ...(options.maxContextTokens !== undefined ? { maxContextTokensOverride: options.maxContextTokens } : {}),
    // Resolve the model per session at compaction time so session model
    // switches apply to the next archive summary.
    summarizer: createRuntimeLlmSummarizer({
      llm: (session) => llmForSession(session),
      sessions: storage.sessions,
    }),
    onSummaryFallback: ({ sessionId, reason, errorMessage }) => {
      logger.error(
        `会话 ${sessionId} 上下文压缩摘要不可用，已回退确定性折叠（${reason}${errorMessage !== undefined ? `：${errorMessage}` : ''}）`,
      );
    },
  });
  const hub = new EventHub();
  const deletingSessions = new Set<string>();

  const memory = core.memory.createService({
    eventSink: {
      async appendEvent(sessionId, input) {
        const record = await storage.sessions.appendEvent(sessionId, {
          type: input.type,
          data: input.data,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
        });
        hub.publishDurable(envelopeFromRecord(record));
        return record;
      },
    },
  });
  const runMemoryExpiry = async (): Promise<void> => {
    try {
      const result = await memory.expireDue();
      if (result.mirrorStale) {
        logger.error('记忆 TTL 到期后 Markdown 镜像再生失败（已标记为陈旧）');
      }
    } catch (error) {
      logger.error('记忆 TTL 到期扫描失败', error);
    }
  };
  await runMemoryExpiry();
  const memoryExpiryTimer = setInterval(() => {
    void runMemoryExpiry();
  }, 60_000);
  memoryExpiryTimer.unref();
  const sessionMemoryExtractor = createSessionMemoryExtractor({
    sessions: storage.sessions,
    memory,
    llm: (session) => llmForSession(session),
    enabled: () => config.readSettings().settings.memory.enabled,
    onDiagnostic: ({ sessionId, message, cause }) => {
      logger.error(`会话 ${sessionId} 自动记忆提取：${message}`, cause);
    },
    clock: storage.database.clock,
  });
  const sessionService = createRuntimeSessionService({
    storage,
    context,
    memoryExtractor: sessionMemoryExtractor,
    onMemoryExtractionError: ({ sessionId, error }) => {
      logger.error(`会话 ${sessionId} 自动记忆提取异常`, error);
    },
  });

  function createPermissionFor(workspace: Workspace): PermissionEngine {
    return core.permission({
      workspace,
      // Engine-level allow/deny decisions are structured and masked before
      // reaching the server logger; durable audit remains approval.* /
      // permission.mode_changed / tool.* events.
      audit: (event: PermissionAuditEvent) => {
        if (event.type !== 'permission.allowed' && event.type !== 'permission.denied') {
          return;
        }
        const data = event.data as {
          tool?: unknown;
          reason?: unknown;
          risk?: { level?: unknown; reasons?: unknown };
        };
        const effect = event.type === 'permission.allowed' ? 'allow' : 'deny';
        const tool = typeof data.tool === 'string' ? data.tool : '';
        const riskLevel = typeof data.risk?.level === 'string' ? data.risk.level : '';
        const reason = typeof data.reason === 'string' ? data.reason : '';
        const reasons = Array.isArray(data.risk?.reasons)
          ? data.risk.reasons
              .filter((item): item is string => typeof item === 'string')
              .join('；')
          : '';
        logger.info(
          maskSecrets(
            `权限审计 ${effect} session=${event.sessionId}${event.runId !== undefined ? ` run=${event.runId}` : ''} tool=${tool} risk=${riskLevel} reason=${reason}${reasons !== '' ? `（${reasons}）` : ''}`,
          ),
        );
      },
      ...(options.permissionRules !== undefined ? { rules: options.permissionRules } : {}),
      ...(options.approvalTimeoutMs !== undefined ? { approvalTimeoutMs: options.approvalTimeoutMs } : {}),
    });
  }

  function llmForSession(session: SessionRecord): ChatModelPort {
    if (options.llm !== undefined) {
      return typeof options.llm === 'function' ? options.llm(session) : options.llm;
    }
    try {
      const resolved = config.resolveModel({ modelRef: session.modelRef });
      if (resolved === null) {
        throw new ApiError(
          422,
          'model_unavailable',
          `模型不可用：${session.modelRef}（请检查 models.json 与 API key 配置）`,
        );
      }
      return core.llm.createModel(resolved);
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      if (error instanceof ConfigError) {
        throw new ApiError(422, 'model_unavailable', `模型不可用：${error.message}`);
      }
      throw error;
    }
  }

  function ensureModelAvailable(session: SessionRecord): void {
    if (options.llm !== undefined) {
      return;
    }
    try {
      const resolved = config.resolveModel({ modelRef: session.modelRef });
      if (resolved === null) {
        throw new ApiError(
          422,
          'model_unavailable',
          `模型不可用：${session.modelRef}（请检查 models.json 与 API key 配置）`,
        );
      }
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      if (error instanceof ConfigError) {
        throw new ApiError(422, 'model_unavailable', `模型不可用：${error.message}`);
      }
      throw error;
    }
  }

  function defaultModelRef(): string {
    const snapshot = config.getSnapshot();
    if (snapshot.models?.default !== undefined && snapshot.models.default.trim() !== '') {
      return snapshot.models.default;
    }
    try {
      const resolved = config.resolveModel();
      if (resolved !== null) {
        return resolved.modelRef;
      }
    } catch {
      // Fall through to the default preset ref so the UI can still create drafts.
    }
    return 'DeepSeek/deepseek-flash';
  }

  const reviewRunner = createRuntimeReviewRunner({
    storage,
    context,
    config,
    llm: (session) => llmForSession(session),
    ...(settings.memory.enabled ? { memory } : {}),
    // Resolve the default per review run so onboarding or a later default
    // model change is reflected without restarting the server.
    modelRef: () => defaultModelRef(),
    createPermission: createPermissionFor,
    appHome,
    dataDir,
    env,
    onDiagnostic: (diagnostic) => {
      logger.error(
        `审查会话 ${diagnostic.sessionId} run ${diagnostic.runId} 终态持久化失败（${diagnostic.code}）：${diagnostic.message}`,
        diagnostic.cause,
      );
    },
    clock: storage.database.clock,
  });

  function publishAgentEvent(event: AgentEvent): void {
    if (event.kind === 'durable') {
      hub.publishDurable({
        seq: event.seq,
        ts: event.ts,
        sessionId: event.sessionId,
        ...(event.runId !== undefined ? { runId: event.runId } : {}),
        type: event.type,
        data: event.data,
      });
      return;
    }
    hub.publishEphemeral({
      ts: event.ts,
      sessionId: event.sessionId,
      runId: event.runId,
      type: event.type,
      ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      data: event.data,
    });
  }

  const agents = createRuntimeAgentCache<SessionRuntime>((sessionId) => {
    const session = sessionService.getSession(sessionId);
    if (session === undefined) {
      throw new ApiError(404, 'session_not_found', `会话不存在：${sessionId}`);
    }
    if (session.workspaceId === undefined) {
      throw new ApiError(409, 'workspace_required', '会话未绑定工作区，无法运行');
    }
    const workspaceRecord = workspaces.get(session.workspaceId);
    if (workspaceRecord === undefined) {
      throw new ApiError(409, 'workspace_missing', '会话绑定的工作区已不存在，请重新选择工作区');
    }
    let workspace: Workspace;
    try {
      workspace = createWorkspace({
        root: workspaceRecord.pathReal || workspaceRecord.path,
        dataDir,
        appHome,
      });
    } catch (error) {
      throw new ApiError(
        409,
        'workspace_unavailable',
        `工作区不可用：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const runtime = createRuntimeSessionAgent({
      sessionId,
      storage,
      context,
      config,
      workspace,
      dataDir,
      env,
      llm: (target) => llmForSession(target),
      memory,
      projectId: session.workspaceId,
      createPermission: createPermissionFor,
      environment: {
        os: `${process.platform} ${process.arch}`,
        platform: process.platform,
        cwd: workspace.root,
        workspaceRoot: workspace.root,
        ...(env.SHELL !== undefined ? { shell: env.SHELL } : {}),
      },
      eventSink: publishAgentEvent,
      onDiagnostic: (diagnostic) => {
        logger.error(
          `会话 ${diagnostic.sessionId} run ${diagnostic.runId} 终态持久化失败（${diagnostic.code}）：${diagnostic.message}`,
          diagnostic.cause,
        );
      },
      clock: storage.database.clock,
    });
    return { agent: runtime.agent, permission: runtime.permission, workspace };
  });

  function publishNewEvents(sessionId: string, afterSeq: number): void {
    for (const record of readModel.listEvents(sessionId, { afterSeq })) {
      hub.publishDurable(envelopeFromRecord(record));
    }
  }

  async function close(): Promise<void> {
    clearInterval(memoryExpiryTimer);
    for (const runtime of agents.values()) {
      try {
        runtime.agent.cancel('服务关闭');
      } catch {
        // Ignore shutdown cancellation failures.
      }
    }
    agents.clear();
    await core.close();
  }

  return {
    options,
    core,
    config,
    workspaces,
    readModel,
    context,
    sessionService,
    memory,
    reviewRunner,
    hub,
    token: options.token ?? randomBytes(32).toString('hex'),
    appHome,
    dataDir,
    env,
    heartbeatMs: options.heartbeatMs ?? 15_000,
    ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    logger,
    defaultCwd: options.defaultCwd ?? process.cwd(),
    llmForSession,
    ensureModelAvailable,
    defaultModelRef,
    getOrCreateAgent(sessionId) {
      return agents.getOrCreate(sessionId);
    },
    getAgent(sessionId) {
      return agents.get(sessionId);
    },
    removeAgent(sessionId) {
      agents.remove(sessionId);
    },
    isSessionDeleting(sessionId) {
      return deletingSessions.has(sessionId);
    },
    markSessionDeleting(sessionId) {
      deletingSessions.add(sessionId);
    },
    unmarkSessionDeleting(sessionId) {
      deletingSessions.delete(sessionId);
    },
    publishNewEvents,
    close,
  };
}

export function envelopeFromRecord(record: {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: DurableEventType;
  data: unknown;
}): EventEnvelope {
  return {
    seq: record.seq,
    ts: record.ts,
    sessionId: record.sessionId,
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    type: record.type,
    data: record.data,
  };
}
