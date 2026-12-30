import { describe, expect, it } from 'vitest';
import {
  createConfigService,
  createPermissionEngine,
  createRuntimeAgentCache,
  createRuntimeContextManager,
  createRuntimeLlmSummarizer,
  createRuntimeReviewRunner,
  createRuntimeSessionAgent,
  createRuntimeSessionService,
  createStorage,
  resolveTimeoutSources,
  type SessionAgent,
} from '../src/index.js';
import { makeWorkspace, ScriptedChatModel, writeText } from './helpers.js';

const REVIEW_JSON = JSON.stringify({
  files: [{ file: 'a.py', findings: [], summary: '未发现问题' }],
  summary: '整体未发现问题',
});

describe('runtime composition helpers (Design §3.1/§12.1)', () => {
  it('resolves timeout sources from explicit settings and env fallbacks only when set', () => {
    expect(
      resolveTimeoutSources({
        getExplicitCommandTimeoutMs: () => undefined,
        getExecTimeoutSeconds: () => undefined,
      }),
    ).toEqual({});
    expect(
      resolveTimeoutSources({
        getExplicitCommandTimeoutMs: () => 45_000,
        getExecTimeoutSeconds: () => undefined,
      }),
    ).toEqual({ settingsTimeoutMs: 45_000 });
    expect(
      resolveTimeoutSources({
        getExplicitCommandTimeoutMs: () => undefined,
        getExecTimeoutSeconds: () => 30,
      }),
    ).toEqual({ execTimeoutSeconds: 30 });
  });

  it('builds context managers with shared budget and compaction wiring', async () => {
    const ws = makeWorkspace('runtime-context');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const session = await storage.sessions.createSession({
        modelRef: 'Big/model',
        permissionMode: 'auto',
      });
      const other = await storage.sessions.createSession({
        modelRef: 'Other/model',
        permissionMode: 'auto',
      });
      const budgetConfig = {
        getMaxContextTokens: () => 1000,
        getModelBudget: (modelRef: string): number | undefined =>
          modelRef === 'Big/model' ? 5000 : undefined,
      };
      const context = createRuntimeContextManager({
        storage,
        config: budgetConfig,
        compactionThreshold: 0.7,
      });
      expect(context.compactionThreshold).toBe(0.7);
      expect(context.maxContextTokens).toBe(1000);
      expect(context.effectiveMaxContextTokens(session.id)).toBe(5000);
      expect(context.effectiveMaxContextTokens(other.id)).toBe(1000);

      const overridden = createRuntimeContextManager({
        storage,
        config: budgetConfig,
        compactionThreshold: 0.8,
        maxContextTokensOverride: 321,
      });
      expect(overridden.maxContextTokens).toBe(321);
      expect(overridden.effectiveMaxContextTokens(session.id)).toBe(321);
      expect(overridden.effectiveMaxContextTokens(other.id)).toBe(321);

      const service = createRuntimeSessionService({ storage, context });
      expect(service.getSession(session.id)?.modelRef).toBe('Big/model');
    } finally {
      storage.close();
    }
  });

  it('creates LLM summarizers for fixed ports and per-session resolvers', async () => {
    const ws = makeWorkspace('runtime-summary');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const session = await storage.sessions.createSession({
        modelRef: 'Test/scripted',
        permissionMode: 'auto',
      });
      const fixedModel = new ScriptedChatModel([{ content: '固定摘要' }]);
      const fixed = createRuntimeLlmSummarizer({ llm: fixedModel, sessions: storage.sessions });
      expect(
        await fixed.summarize({ sessionId: session.id, messages: [], maxTokens: 100 }),
      ).toBe('固定摘要');
      expect(fixedModel.calls).toHaveLength(1);

      const resolvedModel = new ScriptedChatModel([{ content: '按会话摘要' }]);
      const seen: string[] = [];
      const perSession = createRuntimeLlmSummarizer({
        llm: (record) => {
          seen.push(record.id);
          return resolvedModel;
        },
        sessions: storage.sessions,
      });
      expect(
        await perSession.summarize({ sessionId: session.id, messages: [], maxTokens: 100 }),
      ).toBe('按会话摘要');
      expect(seen).toEqual([session.id]);

      await expect(
        perSession.summarize({ sessionId: 'missing', messages: [], maxTokens: 100 }),
      ).rejects.toThrow('未配置可用的摘要模型');
    } finally {
      storage.close();
    }
  });

  it('creates review runners with timeout sources resolved from config', async () => {
    const ws = makeWorkspace('runtime-review');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      writeText(ws.root, 'a.py', 'print(1)\n');
      const model = new ScriptedChatModel([{ content: REVIEW_JSON }]);
      const context = createRuntimeContextManager({
        storage,
        config: { getMaxContextTokens: () => 10_000, getModelBudget: () => undefined },
        compactionThreshold: 0.8,
      });
      const runner = createRuntimeReviewRunner({
        storage,
        context,
        config: {
          getExplicitCommandTimeoutMs: () => 30_000,
          getExecTimeoutSeconds: () => 20,
        },
        llm: model,
        modelRef: model.modelRef,
        appHome: ws.dataDir,
        dataDir: ws.dataDir,
      });
      const result = await runner.run({
        cwd: ws.root,
        paths: ['a.py'],
        format: 'markdown',
        permissionMode: 'auto',
        modelRef: model.modelRef,
      });
      expect(result.exitCode).toBe(0);
      expect(result.reviewId).toBeTruthy();
      expect(storage.reviews.get(result.reviewId)?.runId).toBe(result.runId);
    } finally {
      storage.close();
    }
  });

  it('creates settings-driven session agents and caches them per session', async () => {
    const ws = makeWorkspace('runtime-agent');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const config = createConfigService({ appHome: ws.dataDir, env: {} });
      const context = createRuntimeContextManager({
        storage,
        config,
        compactionThreshold: 0.8,
      });
      const model = new ScriptedChatModel([{ content: '你好' }]);
      const session = await storage.sessions.createSession({
        workspaceId: storage.workspaces.create({
          path: ws.root,
          pathReal: ws.root,
          name: 'runtime-agent',
        }).id,
        modelRef: model.modelRef,
        permissionMode: 'ask',
      });
      const { agent, permission } = createRuntimeSessionAgent({
        sessionId: session.id,
        storage,
        context,
        config,
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        env: {},
        llm: model,
        projectId: session.workspaceId,
      });
      expect(typeof permission.setMode).toBe('function');
      const result = await agent.sendMessage({ text: '你好' });
      expect(result.text).toBe('你好');
      expect(storage.sessions.getRun(result.runId)?.status).toBe('completed');

      let created = 0;
      const cache = createRuntimeAgentCache<{ agent: SessionAgent; label: string }>((sessionId) => {
        created += 1;
        return { agent, label: sessionId };
      });
      const first = cache.getOrCreate(session.id);
      expect(cache.getOrCreate(session.id)).toBe(first);
      expect(created).toBe(1);
      expect(cache.get(session.id)).toBe(first);
      expect([...cache.values()]).toEqual([first]);
      expect(cache.remove(session.id)).toBe(true);
      expect(cache.get(session.id)).toBeUndefined();
      const recreated = cache.getOrCreate(session.id);
      expect(created).toBe(2);
      expect(recreated).not.toBe(first);
      cache.clear();
      expect(cache.get(session.id)).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it('passes rules, approvalTimeoutMs and maxRounds through while createPermission takes precedence', async () => {
    const ws = makeWorkspace('runtime-agent-options');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const config = createConfigService({ appHome: ws.dataDir, env: {} });
      const context = createRuntimeContextManager({ storage, config, compactionThreshold: 0.8 });
      writeText(ws.root, 'a.txt', 'line\n');
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [{ id: 'call_read', name: 'read_file', arguments: { path: 'a.txt' } }],
        },
        { content: '收尾完成' },
      ]);
      const workspaceRecord = storage.workspaces.create({
        path: ws.root,
        pathReal: ws.workspace.rootReal,
        name: 'agent-options',
      });
      const session = await storage.sessions.createSession({
        workspaceId: workspaceRecord.id,
        modelRef: model.modelRef,
        permissionMode: 'auto',
      });
      const audits: Array<{ type: string; data: Record<string, unknown> }> = [];
      const { agent, permission } = createRuntimeSessionAgent({
        sessionId: session.id,
        storage,
        context,
        config,
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        env: {},
        llm: model,
        projectId: session.workspaceId,
        rules: [{ tools: ['write_file'], effect: 'allow', scope: 'global' }],
        approvalTimeoutMs: 4321,
        onPermissionAudit: (event) => audits.push(event),
        maxRounds: 1,
      });
      const decision = permission.evaluate({
        sessionId: session.id,
        tool: 'write_file',
        kind: 'mutate',
        mode: 'ask',
      });
      expect(decision.effect).toBe('allow');
      expect(
        audits.some((event) => event.type === 'permission.allowed' && event.data.tool === 'write_file'),
      ).toBe(true);
      const approval = permission.requestApproval(
        {
          sessionId: session.id,
          tool: 'write_file',
          kind: 'mutate',
          args: { path: 'x.txt' },
          mode: 'ask',
        },
        decision,
      );
      expect(approval.timeoutMs).toBe(4321);

      const result = await agent.sendMessage({ text: '读取 a.txt' });
      expect(result.finishReason).toBe('max_rounds');
      expect(result.text).toBe('收尾完成');
      expect(model.calls).toHaveLength(2);
      expect(
        audits.some((event) => event.type === 'permission.allowed' && event.data.tool === 'read_file'),
      ).toBe(true);

      const custom = createPermissionEngine({ store: storage.approvals, workspace: ws.workspace });
      const overridden = createRuntimeSessionAgent({
        sessionId: session.id,
        storage,
        context,
        config,
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        env: {},
        llm: model,
        createPermission: () => custom,
        rules: [{ tools: ['write_file'], effect: 'allow', scope: 'global' }],
      });
      expect(overridden.permission).toBe(custom);
    } finally {
      storage.close();
    }
  });
});
