import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createContextManager,
  createSessionService,
  createStorage,
  renderSessionMarkdown,
  type ContextToolDefinition,
} from '../src/index.js';
import type { SessionExportData } from '../src/index.js';
import { makeTempDir, writeText } from './helpers.js';

function makeClock(start = '2026-12-29T10:00:00.000Z'): { clock: () => Date; advance: (ms: number) => void } {
  let current = Date.parse(start);
  return {
    clock: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const tools: ContextToolDefinition[] = [
  { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
];

function setup(prefix = 'sess-svc'): {
  storage: ReturnType<typeof createStorage>;
  context: ReturnType<typeof createContextManager>;
  service: ReturnType<typeof createSessionService>;
  clock: { clock: () => Date; advance: (ms: number) => void };
} {
  const clock = makeClock();
  const storage = createStorage({ dataDir: makeTempDir(prefix), clock: clock.clock });
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    maxContextTokens: 1000,
  });
  const service = createSessionService({
    database: storage.database,
    sessions: storage.sessions,
    snapshots: storage.snapshots,
    context,
    clock: clock.clock,
  });
  return { storage, context, service, clock };
}

describe('session service', () => {
  it('switches models keeping history, emitting session.model_changed and re-evaluating budget', async () => {
    const { storage, context, service } = setup('sess-model');
    try {
      const session = await service.createSession({
        modelRef: 'DeepSeek/deepseek-flash',
        title: '发布准备',
        permissionMode: 'auto',
      });
      await context.prepareCall(session.id, { systemPrompt: 'sys', tools });
      const msg = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'hi' });

      const switched = await service.switchModel(session.id, {
        modelRef: 'OpenAI/gpt-5',
        maxContextTokens: 500,
      });
      expect(switched.from).toBe('DeepSeek/deepseek-flash');
      expect(switched.to).toBe('OpenAI/gpt-5');
      expect(switched.reEvaluatedBudget).toBe(true);
      expect(switched.session.modelRef).toBe('OpenAI/gpt-5');
      expect(switched.session.maxContextTokens).toBe(500);
      expect(switched.event?.type).toBe('session.model_changed');
      expect(switched.event?.data).toEqual({
        from: 'DeepSeek/deepseek-flash',
        to: 'OpenAI/gpt-5',
        reEvaluatedBudget: true,
      });
      // History is preserved untouched.
      expect(storage.sessions.listMessages(session.id).map((m) => m.id)).toContain(msg.id);

      // Budget shrinking triggers compaction need based on the last usage.
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        model: 'OpenAI/gpt-5',
        usage: { inputTokens: 400, outputTokens: 20 },
      });
      const switchedTight = await service.switchModel(session.id, {
        modelRef: 'Kimi/kimi-k2.6',
        maxContextTokens: 500,
      });
      expect(switchedTight.from).toBe('OpenAI/gpt-5');
      expect(switchedTight.reEvaluatedBudget).toBe(false); // budget unchanged (500 → 500)
      expect(switchedTight.needsCompaction).toBe(true); // 420 >= 0.8 * 500
      // The persisted per-session budget is honored by ContextManager without overrides.
      expect(context.effectiveMaxContextTokens(session.id)).toBe(500);
      expect(switchedTight.session.maxContextTokens).toBe(500);
      expect(context.needsCompaction(session.id)).toBe(true);
      // Same model: no event emitted, stays idempotent.
      const same = await service.switchModel(session.id, { modelRef: 'Kimi/kimi-k2.6' });
      expect(same.event).toBeUndefined();
      expect(same.from).toBe('Kimi/kimi-k2.6');
      const events = storage.sessions.listEvents(session.id).filter((e) => e.type === 'session.model_changed');
      expect(events).toHaveLength(2);
    } finally {
      storage.close();
    }
  });

  it('re-evaluates budgets from model metadata on switch without materializing a global snapshot', async () => {
    const storage = createStorage({ dataDir: makeTempDir('sess-model-budget') });
    const context = createContextManager({
      database: storage.database,
      sessions: storage.sessions,
      maxContextTokens: 1000,
      modelBudget: (modelRef) => {
        if (modelRef === 'Big/model') return 5000;
        if (modelRef === 'Small/model' || modelRef === 'Peer/model') return 400;
        return undefined;
      },
    });
    const service = createSessionService({
      database: storage.database,
      sessions: storage.sessions,
      snapshots: storage.snapshots,
      context,
    });
    try {
      const session = await service.createSession({ modelRef: 'Big/model' });
      expect(context.effectiveMaxContextTokens(session.id)).toBe(5000);

      const switched = await service.switchModel(session.id, { modelRef: 'Small/model' });
      expect(switched.reEvaluatedBudget).toBe(true);
      expect(switched.session.maxContextTokens).toBeUndefined();
      expect(switched.event?.data).toEqual({
        from: 'Big/model',
        to: 'Small/model',
        reEvaluatedBudget: true,
      });
      expect(context.effectiveMaxContextTokens(session.id)).toBe(400);

      // Same resolved budget across models: event reports no budget change.
      const peer = await service.switchModel(session.id, { modelRef: 'Peer/model' });
      expect(peer.reEvaluatedBudget).toBe(false);
      expect(peer.event?.data).toEqual({
        from: 'Small/model',
        to: 'Peer/model',
        reEvaluatedBudget: false,
      });
      expect(context.effectiveMaxContextTokens(session.id)).toBe(400);

      // Unknown metadata falls back to the manager default (1000).
      const fallback = await service.switchModel(session.id, { modelRef: 'Unknown/model' });
      expect(fallback.reEvaluatedBudget).toBe(true);
      expect(context.effectiveMaxContextTokens(session.id)).toBe(1000);

      // Explicit per-session override still wins and survives later model switches.
      const explicit = await service.switchModel(session.id, {
        modelRef: 'Big/model',
        maxContextTokens: 200,
      });
      expect(explicit.reEvaluatedBudget).toBe(true);
      expect(explicit.session.maxContextTokens).toBe(200);
      expect(context.effectiveMaxContextTokens(session.id)).toBe(200);
      const keepOverride = await service.switchModel(session.id, { modelRef: 'Small/model' });
      expect(keepOverride.reEvaluatedBudget).toBe(false);
      expect(keepOverride.session.maxContextTokens).toBe(200);
      expect(context.effectiveMaxContextTokens(session.id)).toBe(200);
    } finally {
      storage.close();
    }
  });

  it('undoes the last turn, skips its messages logically, restores snapshots and emits events', async () => {
    const { storage, context, service } = setup('sess-undo');
    const root = makeTempDir('sess-undo-ws');
    try {
      const session = await service.createSession({ modelRef: 'P/m' });
      await context.prepareCall(session.id, { systemPrompt: 'sys', tools });
      const filePath = writeText(root, 'a.txt', 'before');

      // Turn 1 (kept).
      const u1 = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'turn 1' });
      const t1 = await storage.sessions.createTurn({
        sessionId: session.id,
        userMessageId: u1.id,
        clientMessageId: 'c1',
      });
      await storage.sessions.updateTurn(t1.id, { status: 'completed' });

      // Turn 2 (to be undone) with a file snapshot.
      const u2 = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'turn 2' });
      const t2 = await storage.sessions.createTurn({
        sessionId: session.id,
        userMessageId: u2.id,
        clientMessageId: 'c2',
      });
      await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'assistant',
        content: 'changed the file',
        turnId: t2.id,
      });
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        turnId: t2.id,
        path: filePath,
        beforeBytes: Buffer.from('before'),
        afterBytes: Buffer.from('after'),
      });
      writeText(root, 'a.txt', 'after');
      await storage.sessions.updateTurn(t2.id, { status: 'completed' });
      const before = await context.prepareCall(session.id, {});

      const undo = await service.undoLastTurn(session.id, { restoreFiles: true });
      expect(undo).toBeDefined();
      expect(undo?.turn.id).toBe(t2.id);
      expect(undo?.turn.status).toBe('undone');
      expect(undo?.restoredFileChanges).toEqual([{ path: filePath, action: 'restored' }]);
      expect(readFileSync(filePath, 'utf8')).toBe('before');
      expect(undo?.prefixChanged).toBe(true);
      const logical = context.loadLogicalHistory(session.id);
      expect(logical.map((m) => m.content)).toEqual(['turn 1']);
      const events = storage.sessions.listEvents(session.id);
      const undoneEvent = events.find((e) => e.type === 'turn.undone');
      expect(undoneEvent?.data).toMatchObject({
        turnId: t2.id,
        restoredFileChanges: [{ path: filePath, action: 'restored' }],
      });
      const prefixEvent = events.find((e) => e.type === 'cache.prefix_changed');
      expect(prefixEvent?.data).toMatchObject({
        reason: 'undo',
        previousRequestPrefixFingerprint: before.bundle.requestPrefixFingerprint,
        epoch: 0,
      });
      // Second undo marks turn 1; third returns undefined.
      const undo2 = await service.undoLastTurn(session.id);
      expect(undo2?.turn.id).toBe(t1.id);
      expect(undo2?.restoredFileChanges).toEqual([]);
      expect(await service.undoLastTurn(session.id)).toBeUndefined();
      // Undo did not physically delete rows or events.
      expect(storage.sessions.listMessages(session.id).length).toBeGreaterThanOrEqual(3);

      // A failed restore is reported per file without rolling back the undo.
      const u3 = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'turn 3' });
      const t3 = await storage.sessions.createTurn({ sessionId: session.id, clientMessageId: 'c3' });
      await storage.sessions.updateTurn(t3.id, { status: 'completed' });
      storage.database.sqlite
        .prepare(
          "INSERT INTO file_snapshots (id, session_id, turn_id, path, before_exists, backup_path, created_at) VALUES ('snap-missing', ?, ?, ?, 1, ?, '2026-12-29T10:00:00.000Z')",
        )
        .run(session.id, t3.id, filePath, path.join(root, 'missing-backup.bin'));
      const undo3 = await service.undoLastTurn(session.id, { restoreFiles: true });
      expect(undo3?.turn.id).toBe(t3.id);
      expect(undo3?.restoredFileChanges).toEqual([
        expect.objectContaining({ path: filePath, action: 'failed' }),
      ]);
      expect(service.getSession(session.id)?.id).toBe(session.id);
      expect(u3.id).toBeTruthy();
    } finally {
      storage.close();
    }
  });

  it('exports session data as JSON and Markdown from the same persisted source', async () => {
    const { storage, context, service } = setup('sess-export');
    const root = makeTempDir('sess-export-ws');
    try {
      const session = await service.createSession({ modelRef: 'P/m', title: '导出测试' });
      await context.prepareCall(session.id, { systemPrompt: 'sys', tools });
      const userMsg = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: '你好' });
      const turn = await storage.sessions.createTurn({
        sessionId: session.id,
        userMessageId: userMsg.id,
        clientMessageId: 'c1',
      });
      await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'assistant',
        content: '回答',
        toolCalls: [{ id: 'call-1', name: 'read_file', args: { path: 'a.txt' } }],
        turnId: turn.id,
      });
      const run = await storage.sessions.createRun({
        sessionId: session.id,
        kind: 'chat',
        model: 'P/m',
        permissionMode: 'ask',
      });
      await storage.sessions.appendEvent(session.id, {
        type: 'tool.started',
        runId: run.id,
        data: { toolCallId: 'call-1', tool: 'read_file', argsSummary: '{"path":"a.txt"}' },
      });
      await storage.sessions.appendEvent(session.id, {
        type: 'tool.completed',
        runId: run.id,
        data: { toolCallId: 'call-1', ok: true, durationMs: 15 },
      });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        runId: run.id,
        model: 'P/m',
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 60 },
      });
      writeText(root, 'unused.txt', 'x');

      const json = service.exportSession(session.id, 'json');
      const parsed = JSON.parse(json) as SessionExportData;
      expect(parsed.version).toBe(1);
      expect(parsed.session.title).toBe('导出测试');
      expect(parsed.messages).toHaveLength(2);
      expect(parsed.turns).toHaveLength(1);
      expect(parsed.events.map((e) => e.type)).toEqual(['tool.started', 'tool.completed']);
      expect(parsed.usage.calls).toBe(1);
      expect(parsed.usage.cacheHitRate).toBe(0.6);
      expect(parsed.toolSummary).toEqual([
        { toolCallId: 'call-1', tool: 'read_file', ok: true, durationMs: 15 },
      ]);

      const md = service.exportSession(session.id, 'md');
      expect(md).toBe(renderSessionMarkdown(parsed));
      expect(md).toContain('# 导出测试');
      expect(md).toContain('## 用量');
      expect(md).toContain('cached_tokens: 60');
      expect(md).toContain('### #1 user');
      expect(md).toContain('回答');
      expect(md).toContain('read_file (call-1): ok, 15ms');
      expect(md).toContain('#1 tool.started');
      expect(md).toContain('#2 tool.completed');
      expect(md).toContain('status=running');
      // Unknown session throws a not_found session error.
      expect(() => service.exportSession('missing', 'json')).toThrow(/会话不存在/);
    } finally {
      storage.close();
    }
  });

  it('renames, archives and deletes sessions via the service', async () => {
    const { storage, service } = setup('sess-crud');
    try {
      const session = await service.createSession({ modelRef: 'P/m' });
      const renamed = await service.renameSession(session.id, '  新标题  ');
      expect(renamed?.title).toBe('  新标题  ');
      const archived = await service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(service.getSession(session.id)?.archived).toBe(true);
      expect(service.listSessions({ includeArchived: true })).toHaveLength(1);
      const events = storage.sessions.listEvents(session.id);
      expect(events.map((e) => e.type)).toEqual(['session.updated', 'session.updated']);
      expect(events[0]?.data).toEqual({ title: '  新标题  ' });
      expect(events[1]?.data).toEqual({ archived: true });
      expect(await service.deleteSession(session.id)).toBe(true);
      expect(service.getSession(session.id)).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it('switches permission modes transactionally and emits one audit event per change', async () => {
    const { storage, service } = setup('sess-mode');
    try {
      expect(await service.switchPermissionMode('missing', 'auto')).toBeUndefined();
      const session = await service.createSession({ modelRef: 'P/m', permissionMode: 'ask' });
      const switched = await service.switchPermissionMode(session.id, 'auto');
      expect(switched).toMatchObject({ from: 'ask', to: 'auto' });
      expect(switched?.session.permissionMode).toBe('auto');
      expect(service.getSession(session.id)?.permissionMode).toBe('auto');
      const events = storage.sessions.listEvents(session.id);
      expect(events.map((event) => event.type)).toEqual(['permission.mode_changed']);
      expect(events[0]?.data).toEqual({ from: 'ask', to: 'auto', changedBy: 'user' });

      // Same mode is a no-op without an additional event.
      const same = await service.switchPermissionMode(session.id, 'auto');
      expect(same).toMatchObject({ from: 'auto', to: 'auto' });
      expect(storage.sessions.listEvents(session.id)).toHaveLength(1);

      const full = await service.switchPermissionMode(session.id, 'full', { changedBy: 'system' });
      expect(full?.session.permissionMode).toBe('full');
      const eventsAfter = storage.sessions.listEvents(session.id);
      expect(eventsAfter).toHaveLength(2);
      expect(eventsAfter[1]?.data).toEqual({ from: 'auto', to: 'full', changedBy: 'system' });
    } finally {
      storage.close();
    }
  });
});
