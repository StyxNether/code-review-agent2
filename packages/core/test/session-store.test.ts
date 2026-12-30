import { describe, expect, it } from 'vitest';
import type { Approval } from '@cra2/protocol';
import {
  createContextManager,
  createPermissionEngine,
  createSessionAgent,
  createStorage,
} from '../src/index.js';
import { findDanglingToolCalls } from '../src/agent/tool-backfill.js';
import { makeTempDir, makeWorkspace, ScriptedChatModel } from './helpers.js';

function makeClock(start = '2026-12-29T10:00:00.000Z'): { clock: () => Date; advance: (ms: number) => void; now: () => string } {
  let current = Date.parse(start);
  return {
    clock: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
    now: () => new Date(current).toISOString(),
  };
}

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'appr-1',
    sessionId: 'sess-x',
    runId: 'run-x',
    toolCallId: 'call-1',
    tool: 'run_command',
    args: { command: 'pnpm test' },
    purpose: '跑测试',
    command: 'pnpm test',
    risk: { level: 'medium', reasons: ['执行仓库代码'] },
    status: 'pending',
    createdAt: '2026-12-29T10:00:00.000Z',
    timeoutMs: 600_000,
    ...overrides,
  };
}

describe('session store v2', () => {
  it('creates, lists, updates and cascades session deletion', async () => {
    const { clock } = makeClock();
    const storage = createStorage({ dataDir: makeTempDir('session-crud'), clock });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'DeepSeek/deepseek-flash', title: '新会话' });
      expect(session.id).toMatch(/^sess_/);
      expect(session.contextEpoch).toBe(0);
      expect(session.archived).toBe(false);
      expect(storage.sessions.listSessions()).toHaveLength(1);

      const renamed = await storage.sessions.updateSession(session.id, { title: '改名', archived: true });
      expect(renamed?.title).toBe('改名');
      expect(renamed?.archived).toBe(true);
      expect(storage.sessions.listSessions()).toHaveLength(0);
      expect(storage.sessions.listSessions({ includeArchived: true })).toHaveLength(1);

      await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'hello' });
      const turn = await storage.sessions.createTurn({ sessionId: session.id, clientMessageId: 'c1' });
      const run = await storage.sessions.createRun({
        sessionId: session.id,
        kind: 'chat',
        model: 'DeepSeek/deepseek-flash',
        permissionMode: 'auto',
      });
      await storage.sessions.appendEvent(session.id, {
        type: 'turn.started',
        data: { turnId: turn.id, userMessageId: 'm1', userMessageSeq: 1 },
      });
      expect(await storage.sessions.deleteSession(session.id)).toBe(true);
      expect(await storage.sessions.deleteSession(session.id)).toBe(false);
      expect(storage.sessions.getRun(run.id)).toBeUndefined();
      const count = storage.database.sqlite
        .prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?')
        .get(session.id) as { c: number };
      expect(count.c).toBe(0);
    } finally {
      storage.close();
    }
  });

  it('assigns unique monotonic seq per session under concurrent appends', async () => {
    const { clock } = makeClock();
    const storage = createStorage({ dataDir: makeTempDir('session-seq'), clock });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const messages = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: `msg-${i}` }),
        ),
      );
      expect(messages.map((m) => m.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const listed = storage.sessions.listMessages(session.id);
      expect(listed.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(listed[0]?.internal).toBe(false);

      const injected = await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'internal_status',
        content: '<agent_status>ok</agent_status>',
        epoch: 0,
        coversSeqStart: 1,
        coversSeqEnd: 3,
      });
      expect(injected.internal).toBe(true);
      expect(injected.role).toBe('user');
      expect(injected.coversSeqStart).toBe(1);
      expect(injected.coversSeqEnd).toBe(3);

      const events = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          storage.sessions.appendEvent(session.id, {
            type: 'error',
            data: { code: `E${i}`, message: 'x' },
          }),
        ),
      );
      expect(events.map((e) => e.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      const after = storage.sessions.listEvents(session.id, { afterSeq: 2 });
      expect(after.map((e) => e.seq)).toEqual([3, 4, 5]);
    } finally {
      storage.close();
    }
  });

  it('enforces UNIQUE(session_id, seq) and UNIQUE(session_id, client_message_id)', async () => {
    const storage = createStorage({ dataDir: makeTempDir('session-unique') });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await storage.sessions.createTurn({ sessionId: session.id, clientMessageId: 'dup' });
      await expect(
        storage.sessions.createTurn({ sessionId: session.id, clientMessageId: 'dup' }),
      ).rejects.toThrow(/clientMessageId/);
      expect(storage.sessions.getTurnByClientMessageId(session.id, 'dup')).toBeDefined();

      await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'a' });
      expect(() =>
        storage.database.sqlite
          .prepare(
            "INSERT INTO messages (id, session_id, seq, role, kind, content_json, internal, epoch, created_at) VALUES ('dup-seq', ?, 1, 'user', 'user', '{\"text\":\"x\"}', 0, 0, '2026-12-29T00:00:00.000Z')",
          )
          .run(session.id),
      ).toThrow(/UNIQUE/);
    } finally {
      storage.close();
    }
  });

  it('validates durable event payloads and rejects invalid data', async () => {
    const { clock, now } = makeClock();
    const storage = createStorage({ dataDir: makeTempDir('event-validate'), clock });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await expect(
        storage.sessions.appendEvent(session.id, {
          type: 'run.started',
          data: { runId: 'r1', kind: 'chat', model: 'P/m' },
        }),
      ).rejects.toThrow(/校验失败/);
      await expect(
        storage.sessions.appendEvent(session.id, { type: 'message.delta' as never, data: { delta: 'x' } }),
      ).rejects.toThrow();
      const event = await storage.sessions.appendEvent(session.id, {
        type: 'run.started',
        data: { runId: 'r1', kind: 'chat', model: 'P/m', permissionMode: 'auto' },
      });
      expect(event.seq).toBe(1);
      expect(event.ts).toBe(now());
      expect(storage.sessions.listEvents(session.id)[0]?.type).toBe('run.started');
    } finally {
      storage.close();
    }
  });

  it('records usage rows and aggregates weighted cache hit rate and byModel', async () => {
    const storage = createStorage({ dataDir: makeTempDir('usage-summary') });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const run = await storage.sessions.createRun({
        sessionId: session.id,
        kind: 'chat',
        model: 'P/m',
        permissionMode: 'auto',
      });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        runId: run.id,
        model: 'P/m',
        usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 80, cacheHitRate: 0.8 },
        staticPrefixFingerprint: 'a'.repeat(64),
        requestPrefixFingerprint: 'b'.repeat(64),
        contextEpoch: 0,
        durationMs: 120,
        finishReason: 'stop',
        toolCallCount: 2,
      });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        runId: run.id,
        model: 'P/m',
        usage: { inputTokens: 50, outputTokens: 5 }, // no cache data
      });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        runId: run.id,
        model: 'Q/n',
        usage: { inputTokens: 200, outputTokens: 20, cachedTokens: 100 },
      });
      const usage = storage.sessions.summarizeUsage({ sessionId: session.id });
      expect(usage.calls).toBe(3);
      expect(usage.inputTokens).toBe(350);
      expect(usage.outputTokens).toBe(35);
      expect(usage.cachedTokens).toBe(180);
      // Only calls with cached data count: (80 + 100) / (100 + 200)
      expect(usage.cacheHitRate).toBeCloseTo(0.6, 6);
      expect(usage.byModel?.['P/m']?.calls).toBe(2);
      expect(usage.byModel?.['P/m']?.cacheHitRate).toBeCloseTo(0.8, 6);
      expect(usage.byModel?.['Q/n']?.cacheHitRate).toBeCloseTo(0.5, 6);
      const rows = storage.sessions.listCallUsage(session.id, { runId: run.id });
      expect(rows.map((row) => row.callIndex)).toEqual([0, 1, 2]);
      expect(rows[0]?.toolCallCount).toBe(2);
      expect(rows[1]?.cachedTokens).toBeUndefined();
      const noUsage = storage.sessions.summarizeUsage({ sessionId: 'missing' });
      expect(noUsage.calls).toBe(0);
      expect(noUsage.cachedTokens).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it('persists context snapshots and finds the latest by epoch', async () => {
    const storage = createStorage({ dataDir: makeTempDir('snapshots') });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const first = await storage.sessions.createSnapshot({
        sessionId: session.id,
        epoch: 1,
        coversSeqStart: 1,
        coversSeqEnd: 4,
        tokensBefore: 900,
        tokensAfter: 300,
        summaryTokens: 120,
      });
      const second = await storage.sessions.createSnapshot({
        sessionId: session.id,
        epoch: 2,
        coversSeqStart: 1,
        coversSeqEnd: 8,
        tokensBefore: 1000,
        tokensAfter: 200,
        summaryTokens: 80,
      });
      expect(storage.sessions.latestSnapshot(session.id)?.epoch).toBe(2);
      expect(storage.sessions.latestSnapshot(session.id, 1)?.id).toBe(first.id);
      expect(storage.sessions.listSnapshots(session.id).map((s) => s.epoch)).toEqual([1, 2]);
      expect(second.epoch).toBe(2);
    } finally {
      storage.close();
    }
  });

  it('recovers interrupted runs and pending approvals on startup', async () => {
    const { clock } = makeClock('2026-12-29T10:00:00.000Z');
    const dataDir = makeTempDir('session-recover');
    const first = createStorage({ dataDir, clock, recoverOnOpen: false });
    let sessionId = '';
    let runId = '';
    let turnId = '';
    try {
      const session = await first.sessions.createSession({ modelRef: 'P/m' });
      sessionId = session.id;
      const msg = await first.sessions.appendMessage({ sessionId, kind: 'user', content: 'hi' });
      const run = await first.sessions.createRun({
        sessionId,
        kind: 'chat',
        model: 'P/m',
        permissionMode: 'auto',
      });
      runId = run.id;
      const turn = await first.sessions.createTurn({ sessionId, runId, userMessageId: msg.id });
      turnId = turn.id;
      first.approvals.create(makeApproval({ id: 'appr-expired', sessionId, runId, timeoutMs: 1000 }));
      first.approvals.create(makeApproval({ id: 'appr-pending', sessionId, runId, timeoutMs: 3_600_000 }));
    } finally {
      first.close();
    }
    const later = makeClock('2026-12-29T10:10:00.000Z');
    const second = createStorage({ dataDir, clock: later.clock, recoverOnOpen: true });
    try {
      expect(second.sessionRecovery.interruptedRuns).toEqual([{ runId, sessionId }]);
      expect(second.sessionRecovery.expiredApprovals).toBe(1);
      expect(second.sessionRecovery.cancelledApprovals).toBe(1);
      expect(second.sessions.getRun(runId)?.status).toBe('interrupted');
      expect(second.sessions.getRun(runId)?.finishedAt).toBe(later.now());
      expect(second.sessions.getTurn(turnId)?.status).toBe('failed');
      expect(second.approvals.get('appr-expired')?.status).toBe('expired');
      expect(second.approvals.get('appr-pending')?.status).toBe('cancelled');
      const events = second.sessions.listEvents(sessionId);
      expect(events.map((e) => e.type)).toEqual(
        expect.arrayContaining(['run.failed', 'approval.resolved']),
      );
      const failed = events.find((e) => e.type === 'run.failed');
      expect(failed?.data).toMatchObject({ runId, error: { code: 'interrupted' } });
      const resolved = events.filter((e) => e.type === 'approval.resolved');
      expect(resolved).toHaveLength(2);
      // Re-running recovery is a no-op.
      const third = createStorage({ dataDir, clock: later.clock, recoverOnOpen: true });
      expect(third.sessionRecovery.interruptedRuns).toEqual([]);
      expect(third.sessions.listEvents(sessionId).filter((e) => e.type === 'run.failed')).toHaveLength(1);
      third.close();
    } finally {
      second.close();
    }
  });

  it('backfills dangling tool calls and resets stalled session status on startup recovery', async () => {
    const ws = makeWorkspace('session-recover-tools');
    const clock = makeClock('2026-12-29T10:00:00.000Z');
    const first = createStorage({ dataDir: ws.dataDir, clock: clock.clock, recoverOnOpen: false });
    let sessionId = '';
    let runId = '';
    let turnId = '';
    try {
      const session = await first.sessions.createSession({
        modelRef: 'P/m',
        permissionMode: 'auto',
        title: '恢复',
      });
      sessionId = session.id;
      await first.sessions.updateSession(sessionId, { status: 'running' });
      const user = await first.sessions.appendMessage({ sessionId, kind: 'user', content: 'do work' });
      const run = await first.sessions.createRun({
        sessionId,
        kind: 'chat',
        model: 'P/m',
        permissionMode: 'auto',
      });
      runId = run.id;
      const turn = await first.sessions.createTurn({
        sessionId,
        runId,
        userMessageId: user.id,
        status: 'running',
      });
      turnId = turn.id;
      await first.sessions.appendMessage({
        sessionId,
        role: 'assistant',
        kind: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_partial', name: 'read_file', args: { path: 'a.txt' } },
          { id: 'call_missing', name: 'grep', args: { pattern: 'x' } },
        ],
        turnId,
        epoch: 0,
      });
      await first.sessions.appendMessage({
        sessionId,
        role: 'tool',
        kind: 'tool',
        content: 'ok',
        toolCallId: 'call_partial',
        turnId,
        epoch: 0,
      });
      first.approvals.create(
        makeApproval({
          id: 'appr-crash',
          sessionId,
          runId,
          toolCallId: 'call_missing',
          timeoutMs: 3_600_000,
        }),
      );
      // An undone turn keeps its dangling call untouched (not part of live history).
      const oldUser = await first.sessions.appendMessage({ sessionId, kind: 'user', content: 'old' });
      const oldTurn = await first.sessions.createTurn({
        sessionId,
        userMessageId: oldUser.id,
        status: 'undone',
      });
      await first.sessions.appendMessage({
        sessionId,
        role: 'assistant',
        kind: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_undone', name: 'read_file', args: {} }],
        turnId: oldTurn.id,
        epoch: 0,
      });
    } finally {
      first.close();
    }
    const later = makeClock('2026-12-29T10:10:00.000Z');
    const second = createStorage({ dataDir: ws.dataDir, clock: later.clock, recoverOnOpen: true });
    try {
      expect(second.sessions.getRun(runId)?.status).toBe('interrupted');
      expect(second.sessions.getTurn(turnId)?.status).toBe('failed');
      expect(second.sessions.getSession(sessionId)?.status).toBe('idle');
      expect(second.approvals.get('appr-crash')?.status).toBe('cancelled');
      const messages = second.sessions.listMessages(sessionId);
      const synthetic = messages.filter(
        (message) => message.role === 'tool' && message.toolCallId === 'call_missing',
      );
      expect(synthetic).toHaveLength(1);
      expect(synthetic[0]?.content).toContain('进程重启，运行已中断');
      expect(synthetic[0]?.content).toContain('grep');
      expect(synthetic[0]?.turnId).toBe(turnId);
      expect(messages.some((message) => message.toolCallId === 'call_partial' && message.role === 'tool')).toBe(true);
      expect(messages.some((message) => message.toolCallId === 'call_undone')).toBe(false);
      const events = second.sessions.listEvents(sessionId);
      expect(
        events.some(
          (event) =>
            event.type === 'tool.started' &&
            (event.data as { toolCallId?: string }).toolCallId === 'call_missing',
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'tool.completed' &&
            (event.data as { toolCallId?: string }).toolCallId === 'call_missing',
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'message.completed' &&
            (event.data as { messageId?: string }).messageId === synthetic[0]?.id,
        ),
      ).toBe(true);
      expect(events.some((event) => event.type === 'approval.resolved')).toBe(true);

      const context = createContextManager({
        database: second.database,
        sessions: second.sessions,
        maxContextTokens: 100_000,
      });
      expect(findDanglingToolCalls(context.loadLogicalHistory(sessionId))).toEqual([]);

      const model = new ScriptedChatModel([
        { content: 'continued', usage: { inputTokens: 10, outputTokens: 2 } },
      ]);
      const agent = createSessionAgent({
        sessionId,
        storage: second,
        context,
        permission: createPermissionEngine({ store: second.approvals, workspace: ws.workspace }),
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        llm: model,
      });
      const result = await agent.sendMessage({ text: 'continue' });
      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('continued');
      const sentMessages = model.calls[0]?.messages ?? [];
      expect(
        sentMessages.some(
          (message) => message.role === 'tool' && message.toolCallId === 'call_missing',
        ),
      ).toBe(true);
      const messageCount = second.sessions.listMessages(sessionId).length;
      const eventCount = second.sessions.listEvents(sessionId).length;
      second.close();

      // Re-running recovery is idempotent and does not duplicate backfilled rows/events.
      const third = createStorage({ dataDir: ws.dataDir, clock: later.clock, recoverOnOpen: true });
      try {
        expect(third.sessionRecovery.interruptedRuns).toEqual([]);
        expect(third.sessions.listMessages(sessionId)).toHaveLength(messageCount);
        expect(third.sessions.listEvents(sessionId)).toHaveLength(eventCount);
        expect(third.sessions.getSession(sessionId)?.status).toBe('idle');
      } finally {
        third.close();
      }
    } finally {
      second.close();
    }
  });

  it('validates usage and snapshot inputs before persisting them', async () => {
    const storage = createStorage({ dataDir: makeTempDir('usage-validate') });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await expect(
        storage.sessions.recordCallUsage({
          sessionId: session.id,
          model: 'P/m',
          usage: { inputTokens: -1, outputTokens: 0 },
        }),
      ).rejects.toThrow(/用量数据校验失败/);
      await expect(
        storage.sessions.recordCallUsage({
          sessionId: session.id,
          model: 'P/m',
          usage: { inputTokens: 10, outputTokens: 0, cacheHitRate: 1.5 },
        }),
      ).rejects.toThrow(/用量数据校验失败/);
      expect(storage.sessions.listCallUsage(session.id)).toHaveLength(0);
      await expect(
        storage.sessions.createSnapshot({
          sessionId: session.id,
          epoch: 1,
          coversSeqStart: 1,
          coversSeqEnd: 0,
          tokensBefore: -5,
          tokensAfter: 10,
          summaryTokens: 2,
        }),
      ).rejects.toThrow(/上下文快照校验失败/);
      expect(storage.sessions.listSnapshots(session.id)).toHaveLength(0);
      const updated = await storage.sessions.updateSession(session.id, { maxContextTokens: 500 });
      expect(updated?.maxContextTokens).toBe(500);
      const cleared = await storage.sessions.updateSession(session.id, { maxContextTokens: null });
      expect(cleared?.maxContextTokens).toBeUndefined();
    } finally {
      storage.close();
    }
  });
});
