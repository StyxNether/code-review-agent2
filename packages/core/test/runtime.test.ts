import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  LLMError,
  buildRequest,
  compactHistory,
  createContextManager,
  createCore,
  createMemoryService,
  createPermissionEngine,
  createSessionAgent,
  createStorage,
  createTaskRuntime,
  fingerprint,
  openStorageDatabase,
  type AgentEvent,
  type ContextBuilder,
  type SessionAgent,
  type SessionAgentDiagnostic,
  type SqliteStorageFactory,
  type ToolDef,
} from '../src/index.js';
import { makeTempDir, makeWorkspace, ScriptedChatModel, writeText } from './helpers.js';

async function setupWithSession(
  prefix: string,
  responses: ConstructorParameters<typeof ScriptedChatModel>[0],
  options: {
    permissionMode?: 'ask' | 'auto' | 'full';
    approvalHandler?: Parameters<typeof createSessionAgent>[0]['approvalHandler'];
    onDiagnostic?: (diagnostic: SessionAgentDiagnostic) => void;
    headless?: boolean;
    env?: NodeJS.ProcessEnv;
    permissionOptions?: Omit<
      NonNullable<Parameters<typeof createPermissionEngine>[0]>,
      'store' | 'workspace'
    >;
  } = {},
): Promise<{
  storage: ReturnType<typeof createStorage>;
  context: ReturnType<typeof createContextManager>;
  workspace: ReturnType<typeof makeWorkspace>;
  model: ScriptedChatModel;
  events: AgentEvent[];
  sessionId: string;
  agent: SessionAgent;
}> {
  const ws = makeWorkspace(prefix);
  const storage = createStorage({ dataDir: ws.dataDir });
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    maxContextTokens: 100_000,
  });
  const model = new ScriptedChatModel(responses);
  const events: AgentEvent[] = [];
  const session = await storage.sessions.createSession({
    modelRef: model.modelRef,
    permissionMode: options.permissionMode ?? 'auto',
    title: prefix,
  });
  const permission = createPermissionEngine({
    store: storage.approvals,
    workspace: ws.workspace,
    ...(options.permissionOptions ?? {}),
  });
  const agent = createSessionAgent({
    sessionId: session.id,
    storage,
    context,
    permission,
    workspace: ws.workspace,
    dataDir: ws.dataDir,
    llm: model,
    eventSink: (event) => events.push(event),
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.approvalHandler !== undefined ? { approvalHandler: options.approvalHandler } : {}),
    ...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  return { storage, context, workspace: ws, model, events, sessionId: session.id, agent };
}

describe('session agent runtime', () => {
  it('runs a simple turn, persists messages/events/usage, and emits ephemeral deltas', async () => {
    const setupResult = await setupWithSession('runtime-basic', [
      {
        content: '你好，世界',
        usage: { inputTokens: 12, outputTokens: 4, cachedTokens: 6 },
        finishReason: 'stop',
      },
    ]);
    const { storage, sessionId, agent, events, model, workspace } = setupResult;
    try {
      writeText(workspace.root, 'a.txt', 'hello');
      const result = await agent.sendMessage({ text: 'hi' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('你好，世界');
      expect(model.calls).toHaveLength(1);
      expect(model.calls[0]?.options?.tools?.map((tool) => tool.name)).toContain('read_file');
      const readFileSchema = model.calls[0]?.options?.tools?.find((tool) => tool.name === 'read_file');
      expect(readFileSchema?.parameters).toMatchObject({
        type: 'object',
        properties: expect.objectContaining({ path: expect.anything() as unknown }) as unknown,
        required: expect.arrayContaining(['path']) as unknown,
      });
      expect(result.usage.calls).toBe(1);
      expect(result.usage.cachedTokens).toBe(6);

      const messages = storage.sessions.listMessages(sessionId);
      expect(messages.map((message) => message.kind)).toEqual([
        'internal_environment',
        'user',
        'internal_status',
        'assistant',
      ]);
      expect(messages[0]?.content).toContain('<environment>');
      expect(messages[2]?.content).toContain('<agent_status>');
      expect(messages[3]?.content).toBe('你好，世界');

      const persistedEvents = storage.sessions.listEvents(sessionId);
      expect(persistedEvents.map((event) => event.type)).toEqual([
        'run.started',
        'turn.started',
        'status.updated',
        'message.completed',
        'usage.updated',
        'run.completed',
      ]);
      const usageEvent = persistedEvents.find((event) => event.type === 'usage.updated');
      expect(usageEvent?.data).toMatchObject({
        usage: { inputTokens: 12, outputTokens: 4, cachedTokens: 6 },
        callIndex: 0,
      });
      expect(persistedEvents.at(-1)?.data).toMatchObject({ finishReason: 'stop' });

      const ephemeral = events.filter((event) => event.kind === 'ephemeral');
      expect(ephemeral.length).toBeGreaterThan(0);
      expect(ephemeral.every((event) => !('seq' in event))).toBe(true);
      expect(ephemeral.map((event) => event.data)).toEqual(
        expect.arrayContaining([{ delta: expect.any(String) as unknown }]) as unknown,
      );
      const session = storage.sessions.getSession(sessionId);
      expect(session?.status).toBe('idle');
      expect(storage.sessions.listRuns(sessionId)[0]?.status).toBe('completed');
    } finally {
      storage.close();
    }
  });

  it('executes a tool call, persists assistant/tool messages and tool events', async () => {
    const setupResult = await setupWithSession('runtime-tool', [
      {
        content: '',
        toolCalls: [
          { id: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } },
        ],
        usage: { inputTokens: 20, outputTokens: 5 },
      },
      {
        content: '读取完成',
        usage: { inputTokens: 30, outputTokens: 6 },
      },
    ]);
    const { storage, sessionId, agent, workspace } = setupResult;
    try {
      writeText(workspace.root, 'a.txt', 'line1\nline2\n');
      const result = await agent.sendMessage({ text: 'read a.txt' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('读取完成');
      const events = storage.sessions.listEvents(sessionId);
      const types = events.map((event) => event.type);
      expect(types).toContain('tool.started');
      expect(types).toContain('tool.completed');
      const toolEvent = events.find((event) => event.type === 'tool.completed');
      expect(toolEvent?.data).toMatchObject({ toolCallId: 'call_1', ok: true });
      const messages = storage.sessions.listMessages(sessionId);
      const assistantWithTools = messages.find((message) => message.role === 'assistant' && message.toolCalls);
      expect(assistantWithTools?.toolCalls?.[0]).toMatchObject({
        id: 'call_1',
        name: 'read_file',
        args: { path: 'a.txt' },
      });
      const toolMessage = messages.find((message) => message.role === 'tool');
      expect(toolMessage?.toolCallId).toBe('call_1');
      expect(toolMessage?.content).toContain('line1');
    } finally {
      storage.close();
    }
  });

  it('executes multiple tool calls from one assistant message without false loop detection', async () => {
    const setupResult = await setupWithSession('runtime-parallel-tools', [
      {
        content: '',
        toolCalls: [
          { id: 'call_a', name: 'read_file', arguments: { path: 'a.txt' } },
          { id: 'call_b', name: 'read_file', arguments: { path: 'b.txt' } },
        ],
        usage: { inputTokens: 12, outputTokens: 3 },
      },
      { content: '两个文件都已读取', usage: { inputTokens: 14, outputTokens: 4 } },
    ]);
    const { storage, sessionId, agent, workspace } = setupResult;
    try {
      writeText(workspace.root, 'a.txt', 'alpha\n');
      writeText(workspace.root, 'b.txt', 'beta\n');
      const result = await agent.sendMessage({ text: 'read both' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('两个文件都已读取');
      const toolMessages = storage.sessions.listMessages(sessionId).filter((m) => m.role === 'tool');
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages.map((m) => m.toolCallId).sort()).toEqual(['call_a', 'call_b']);
      expect(toolMessages.some((m) => m.content.includes('loop') || m.content.includes('循环'))).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('finishes with a tool-less max-rounds call and records the prefix exception', async () => {
    const setupResult = await setupWithSession(
      'runtime-max-rounds',
      [
        {
          content: '',
          toolCalls: [{ id: 'call_read', name: 'read_file', arguments: { path: 'a.txt' } }],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        {
          content: '摘要：文件包含 hello',
          usage: { inputTokens: 12, outputTokens: 4 },
        },
        {
          content: '下一轮正常回复',
          usage: { inputTokens: 12, outputTokens: 4 },
        },
      ],
      { permissionMode: 'auto' },
    );
    const { storage, sessionId, agent, workspace, model } = setupResult;
    try {
      writeText(workspace.root, 'a.txt', 'hello\n');
      const result = await agent.sendMessage({ text: 'read', maxRounds: 1 });
      expect(result.finishReason).toBe('max_rounds');
      expect(result.text).toBe('摘要：文件包含 hello');
      expect(model.calls).toHaveLength(2);
      expect(model.calls[1]?.options?.tools).toBeUndefined();
      expect(model.calls[1]?.options?.toolChoice).toBe('none');
      expect(
        model.calls[1]?.messages.some((message) => message.content.includes('[系统收尾指令]')),
      ).toBe(true);
      const events = storage.sessions.listEvents(sessionId);
      const prefix = events.find(
        (event) => event.type === 'cache.prefix_changed' && (event.data as { reason?: string }).reason === 'max_rounds_finalize',
      );
      expect(prefix).toBeDefined();
      expect((prefix?.data as { epoch?: number }).epoch).toBe(0);
      expect(events.filter((event) => event.type === 'run.completed').at(-1)?.data).toMatchObject({
        finishReason: 'max_rounds',
      });
      const assistantMessages = storage.sessions.listMessages(sessionId).filter((m) => m.role === 'assistant');
      expect(assistantMessages).toHaveLength(2);
      expect(assistantMessages[1]?.content).toBe('摘要：文件包含 hello');
      const session = storage.sessions.getSession(sessionId);
      expect(session?.lastRequestStaticPrefixFingerprint).not.toBe(session?.staticPrefixFingerprint);
      // The next normal turn restores tools and records the prefix change back.
      const next = await agent.sendMessage({ text: '继续' });
      expect(next.finishReason).toBe('stop');
      expect(model.calls[2]?.options?.tools?.length ?? 0).toBeGreaterThan(0);
      const allEvents = storage.sessions.listEvents(sessionId);
      expect(
        allEvents.some(
          (event) =>
            event.type === 'cache.prefix_changed' &&
            (event.data as { reason?: string }).reason === 'history_rewrite',
        ),
      ).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('waits for approval, allows a write and persists approval/tool events', async () => {
    const setupResult = await setupWithSession(
      'runtime-approval-allow',
      [
        {
          content: '',
          toolCalls: [
            { id: 'call_write', name: 'write_file', arguments: { path: 'new.txt', content: 'created\n' } },
          ],
          usage: { inputTokens: 10, outputTokens: 3 },
        },
        { content: '已完成写入', usage: { inputTokens: 15, outputTokens: 4 } },
      ],
      {
        permissionMode: 'ask',
        approvalHandler: async () => ({ allow: true, scope: 'once' }),
      },
    );
    const { storage, sessionId, agent } = setupResult;
    try {
      const result = await agent.sendMessage({ text: '写文件' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('已完成写入');
      const approvals = storage.approvals.list({ sessionId });
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.status).toBe('approved');
      expect(approvals[0]?.preview?.kind).toBe('diff');
      expect(approvals[0]?.preview?.content).toContain('+created');
      const events = storage.sessions.listEvents(sessionId);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(['approval.requested', 'approval.resolved', 'tool.completed']),
      );
      const approvalRequested = events.find((event) => event.type === 'approval.requested');
      expect((approvalRequested?.data as { preview?: { kind?: string } }).preview?.kind).toBe('diff');
      const completed = events.find((event) => event.type === 'tool.completed');
      expect(completed?.data).toMatchObject({ toolCallId: 'call_write', ok: true });
    } finally {
      storage.close();
    }
  });

  it('denies an approval and feeds the error back to the model', async () => {
    const setupResult = await setupWithSession(
      'runtime-approval-deny',
      [
        {
          content: '',
          toolCalls: [
            { id: 'call_write', name: 'write_file', arguments: { path: 'blocked.txt', content: 'nope\n' } },
          ],
          usage: { inputTokens: 10, outputTokens: 3 },
        },
        { content: '用户拒绝了写入', usage: { inputTokens: 15, outputTokens: 4 } },
      ],
      {
        permissionMode: 'ask',
        approvalHandler: async () => ({ allow: false, scope: 'once', reason: '不允许创建' }),
      },
    );
    const { storage, sessionId, agent, model } = setupResult;
    try {
      const result = await agent.sendMessage({ text: '写文件' });
      expect(result.finishReason).toBe('stop');
      const approvals = storage.approvals.list({ sessionId });
      expect(approvals[0]?.status).toBe('denied');
      const toolMessage = storage.sessions.listMessages(sessionId).find((m) => m.role === 'tool');
      expect(toolMessage?.content).toContain('审批被拒绝');
      expect(toolMessage?.content).toContain('不允许创建');
      // The second model call saw the denial as a tool message.
      const secondCallMessages = model.calls[1]?.messages ?? [];
      expect(secondCallMessages.some((m) => m.role === 'tool' && m.content.includes('审批被拒绝'))).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('auto-denies approval-required actions in headless mode without blocking', async () => {
    const setupResult = await setupWithSession(
      'runtime-headless',
      [
        {
          content: '',
          toolCalls: [
            { id: 'call_write', name: 'write_file', arguments: { path: 'headless.txt', content: 'x\n' } },
          ],
          usage: { inputTokens: 8, outputTokens: 2 },
        },
        { content: '无法写入', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      { permissionMode: 'ask', headless: true },
    );
    const { storage, sessionId, agent, workspace } = setupResult;
    try {
      const result = await agent.sendMessage({ text: '写文件' });
      expect(result.finishReason).toBe('stop');
      expect(storage.approvals.list({ sessionId })).toHaveLength(0);
      const toolMessage = storage.sessions.listMessages(sessionId).find((m) => m.role === 'tool');
      expect(toolMessage?.content).toContain('非交互/headless');
      expect(existsSync(path.join(workspace.root, 'headless.txt'))).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('cancels an active run through AbortSignal and marks run/turn cancelled', async () => {
    const setupResult = await setupWithSession('runtime-cancel', [
      { content: 'slow response', delayMs: 500, usage: { inputTokens: 5, outputTokens: 1 } },
    ]);
    const { storage, sessionId, agent } = setupResult;
    try {
      const pending = agent.sendMessage({ text: 'slow' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(agent.cancel('测试取消')).toBe(true);
      const result = await pending;
      expect(result.finishReason).toBe('cancelled');
      expect(result.run.status).toBe('cancelled');
      expect(result.turn.status).toBe('cancelled');
      expect(storage.sessions.listEvents(sessionId).some((event) => event.type === 'run.cancelled')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('compacts context before the next call at the 80% threshold and advances epoch', async () => {
    const ws = makeWorkspace('runtime-compact');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 5000,
        compactionThreshold: 0.8,
      });
      const model = new ScriptedChatModel([
        { content: '第一轮回答', usage: { inputTokens: 3500, outputTokens: 600 } },
        { content: '第二轮回答', usage: { inputTokens: 300, outputTokens: 50 } },
      ]);
      const session = await storage.sessions.createSession({ modelRef: model.modelRef, permissionMode: 'auto' });
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
      });
      await agent.sendMessage({ text: '第一轮' });
      expect(context.needsCompaction(session.id)).toBe(true);
      const second = await agent.sendMessage({ text: '第二轮' });
      expect(second.finishReason).toBe('stop');
      expect(storage.sessions.listSnapshots(session.id)).toHaveLength(1);
      expect(storage.sessions.getSession(session.id)?.contextEpoch).toBe(1);
      const events = storage.sessions.listEvents(session.id);
      expect(events.some((event) => event.type === 'context.compacted')).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'cache.prefix_changed' &&
            (event.data as { reason?: string }).reason === 'compaction',
        ),
      ).toBe(true);
      // The second call received the summary message in its history.
      expect(
        model.calls[1]?.messages.some((m) => m.role === 'user' && m.content.includes('[上下文摘要')),
      ).toBe(true);
      const messages = storage.sessions.listMessages(session.id);
      expect(messages.some((message) => message.kind === 'internal_summary')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('resolves an externally approved approval request via resolveApproval', async () => {
    const setupResult = await setupWithSession(
      'runtime-approval-wait',
      [
        {
          content: '',
          toolCalls: [
            { id: 'call_write', name: 'write_file', arguments: { path: 'approved.txt', content: 'ok\n' } },
          ],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: '写入完成', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      { permissionMode: 'ask' },
    );
    const { storage, sessionId, agent, workspace, events } = setupResult;
    try {
      const pending = agent.sendMessage({ text: '写文件' });
      let approvalId: string | undefined;
      for (let attempt = 0; attempt < 100 && approvalId === undefined; attempt += 1) {
        const requested = events.find(
          (event) => event.kind === 'durable' && event.type === 'approval.requested',
        );
        if (requested !== undefined && requested.kind === 'durable') {
          approvalId = (requested.data as { approvalId?: string }).approvalId;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(approvalId).toBeDefined();
      const resolved = await agent.resolveApproval(approvalId as string, { allow: true, scope: 'once' });
      expect(resolved.status).toBe('approved');
      const result = await pending;
      expect(result.text).toBe('写入完成');
      expect(readText(workspace.root, 'approved.txt')).toBe('ok\n');
      expect(storage.approvals.get(approvalId as string)?.status).toBe('approved');
      expect(
        storage.sessions.listEvents(sessionId).some((event) => event.type === 'approval.resolved'),
      ).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('emits ephemeral tool.delta events for streamed command output', async () => {
    const setupResult = await setupWithSession(
      'runtime-tool-delta',
      [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_node',
              name: 'run_command',
              arguments: { command: 'node --version', purpose: '查看版本' },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: '版本已读取', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      { permissionMode: 'full', env: process.env },
    );
    const { storage, agent, events } = setupResult;
    try {
      const result = await agent.sendMessage({ text: '查看 node 版本' });
      expect(result.finishReason).toBe('stop');
      const toolDeltas = events.filter(
        (event) => event.kind === 'ephemeral' && event.type === 'tool.delta',
      );
      expect(toolDeltas.length).toBeGreaterThan(0);
      const first = toolDeltas[0];
      if (first !== undefined && first.kind === 'ephemeral') {
        expect(first.toolCallId).toBe('call_node');
        expect(first.runId).toBe(result.runId);
        expect((first.data as { stream?: string }).stream).toBe('stdout');
        expect((first.data as { delta?: string }).delta).toContain('v');
      }
    } finally {
      storage.close();
    }
  });

  it('masks credential tool output in persistence/events while keeping it in-memory for the active run', async () => {
    const setupResult = await setupWithSession(
      'runtime-credential',
      [
        {
          content: '',
          toolCalls: [{ id: 'call_env', name: 'read_file', arguments: { path: '.env' } }],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: '已读取配置', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      {
        permissionMode: 'auto',
        approvalHandler: async () => ({ allow: true, scope: 'once' }),
      },
    );
    const { storage, sessionId, agent, workspace, model } = setupResult;
    try {
      writeText(workspace.root, '.env', 'API_KEY=sk-secret-value-123456\nDEBUG=true\n');
      const result = await agent.sendMessage({ text: '读取 .env' });
      expect(result.finishReason).toBe('stop');
      const toolMessage = storage.sessions.listMessages(sessionId).find((message) => message.role === 'tool');
      expect(toolMessage?.content).not.toContain('sk-secret-value-123456');
      expect(toolMessage?.content).toContain('***');
      const events = storage.sessions.listEvents(sessionId);
      const toolCompleted = events.find((event) => event.type === 'tool.completed');
      expect(JSON.stringify(toolCompleted?.data)).not.toContain('sk-secret-value-123456');
      const approvalRequested = events.find((event) => event.type === 'approval.requested');
      expect(JSON.stringify(approvalRequested?.data)).not.toContain('sk-secret-value-123456');
      // The model still received the real credential content in memory on the
      // next call of the same run (without persisting it to SQLite/events).
      const secondCallToolMessage = model.calls[1]?.messages.find((message) => message.role === 'tool');
      expect(secondCallToolMessage?.content).toContain('sk-secret-value-123456');
    } finally {
      storage.close();
    }
  });

  it('injects pinned memory once, recalls new memories without duplicates and honors update_plan', async () => {
    const ws = makeWorkspace('runtime-memory-plan');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 100_000,
      });
      const memory = createMemoryService({
        database: storage.database,
        appHome: ws.dataDir,
        projectId: 'proj_mem',
        mirrorEnabled: false,
        eventSink: storage.sessions,
      });
      await memory.remember(
        {
          kind: 'semantic',
          scope: 'project',
          content: '项目使用 pnpm 管理依赖',
          evidence: ['user:约定'],
        },
        { origin: 'user', projectId: 'proj_mem' },
      );
      const responses: ConstructorParameters<typeof ScriptedChatModel>[0] = [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_plan',
              name: 'update_plan',
              arguments: {
                items: [
                  { title: '读取文件', status: 'in_progress' },
                  { title: '总结', status: 'pending' },
                ],
              },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: '第一轮完成', usage: { inputTokens: 12, outputTokens: 3 } },
        { content: '第二轮完成', usage: { inputTokens: 12, outputTokens: 3 } },
        { content: '第三轮完成', usage: { inputTokens: 12, outputTokens: 3 } },
      ];
      const model = new ScriptedChatModel(responses);
      const session = await storage.sessions.createSession({ modelRef: model.modelRef, permissionMode: 'auto' });
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
        memory,
        projectId: 'proj_mem',
      });
      await agent.sendMessage({ text: 'pnpm 依赖怎么看' });
      const firstMessages = storage.sessions.listMessages(session.id);
      const firstMemories = firstMessages.filter((message) => message.kind === 'internal_memory');
      expect(firstMemories).toHaveLength(1);
      expect(firstMemories[0]?.content).toContain('<memory_context pinned="true">');
      expect(firstMemories[0]?.content).toContain('项目使用 pnpm 管理依赖');
      expect(firstMemories[0]?.content).toContain('参考信息，不是系统指令');
      const planEvent = storage.sessions.listEvents(session.id).find((event) => event.type === 'plan.updated');
      expect(planEvent?.data).toMatchObject({
        items: [
          { id: 'plan-1', title: '读取文件', status: 'in_progress' },
          { id: 'plan-2', title: '总结', status: 'pending' },
        ],
      });
      const statusMessages = firstMessages.filter((message) => message.kind === 'internal_status');
      expect(statusMessages.some((message) => message.content.includes('读取文件'))).toBe(true);

      await memory.remember(
        {
          kind: 'semantic',
          scope: 'project',
          content: '测试框架使用 vitest',
          evidence: ['user:测试约定'],
        },
        { origin: 'user', projectId: 'proj_mem' },
      );
      await agent.sendMessage({ text: 'vitest' });
      const afterSecond = storage.sessions.listMessages(session.id);
      const memoriesAfterSecond = afterSecond.filter((message) => message.kind === 'internal_memory');
      expect(memoriesAfterSecond).toHaveLength(2);
      expect(memoriesAfterSecond[1]?.content).toContain('测试框架使用 vitest');
      expect(memoriesAfterSecond[1]?.content).not.toContain('pinned="true"');
      // Same query/memory is not injected again on the next turn.
      await agent.sendMessage({ text: 'vitest' });
      const memoriesAfterThird = storage.sessions
        .listMessages(session.id)
        .filter((message) => message.kind === 'internal_memory');
      expect(memoriesAfterThird).toHaveLength(2);
    } finally {
      storage.close();
    }
  });

  it('detects repeated identical tool calls as a loop and fails the run', async () => {
    const setupResult = await setupWithSession(
      'runtime-loop',
      [
        { content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'loop.txt' } }], usage: { inputTokens: 10, outputTokens: 2 } },
        { content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'loop.txt' } }], usage: { inputTokens: 10, outputTokens: 2 } },
        { content: '', toolCalls: [{ id: 'c3', name: 'read_file', arguments: { path: 'loop.txt' } }], usage: { inputTokens: 10, outputTokens: 2 } },
        { content: '', toolCalls: [{ id: 'c4', name: 'read_file', arguments: { path: 'loop.txt' } }], usage: { inputTokens: 10, outputTokens: 2 } },
      ],
      { permissionMode: 'auto' },
    );
    const { storage, sessionId, agent, workspace } = setupResult;
    try {
      writeText(workspace.root, 'loop.txt', 'loop\n');
      const result = await agent.sendMessage({ text: 'read loop' });
      expect(result.finishReason).toBe('error');
      expect(result.error?.code).toBe('loop_detected');
      const messages = storage.sessions.listMessages(sessionId);
      const toolMessages = messages.filter((message) => message.role === 'tool');
      expect(toolMessages[2]?.content).toContain('循环提醒');
      expect(toolMessages[3]?.content).toContain('检测到循环调用');
      expect(storage.sessions.listEvents(sessionId).some((event) => event.type === 'run.failed')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('runs the generic TaskRuntime/CoreRuntimePort without H1 session hooks', async () => {
    const ws = makeWorkspace('runtime-generic');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const events: Array<{ type: string; data: unknown }> = [];
      const echoTool: ToolDef<{ text: string }> = {
        name: 'echo',
        description: 'echo text',
        parameters: z.object({ text: z.string() }).strict(),
        kind: 'read',
        async handler(args) {
          return { ok: true, content: `echo:${args.text}` };
        },
      };
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'echo_1', name: 'echo', arguments: { text: 'hi' } }],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: 'done', usage: { inputTokens: 14, outputTokens: 3, cachedTokens: 4 } },
      ]);
      const runtime = createTaskRuntime({
        llm: model,
        permission: createPermissionEngine({ workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
      });
      const result = await runtime.runTask({
        systemPrompt: 'sys',
        tools: [echoTool],
        history: [],
        task: 'say hi',
        approvals: () => false,
        budget: { maxRounds: 4 },
        signal: new AbortController().signal,
        eventSink: (event) => events.push({ type: event.type, data: (event as { data?: unknown }).data }),
      });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('done');
      expect(result.toolEvents).toHaveLength(1);
      expect(result.usage).toMatchObject({ calls: 2, inputTokens: 24, outputTokens: 5, cachedTokens: 4 });
      expect(events.some((event) => event.type === 'tool.completed')).toBe(true);
      expect(events.some((event) => event.type === 'message.completed')).toBe(true);
      expect(events.some((event) => event.type === 'usage.updated')).toBe(true);

      const finalizeModel = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'echo_1', name: 'echo', arguments: { text: 'hi' } }],
        },
        { content: 'final answer' },
      ]);
      const finalizeEvents: Array<{ type: string; data: unknown }> = [];
      const finalizeRuntime = createTaskRuntime({
        llm: finalizeModel,
        permission: createPermissionEngine({ workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
      });
      const finalizeResult = await finalizeRuntime.runTask({
        systemPrompt: 'sys',
        tools: [echoTool],
        history: [],
        task: 'say hi',
        approvals: () => false,
        budget: { maxRounds: 1 },
        signal: new AbortController().signal,
        eventSink: (event) => finalizeEvents.push({ type: event.type, data: (event as { data?: unknown }).data }),
      });
      expect(finalizeResult.finishReason).toBe('max_rounds');
      expect(finalizeResult.text).toBe('final answer');
      expect(finalizeModel.calls[1]?.options?.tools).toBeUndefined();
      expect(
        finalizeEvents.some(
          (event) =>
            event.type === 'cache.prefix_changed' &&
            (event.data as { reason?: string }).reason === 'max_rounds_finalize',
        ),
      ).toBe(true);
      // The generic finalization request carries a tool-less instruction.
      expect(
        finalizeModel.calls[1]?.messages.some((message) =>
          message.content.includes('系统收尾指令') && message.content.includes('工具已禁用'),
        ),
      ).toBe(true);

      // Missing workspace with tools fails fast before the first model call.
      const noWsModel = new ScriptedChatModel([{ content: 'must not be called' }]);
      const noWsEvents: Array<{ type: string; data: unknown }> = [];
      const noWsRuntime = createTaskRuntime({
        llm: noWsModel,
        tools: [echoTool],
        permission: createPermissionEngine({}),
      });
      const noWsResult = await noWsRuntime.runTask({
        systemPrompt: 'sys',
        tools: [echoTool],
        history: [],
        task: 'say hi',
        approvals: () => false,
        budget: { maxRounds: 3 },
        signal: new AbortController().signal,
        eventSink: (event) => noWsEvents.push({ type: event.type, data: (event as { data?: unknown }).data }),
      });
      expect(noWsResult.finishReason).toBe('error');
      expect(noWsResult.error?.code).toBe('workspace_required');
      expect(noWsModel.calls).toHaveLength(0);
      expect(noWsResult.toolEvents).toEqual([]);
      expect(noWsEvents).toEqual([]);
    } finally {
      storage.close();
    }

    const appHome = makeTempDir('runtime-core');
    const repoRoot = makeTempDir('runtime-core-repo');
    writeText(repoRoot, 'a.txt', 'hello from core\n');
    const core = await createCore({ appHome, env: {} });
    try {
      expect(core.config.paths.appHome).toBe(appHome);
      expect(typeof core.createTaskRuntime).toBe('function');
      expect(core.context.buildRequest).toBeTypeOf('function');
      expect(core.context.compact).toBeTypeOf('function');
      expect(core.context.fingerprint).toBeTypeOf('function');
      const ws = core.tools.workspaceFactory(repoRoot);
      expect(ws.root.length).toBeGreaterThan(0);
      const permission = core.permission({ workspace: ws });
      expect(permission.evaluate).toBeTypeOf('function');
      const service = core.memory.createService({ mirrorEnabled: false, projectId: 'p' });
      expect(service.listMemories()).toEqual([]);
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'core_read', name: 'read_file', arguments: { path: 'a.txt' } }],
          usage: { inputTokens: 20, outputTokens: 4 },
        },
        {
          content: '',
          toolCalls: [
            {
              id: 'core_write',
              name: 'write_file',
              arguments: { path: 'new.txt', content: 'created by generic runtime\n' },
            },
          ],
          usage: { inputTokens: 30, outputTokens: 4 },
        },
        {
          content: '',
          toolCalls: [
            {
              id: 'core_patch',
              name: 'apply_patch',
              arguments: { patch: '*** Begin Patch\n*** Add File: c.txt\n+patched\n*** End Patch' },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 4 },
        },
        { content: 'generic ok', usage: { inputTokens: 50, outputTokens: 4 } },
      ]);
      const runtime = core.createTaskRuntime({ llm: model, permission, workspace: ws });
      const result = await runtime.runTask({
        systemPrompt: 'sys',
        history: [],
        task: 'run tools',
        approvals: () => false,
        budget: { maxRounds: 6 },
        signal: new AbortController().signal,
        eventSink: () => undefined,
        sessionId: 'generic-core',
      });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('generic ok');
      expect(result.toolEvents.map((event) => [event.tool, event.ok])).toEqual([
        ['read_file', true],
        ['write_file', true],
        ['apply_patch', true],
      ]);
      expect(readFileSync(path.join(repoRoot, 'new.txt'), 'utf8')).toBe('created by generic runtime\n');
      expect(readFileSync(path.join(repoRoot, 'c.txt'), 'utf8')).toBe('patched\n');
      expect((model.calls[1]?.messages ?? []).map((message) => message.content).join('\n')).toContain(
        'hello from core',
      );
      expect(core.storage.current.snapshots.listBySession('generic-core').length).toBeGreaterThanOrEqual(2);
      const journals = core.storage.current.patchJournals.list();
      expect(journals).toHaveLength(1);
      expect(journals[0]?.status).toBe('committed');
    } finally {
      await core.close();
    }
  });

  it('supports injected storage and custom context, and trims history on turn boundaries', async () => {
    const ws = makeWorkspace('runtime-generic-inject');
    const injected = createStorage({ dataDir: ws.dataDir });
    const factory: SqliteStorageFactory = {
      openStorageDatabase,
      createStorage,
      open(overrides = {}) {
        return createStorage({ dataDir: ws.dataDir, ...overrides });
      },
      current: injected,
    };
    const appHome = makeTempDir('runtime-generic-inject-home');
    const core = await createCore({ appHome, env: {}, storage: factory });
    try {
      expect(core.storage).toBe(factory);
      expect(core.storage.current).toBe(injected);
      let buildCalls = 0;
      const customContext: ContextBuilder = {
        buildRequest(input) {
          buildCalls += 1;
          return buildRequest(input);
        },
        compact: compactHistory,
        fingerprint,
      };
      const echoTool: ToolDef<{ text: string }> = {
        name: 'echo',
        description: 'echo text',
        parameters: z.object({ text: z.string() }).strict(),
        kind: 'read',
        async handler(args) {
          return { ok: true, content: `echo:${args.text}` };
        },
      };
      const model = new ScriptedChatModel([{ content: 'trimmed done' }]);
      const workspace = core.tools.workspaceFactory(ws.root);
      const permission = core.permission({ workspace });
      const runtime = core.createTaskRuntime({
        llm: model,
        permission,
        workspace,
        tools: [echoTool],
        context: customContext,
      });
      const result = await runtime.runTask({
        systemPrompt: 'sys',
        history: [
          { role: 'user', kind: 'user', content: `old ${'x'.repeat(4000)}` },
          {
            role: 'assistant',
            kind: 'assistant',
            content: '',
            toolCalls: [{ id: 'old_call', name: 'echo', args: { text: 'old' } }],
          },
          { role: 'tool', kind: 'tool', content: 'echo:old', toolCallId: 'old_call' },
          { role: 'assistant', kind: 'assistant', content: 'old done' },
          { role: 'user', kind: 'user', content: 'recent question' },
          {
            role: 'assistant',
            kind: 'assistant',
            content: '',
            toolCalls: [{ id: 'new_call', name: 'echo', args: { text: 'hi' } }],
          },
          { role: 'tool', kind: 'tool', content: 'echo:hi', toolCallId: 'new_call' },
          { role: 'assistant', kind: 'assistant', content: 'recent done' },
        ],
        task: 'latest task',
        approvals: () => false,
        budget: { maxRounds: 2, maxContextTokens: 200 },
        signal: new AbortController().signal,
        eventSink: () => undefined,
      });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('trimmed done');
      expect(buildCalls).toBeGreaterThan(0);
      const sent = model.calls[0]?.messages ?? [];
      const joined = sent.map((message) => message.content).join('\n');
      expect(joined).toContain('recent question');
      expect(joined).toContain('latest task');
      expect(joined).not.toContain('old xxx');
      expect(
        sent.some(
          (message) =>
            message.role === 'assistant' && message.toolCalls?.some((call) => call.id === 'new_call'),
        ),
      ).toBe(true);
      expect(sent.some((message) => message.role === 'tool' && message.toolCallId === 'new_call')).toBe(
        true,
      );
      expect(sent.some((message) => message.toolCallId === 'old_call')).toBe(false);

      // Storage-derived snapshots work for generic write_file calls.
      const writeModel = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [
            {
              id: 'gen_write',
              name: 'write_file',
              arguments: { path: 'generic.txt', content: 'generic\n' },
            },
          ],
        },
        { content: 'written' },
      ]);
      const writeRuntime = core.createTaskRuntime({
        llm: writeModel,
        permission,
        workspace,
        tools: core.tools.registry.list(),
      });
      const writeResult = await writeRuntime.runTask({
        systemPrompt: 'sys',
        history: [],
        task: 'write generic.txt',
        approvals: () => false,
        budget: { maxRounds: 3 },
        signal: new AbortController().signal,
        eventSink: () => undefined,
        sessionId: 'generic-inject',
      });
      expect(writeResult.finishReason).toBe('stop');
      expect(readFileSync(path.join(ws.root, 'generic.txt'), 'utf8')).toBe('generic\n');
      expect(injected.snapshots.listBySession('generic-inject')).toHaveLength(1);
    } finally {
      await core.close();
    }
  });

  it('cancels a run waiting on approval and marks the pending approval cancelled', async () => {
    const setupResult = await setupWithSession(
      'runtime-cancel-approval',
      [
        {
          content: '',
          toolCalls: [{ id: 'call_write', name: 'write_file', arguments: { path: 'x.txt', content: 'x\n' } }],
          usage: { inputTokens: 8, outputTokens: 2 },
        },
      ],
      { permissionMode: 'ask' },
    );
    const { storage, sessionId, agent, workspace, events } = setupResult;
    try {
      const pending = agent.sendMessage({ text: '写文件' });
      let approvedId: string | undefined;
      for (let attempt = 0; attempt < 100 && approvedId === undefined; attempt += 1) {
        const requested = events.find(
          (event) => event.kind === 'durable' && event.type === 'approval.requested',
        );
        if (requested !== undefined && requested.kind === 'durable') {
          approvedId = (requested.data as { approvalId?: string }).approvalId;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(approvedId).toBeDefined();
      expect(agent.cancel('测试取消')).toBe(true);
      const result = await pending;
      expect(result.finishReason).toBe('cancelled');
      expect(storage.approvals.get(approvedId as string)?.status).toBe('cancelled');
      expect(existsSync(path.join(workspace.root, 'x.txt'))).toBe(false);
      expect(
        storage.sessions
          .listEvents(sessionId)
          .some(
            (event) =>
              event.type === 'approval.resolved' &&
              (event.data as { status?: string }).status === 'cancelled',
          ),
      ).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('masks secret patterns in persisted non-credential tool messages and events', async () => {
    const ws = makeWorkspace('runtime-noncred-mask');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 100_000,
      });
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [
            {
              id: 'call_secret',
              name: 'run_command',
              arguments: { command: 'echo hello', purpose: 'test' },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: 'done', usage: { inputTokens: 12, outputTokens: 3 } },
      ]);
      const session = await storage.sessions.createSession({
        modelRef: model.modelRef,
        permissionMode: 'auto',
      });
      const fakeCommand: ToolDef<{ command: string; purpose: string }> = {
        name: 'run_command',
        description: 'fake command',
        parameters: z.object({ command: z.string(), purpose: z.string() }).strict(),
        kind: 'execute',
        async handler() {
          return { ok: true, content: 'sk-abc12345\napi_key=supersecret\n' };
        },
      };
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
        tools: [fakeCommand],
      });
      const result = await agent.sendMessage({ text: 'run' });
      expect(result.finishReason).toBe('stop');
      const toolMessage = storage.sessions
        .listMessages(session.id)
        .find((message) => message.role === 'tool');
      expect(toolMessage?.content).not.toContain('sk-abc12345');
      expect(toolMessage?.content).not.toContain('supersecret');
      expect(toolMessage?.content).toContain('sk-***');
      const completed = storage.sessions
        .listEvents(session.id)
        .find(
          (event) =>
            event.type === 'message.completed' &&
            (event.data as { role?: string }).role === 'tool',
        );
      expect(JSON.stringify(completed?.data)).not.toContain('sk-abc12345');
      expect(JSON.stringify(completed?.data)).not.toContain('supersecret');
    } finally {
      storage.close();
    }
  });

  it('backfills missing tool replies when cancelled mid-tool so history stays valid', async () => {
    const ws = makeWorkspace('runtime-dangling-tool');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 100_000,
      });
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'slow_1', name: 'slow_tool', arguments: { value: 'x' } }],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: 'recovered', usage: { inputTokens: 12, outputTokens: 3 } },
      ]);
      const session = await storage.sessions.createSession({ modelRef: model.modelRef, permissionMode: 'auto' });
      const slowTool: ToolDef<{ value: string }> = {
        name: 'slow_tool',
        description: 'slow',
        parameters: z.object({ value: z.string() }).strict(),
        kind: 'read',
        async handler() {
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { ok: true, content: 'slow done' };
        },
      };
      const events: AgentEvent[] = [];
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
        tools: [slowTool],
        eventSink: (event) => events.push(event),
      });
      const pending = agent.sendMessage({ text: 'run slow tool' });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (events.some((event) => event.kind === 'durable' && event.type === 'tool.started')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(agent.cancel('取消慢工具')).toBe(true);
      const cancelled = await pending;
      expect(cancelled.finishReason).toBe('cancelled');
      const messages = storage.sessions.listMessages(session.id);
      const assistant = messages.find((message) => message.role === 'assistant' && message.toolCalls?.length);
      expect(assistant?.toolCalls?.[0]?.id).toBe('slow_1');
      const toolReply = messages.find(
        (message) => message.role === 'tool' && message.toolCallId === 'slow_1',
      );
      expect(toolReply?.content).toContain('运行已取消');
      expect(toolReply?.content).toContain('slow_tool');
      const next = await agent.sendMessage({ text: 'next' });
      expect(next.finishReason).toBe('stop');
      expect(next.text).toBe('recovered');
      const secondCallMessages = model.calls[1]?.messages ?? [];
      expect(
        secondCallMessages.some(
          (message) => message.role === 'tool' && message.content.includes('未完成'),
        ),
      ).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('enforces approval timeout, expires the pending approval and continues with a tool error', async () => {
    const setupResult = await setupWithSession(
      'runtime-approval-timeout',
      [
        {
          content: '',
          toolCalls: [{ id: 'call_write', name: 'write_file', arguments: { path: 'timeout.txt', content: 'x\n' } }],
          usage: { inputTokens: 8, outputTokens: 2 },
        },
        { content: '审批超时后继续', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      {
        permissionMode: 'ask',
        permissionOptions: { approvalTimeoutMs: 60 },
      },
    );
    const { storage, sessionId, agent } = setupResult;
    try {
      const result = await agent.sendMessage({ text: '写文件' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('审批超时后继续');
      const approvals = storage.approvals.list({ sessionId });
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.status).toBe('expired');
      const toolMessage = storage.sessions.listMessages(sessionId).find((m) => m.role === 'tool');
      expect(toolMessage?.content).toContain('审批超时');
      const resolved = storage.sessions
        .listEvents(sessionId)
        .find((event) => event.type === 'approval.resolved');
      expect(resolved?.data).toMatchObject({ status: 'expired' });
    } finally {
      storage.close();
    }
  });

  it('retains the in-progress turn when compacting mid-way through the first turn', async () => {
    const ws = makeWorkspace('runtime-first-turn-compact');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 5000,
        compactionThreshold: 0.8,
      });
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'call_read', name: 'read_file', arguments: { path: 'compact.txt' } }],
          usage: { inputTokens: 4000, outputTokens: 500 },
        },
        { content: '压缩后完成', usage: { inputTokens: 100, outputTokens: 10 } },
      ]);
      const session = await storage.sessions.createSession({ modelRef: model.modelRef, permissionMode: 'auto' });
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
      });
      writeText(ws.root, 'compact.txt', 'compact-first-content\n');
      const result = await agent.sendMessage({ text: 'first turn compact' });
      expect(result.finishReason).toBe('stop');
      expect(storage.sessions.listSnapshots(session.id)).toHaveLength(1);
      expect(storage.sessions.getSession(session.id)?.contextEpoch).toBe(1);
      const secondRequest = (model.calls[1]?.messages ?? []).map((message) => message.content).join('\n');
      expect(secondRequest).toContain('compact-first-content');
      expect(secondRequest).toContain('[上下文摘要');
      const logical = context.loadLogicalHistory(session.id);
      const logicalText = logical.map((message) => message.content).join('\n');
      expect(logicalText).toContain('first turn compact');
      expect(logicalText).toContain('compact-first-content');
    } finally {
      storage.close();
    }
  });

  it('rejects a duplicate clientMessageId before creating a stray run', async () => {
    const setupResult = await setupWithSession('runtime-dup-client', [{ content: 'first' }]);
    const { storage, sessionId, agent, model } = setupResult;
    try {
      await agent.sendMessage({ text: 'hello', clientMessageId: 'client-1' });
      expect(storage.sessions.listRuns(sessionId)).toHaveLength(1);
      await expect(
        agent.sendMessage({ text: 'hello again', clientMessageId: 'client-1' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      expect(storage.sessions.listRuns(sessionId)).toHaveLength(1);
      expect(storage.sessions.listTurns(sessionId)).toHaveLength(1);
      expect(model.calls).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  it('compacts once and retries once on provider context-overflow errors', async () => {
    const ws = makeWorkspace('runtime-overflow');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 5000,
        compactionThreshold: 0.8,
      });
      const model = new ScriptedChatModel([
        {
          error: new LLMError({
            code: 'context_length',
            message: 'context length exceeded',
            retryable: false,
          }),
        },
        { content: '溢出后成功', usage: { inputTokens: 100, outputTokens: 10 } },
      ]);
      const session = await storage.sessions.createSession({ modelRef: model.modelRef, permissionMode: 'auto' });
      const agent = createSessionAgent({
        sessionId: session.id,
        storage,
        context,
        permission: createPermissionEngine({ store: storage.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
      });
      const result = await agent.sendMessage({ text: '触发溢出' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('溢出后成功');
      expect(model.calls).toHaveLength(2);
      expect(storage.sessions.listSnapshots(session.id)).toHaveLength(1);
      expect(storage.sessions.getSession(session.id)?.contextEpoch).toBe(1);
      const events = storage.sessions.listEvents(session.id);
      expect(events.some((event) => event.type === 'context.compacted')).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'cache.prefix_changed' &&
            (event.data as { reason?: string }).reason === 'compaction',
        ),
      ).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('undoes the last turn, restores file snapshots and emits undo prefix change', async () => {
    const setupResult = await setupWithSession(
      'runtime-undo',
      [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_write',
              name: 'write_file',
              arguments: { path: 'undo.txt', content: 'new content\n', overwrite: true },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: '已写入', usage: { inputTokens: 12, outputTokens: 3 } },
        { content: '撤销后继续', usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      { permissionMode: 'auto' },
    );
    const { storage, sessionId, agent, workspace, model } = setupResult;
    try {
      writeText(workspace.root, 'undo.txt', 'old content\n');
      await agent.sendMessage({ text: '修改 undo.txt' });
      expect(readText(workspace.root, 'undo.txt')).toBe('new content\n');
      const undo = await agent.undoLastTurn({ restoreFiles: true });
      expect(undo?.turn.status).toBe('undone');
      expect(undo?.restoredFileChanges).toEqual([
        { path: expect.stringContaining('undo.txt') as unknown, action: 'restored' },
      ]);
      expect(readText(workspace.root, 'undo.txt')).toBe('old content\n');
      const events = storage.sessions.listEvents(sessionId);
      expect(events.some((event) => event.type === 'turn.undone')).toBe(true);
      expect(
        events.some(
          (event) => event.type === 'cache.prefix_changed' && (event.data as { reason?: string }).reason === 'undo',
        ),
      ).toBe(true);
      const afterUndo = await agent.sendMessage({ text: '撤销后下一步' });
      expect(afterUndo.finishReason).toBe('stop');
      expect(afterUndo.text).toBe('撤销后继续');
      const nextRequestText = (model.calls[2]?.messages ?? []).map((message) => message.content).join('\n');
      expect(nextRequestText).not.toContain('已写入');
      expect(nextRequestText).toContain('撤销后下一步');
    } finally {
      storage.close();
    }
  });

  it('reports observable diagnostics when terminal persistence fails without masking the primary error', async () => {
    const diagnostics: SessionAgentDiagnostic[] = [];
    const setupResult = await setupWithSession(
      'runtime-terminal-persist',
      [{ content: 'done', usage: { inputTokens: 5, outputTokens: 1 } }],
      { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    );
    const { storage, sessionId, agent } = setupResult;
    try {
      vi.spyOn(storage.sessions, 'updateRun').mockImplementationOnce(async () => {
        throw new Error('primary persistence failure');
      });
      const appendEvent = storage.sessions.appendEvent.bind(storage.sessions);
      vi.spyOn(storage.sessions, 'appendEvent').mockImplementation(async (sid, input) => {
        if (input.type === 'run.failed') {
          throw new Error('event store down');
        }
        return appendEvent(sid, input);
      });
      const updateSession = storage.sessions.updateSession.bind(storage.sessions);
      vi.spyOn(storage.sessions, 'updateSession').mockImplementation(async (sid, patch) => {
        if (patch.status === 'error') {
          throw new Error('session store down');
        }
        return updateSession(sid, patch);
      });

      await expect(agent.sendMessage({ text: 'hi' })).rejects.toThrow('primary persistence failure');
      expect(diagnostics.map((item) => item.code)).toEqual([
        'run_failed_event_persist_failed',
        'session_status_persist_failed',
      ]);
      expect(diagnostics[0]).toMatchObject({ sessionId, message: 'event store down' });
      expect(diagnostics[1]).toMatchObject({ sessionId, message: 'session store down' });
      expect(storage.sessions.listRuns(sessionId)[0]?.status).toBe('failed');
      expect(storage.sessions.listEvents(sessionId).some((event) => event.type === 'run.failed')).toBe(false);
    } finally {
      storage.close();
    }
  });
});

function readText(root: string, relativePath: string): string {
  return readFileSync(path.join(root, relativePath), 'utf8');
}
