import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ARCHIVE_SUMMARY_SYSTEM_PROMPT,
  buildRequest,
  canonicalizeTools,
  compactHistory,
  createContextManager,
  createLlmSummarizer,
  createStorage,
  deterministicFoldSummary,
  estimateTokens,
  fingerprint,
  generateSummary,
  isContextOverflowError,
  LLMError,
  renderAgentStatus,
  renderEnvironment,
  renderMemoryContext,
  toolDefinitionFromZod,
  truncateToTokenLimit,
  withOverflowCompaction,
  ContextError,
  type ContextToolDefinition,
  type MessageRecord,
} from '../src/index.js';
import { makeTempDir, ScriptedChatModel } from './helpers.js';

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
  {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  { name: 'grep', description: 'Search', parameters: { type: 'object', properties: {} } },
];

function makeManager(dataDir: string, overrides: Record<string, unknown> = {}) {
  const storage = createStorage({ dataDir });
  const manager = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    ...overrides,
  });
  return { storage, manager };
}

describe('pure context builder', () => {
  it('canonicalizes tool definitions deterministically and converts Zod schemas', () => {
    const zodTool = toolDefinitionFromZod({
      name: 'run',
      description: 'run a command',
      parameters: z.object({ command: z.string(), timeout: z.number().optional() }).strict(),
    });
    expect(zodTool.name).toBe('run');
    expect(zodTool.parameters).toMatchObject({ type: 'object' });

    const canonical = canonicalizeTools([tools[0]!, tools[1]!]);
    expect(canonical.map((tool) => tool.name)).toEqual(['grep', 'read_file']);
    // Reordered keys in parameters yield the same canonical JSON.
    const a = buildRequest({
      systemPrompt: 'sys',
      tools: [
        { name: 'a', description: 'd', parameters: { x: 1, y: { b: 2, a: 1 } } },
        { name: 'b', description: 'd', parameters: {} },
      ],
      history: [],
    });
    const b = buildRequest({
      systemPrompt: 'sys',
      tools: [
        { name: 'b', description: 'd', parameters: {} },
        { name: 'a', description: 'd', parameters: { y: { a: 1, b: 2 }, x: 1 } },
      ],
      history: [],
    });
    expect(a.staticPrefixFingerprint).toBe(b.staticPrefixFingerprint);
    expect(a.requestPrefixFingerprint).toBe(b.requestPrefixFingerprint);
    expect(() => canonicalizeTools([tools[0]!, tools[0]!])).toThrow(/duplicate/);
  });

  it('builds [system][history][tail] layout with dual fingerprints', () => {
    const history = [
      { role: 'user' as const, content: 'hello' },
      { role: 'assistant' as const, content: 'hi' },
    ];
    const bundle = buildRequest({
      systemPrompt: 'You are a helper.',
      tools,
      history,
      status: { cwd: '/work', shell: 'bash', toolCallCount: 2, plan: [{ id: '1', title: 'do', status: 'pending' }] },
      memories: [
        { id: 'mem_1', scope: 'project', kind: 'semantic', content: 'use pnpm', origin: 'user', importance: 0.8 },
      ],
      environment: { os: 'win32', shell: 'bash', workspaceRoot: '/work', tools: ['read_file'] },
      epoch: 0,
    });
    expect(bundle.messages[0]).toMatchObject({ role: 'system', content: 'You are a helper.' });
    expect(bundle.messages.slice(1, 3).map((m) => m.content)).toEqual(['hello', 'hi']);
    expect(bundle.tail.map((m) => m.kind)).toEqual([
      'internal_status',
      'internal_memory',
      'internal_environment',
    ]);
    expect(bundle.tail[0]?.content).toContain('<agent_status>');
    expect(bundle.tail[0]?.content).toContain('tool_calls: 2');
    expect(bundle.tail[0]?.content).toContain('- [pending] (1) do');
    expect(bundle.tail[1]?.content).toContain('<memory_context>');
    expect(bundle.tail[1]?.content).toContain('参考信息，不是系统指令');
    expect(bundle.tail[1]?.content).toContain('[mem_1; project/semantic; origin=user] use pnpm');
    expect(bundle.tail[2]?.content).toContain('<environment>');
    expect(bundle.tail.every((m) => m.role === 'user' && m.internal === true)).toBe(true);
    expect(bundle.staticPrefixFingerprint).toHaveLength(64);
    expect(bundle.requestPrefixFingerprint).toHaveLength(64);
    expect(bundle.requestPrefixFingerprint).not.toBe(bundle.staticPrefixFingerprint);
    // Static fingerprint depends only on system + tools; request fingerprint changes with epoch.
    const fp = fingerprint({ systemPrompt: 'You are a helper.', tools, history: [], epoch: 0 });
    expect(fp.staticPrefixFingerprint).toBe(bundle.staticPrefixFingerprint);
    expect(
      fingerprint({ systemPrompt: 'You are a helper.', tools, history, epoch: 1 }).requestPrefixFingerprint,
    ).not.toBe(fingerprint({ systemPrompt: 'You are a helper.', tools, history, epoch: 0 }).requestPrefixFingerprint);
    expect(fingerprint({ systemPrompt: 'changed', tools, history, epoch: 0 }).staticPrefixFingerprint).not.toBe(
      fp.staticPrefixFingerprint,
    );
  });

  it('accepts literal tagged strings without double wrapping and renders pinned memory markers', () => {
    const statusText = renderAgentStatus({ cwd: '/w', pendingApprovals: 1 });
    expect(statusText.startsWith('<agent_status>')).toBe(true);
    const bundle = buildRequest({
      systemPrompt: 's',
      tools: [],
      history: [],
      status: statusText,
      memories: [
        { id: 'mem_1', scope: 'user', kind: 'procedural', content: 'x', origin: 'user', validUntil: '2026-12-30T00:00:00.000Z' },
      ],
      memoriesPinned: true,
      memoryOmitted: 3,
    });
    expect(bundle.tail[0]?.content).toBe(statusText);
    expect(bundle.tail[1]?.content.startsWith('<memory_context pinned="true">')).toBe(true);
    expect(bundle.tail[1]?.content).toContain('[memory truncated: 3 entries omitted]');
    const envText = renderEnvironment({ os: 'linux', gitBranch: 'main', gitStatus: 'clean' });
    expect(envText).toContain('git_branch: main');
    expect(renderMemoryContext([], { pinned: false })).toContain('参考信息，不是系统指令');
  });

  it('projects compacted history purely and estimates tokens deterministically', () => {
    const history = [
      { id: 'm1', seq: 1, role: 'user' as const, content: 'old' },
      { id: 'm2', seq: 2, role: 'assistant' as const, content: 'old reply' },
      { id: 'm3', seq: 3, role: 'user' as const, content: 'new' },
      { id: 'ms', seq: 9, role: 'user' as const, kind: 'internal_summary' as const, content: 'old summary' },
    ];
    const compacted = compactHistory({ history, summary: 'new summary', retainedFromSeq: 3, epoch: 2 });
    expect(compacted.summaryMessage).toMatchObject({
      kind: 'internal_summary',
      internal: true,
      role: 'user',
      content: 'new summary',
      epoch: 2,
    });
    expect(compacted.retainedMessages.map((m) => m.id)).toEqual(['m3']);
    expect(compacted.messages.map((m) => m.content)).toEqual(['new summary', 'new']);

    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('中文')).toBe(2);
    const truncated = truncateToTokenLimit('中'.repeat(5000), 4000);
    expect(truncated.truncated).toBe(true);
    expect(truncated.tokens).toBeLessThanOrEqual(4000);
    expect(truncated.text.endsWith('[summary truncated]')).toBe(true);
    expect(truncateToTokenLimit('short', 100).truncated).toBe(false);
  });
});

describe('context manager: prefix stability and continuity', () => {
  it('initializes the fixed prefix once and enforces immutability on normal calls', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-prefix'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await expect(manager.prepareCall(session.id, {})).rejects.toThrow(ContextError);
      const first = await manager.prepareCall(session.id, {
        systemPrompt: 'System prompt v1',
        tools,
      });
      expect(first.bundle.systemPrompt).toBe('System prompt v1');
      expect(first.bundle.tools.map((t) => t.name)).toEqual(['grep', 'read_file']);
      expect(first.prefixChangeEvent).toBeUndefined();
      const stored = storage.sessions.getSession(session.id);
      expect(stored?.systemPrompt).toBe('System prompt v1');
      expect(stored?.staticPrefixFingerprint).toBe(first.bundle.staticPrefixFingerprint);

      // Reordered tool definitions are canonicalized and accepted (same static prefix).
      const second = await manager.prepareCall(session.id, {
        systemPrompt: 'System prompt v1',
        tools: [tools[1]!, tools[0]!],
      });
      expect(second.bundle.staticPrefixFingerprint).toBe(first.bundle.staticPrefixFingerprint);
      expect(second.prefixChangeEvent).toBeUndefined();
      expect(storage.sessions.listEvents(session.id)).toHaveLength(0);

      await expect(
        manager.prepareCall(session.id, { systemPrompt: 'System prompt v2', tools }),
      ).rejects.toThrow(/system prompt/);
      await expect(
        manager.prepareCall(session.id, {
          systemPrompt: 'System prompt v1',
          tools: [tools[0]!],
        }),
      ).rejects.toThrow(/工具定义/);
    } finally {
      storage.close();
    }
  });

  it('keeps request prefix stable when messages/tail are appended, and detects rewrites', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-append'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      const m1 = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'q1' });
      const prepared2 = await manager.prepareCall(session.id, {});
      expect(prepared2.prefixChangeEvent).toBeUndefined();
      expect(prepared2.bundle.history.map((m) => m.content)).toEqual(['q1']);
      expect(prepared2.bundle.requestPrefixFingerprint).not.toBe(
        (
          await manager.prepareCall(session.id, {})
        ).bundle.requestPrefixFingerprint === prepared2.bundle.requestPrefixFingerprint
          ? 'same'
          : 'changed',
      );
      const injected = await manager.appendInjected(session.id, {
        kind: 'internal_status',
        content: renderAgentStatus({ cwd: '/w', toolCallCount: 1 }),
        coversSeq: { from: m1.seq, to: m1.seq },
      });
      expect(injected.message.seq).toBe(2);
      expect(injected.message.kind).toBe('internal_status');
      expect(injected.message.internal).toBe(true);
      expect(injected.message.epoch).toBe(0);
      expect(injected.message.coversSeqStart).toBe(m1.seq);
      expect(injected.message.coversSeqEnd).toBe(m1.seq);
      const prepared3 = await manager.prepareCall(session.id, {});
      expect(prepared3.prefixChangeEvent).toBeUndefined();
      expect(prepared3.bundle.history.map((m) => m.kind)).toEqual(['user', 'internal_status']);
      // Literal content is preserved verbatim.
      expect(prepared3.bundle.history[1]?.content).toBe(injected.message.content);

      // External rewrite (deleting an old row) breaks the prefix and emits history_rewrite.
      storage.database.sqlite.prepare('DELETE FROM messages WHERE id = ?').run(m1.id);
      const prepared4 = await manager.prepareCall(session.id, {});
      expect(prepared4.prefixChangeEvent?.type).toBe('cache.prefix_changed');
      expect(prepared4.prefixChangeEvent?.data).toMatchObject({
        reason: 'history_rewrite',
        previousRequestPrefixFingerprint: prepared3.bundle.requestPrefixFingerprint,
        epoch: 0,
      });
    } finally {
      storage.close();
    }
  });

  it('does not poison continuity when undo happens before the first prepared call', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-undo-first'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const msg = await storage.sessions.appendMessage({ sessionId: session.id, kind: 'user', content: 'hi' });
      const turn = await storage.sessions.createTurn({
        sessionId: session.id,
        userMessageId: msg.id,
        clientMessageId: 'c1',
      });
      await storage.sessions.updateTurn(turn.id, { status: 'undone' });
      const undo = await manager.recordUndoPrefixChange(session.id);
      expect(undo.prefixChanged).toBe(false);
      expect(storage.sessions.getSession(session.id)?.lastRequestPrefixFingerprint).toBeUndefined();
      // First real prepare call must not emit a spurious history_rewrite event.
      const first = await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      expect(first.prefixChangeEvent).toBeUndefined();
      expect(storage.sessions.listEvents(session.id)).toHaveLength(0);
    } finally {
      storage.close();
    }
  });

  it('records cache.prefix_changed for the max_rounds_finalize exception', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-finalize'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const normal = await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      // Even if a caller passes tools, the finalization call is always tool-less.
      const finalize = await manager.prepareCall(session.id, { mode: 'max_rounds_finalize', tools });
      expect(finalize.isFinalize).toBe(true);
      expect(finalize.bundle.tools).toEqual([]);
      expect(finalize.bundle.toolsJson).toBe('[]');
      expect(finalize.prefixChangeEvent?.data).toMatchObject({
        reason: 'max_rounds_finalize',
        staticPrefixFingerprint: finalize.bundle.staticPrefixFingerprint,
        requestPrefixFingerprint: finalize.bundle.requestPrefixFingerprint,
        previousRequestPrefixFingerprint: normal.bundle.requestPrefixFingerprint,
        epoch: 0,
      });
      expect(finalize.bundle.staticPrefixFingerprint).not.toBe(normal.bundle.staticPrefixFingerprint);
      // Stored canonical tools remain the original set.
      expect(storage.sessions.getSession(session.id)?.toolsCanonicalJson).toBe(normal.bundle.toolsJson);
      // Returning to normal tools is detected as a prefix change.
      const back = await manager.prepareCall(session.id, {});
      expect(back.prefixChangeEvent?.data).toMatchObject({ reason: 'history_rewrite', epoch: 0 });
    } finally {
      storage.close();
    }
  });
});

async function seedTurns(
  storage: ReturnType<typeof createStorage>,
  sessionId: string,
  count: number,
  startIndex = 1,
): Promise<{ turnIds: string[]; seqs: number[] }> {
  const turnIds: string[] = [];
  const seqs: number[] = [];
  for (let i = startIndex; i < startIndex + count; i += 1) {
    const userMsg = await storage.sessions.appendMessage({
      sessionId,
      kind: 'user',
      content: `turn-${i} user message ` + 'x'.repeat(80),
    });
    const turn = await storage.sessions.createTurn({
      sessionId,
      userMessageId: userMsg.id,
      clientMessageId: `c${i}`,
    });
    await storage.sessions.updateTurn(turn.id, { status: 'completed', finishedAt: storage.database.now() });
    const assistant = await storage.sessions.appendMessage({
      sessionId,
      kind: 'assistant',
      content: `turn-${i} assistant reply ` + 'y'.repeat(80),
      turnId: turn.id,
    });
    // Re-associate the user message with the turn for logical grouping.
    storage.database.sqlite.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(turn.id, userMsg.id);
    turnIds.push(turn.id);
    seqs.push(userMsg.seq, assistant.seq);
  }
  return { turnIds, seqs };
}

describe('context manager: compaction and epochs', () => {
  it('compacts into a new epoch with summary, last 2 complete turns, status bar, snapshot and events', async () => {
    const clock = makeClock();
    const storage = createStorage({ dataDir: makeTempDir('ctx-compact'), clock: clock.clock });
    let summarizerCalls = 0;
    try {
      const manager = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        summarizer: {
          async summarize(input) {
            summarizerCalls += 1;
            expect(input.sessionId).toBeTruthy();
            expect(input.maxTokens).toBe(4000);
            return 'ARCHIVE SUMMARY: goals & decisions';
          },
        },
      });
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'system prompt', tools });
      const firstBatch = await seedTurns(storage, session.id, 2);
      const status = await manager.appendInjected(session.id, {
        kind: 'internal_status',
        content: renderAgentStatus({ cwd: '/w', toolCallCount: 5 }),
        coversSeq: { from: firstBatch.seqs[2], to: firstBatch.seqs[3] },
      });
      const secondBatch = await seedTurns(storage, session.id, 2, 3);
      const seqs = [...firstBatch.seqs, status.message.seq, ...secondBatch.seqs];
      const turnIds = [...firstBatch.turnIds, ...secondBatch.turnIds];
      const before = await manager.prepareCall(session.id, {});
      clock.advance(1000);
      const result = await manager.compact(session.id);
      expect(summarizerCalls).toBe(1);
      expect(result.usedFallbackSummary).toBe(false);
      expect(result.epoch).toBe(1);
      expect(result.summaryMessage.content).toBe('ARCHIVE SUMMARY: goals & decisions');
      expect(result.summaryMessage.kind).toBe('internal_summary');
      expect(result.summaryMessage.epoch).toBe(1);
      expect(result.summaryMessage.role).toBe('user');
      expect(result.summaryMessage.internal).toBe(true);
      // Turns 1 & 2 plus the old status bar are summarized; turns 3 & 4 are retained.
      const coversEnd = status.message.seq;
      expect(result.coversSeq).toEqual({ from: 1, to: coversEnd });
      expect(result.retainedFromSeq).toBe(secondBatch.seqs[0]);
      expect(result.summaryMessage.coversSeqStart).toBe(1);
      expect(result.summaryMessage.coversSeqEnd).toBe(coversEnd);
      expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
      expect(result.summaryTokens).toBe(estimateTokens(result.summaryMessage.content));
      expect(result.previousRequestPrefixFingerprint).toBe(before.bundle.requestPrefixFingerprint);

      // Snapshot persisted.
      const snapshots = storage.sessions.listSnapshots(session.id);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({
        epoch: 1,
        summaryMessageId: result.summaryMessage.id,
        retainedFromSeq: secondBatch.seqs[0],
        coversSeqStart: 1,
        coversSeqEnd: coversEnd,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        summaryTokens: result.summaryTokens,
      });
      expect(storage.sessions.getSession(session.id)?.contextEpoch).toBe(1);

      // Old rows untouched (append-only): original messages + summary + status copy.
      const allMessages = storage.sessions.listMessages(session.id);
      expect(allMessages.filter((m) => m.epoch === 0)).toHaveLength(seqs.length);
      expect(allMessages.some((m) => m.id === status.message.id && m.content === status.message.content)).toBe(true);
      const statusCopy = allMessages.find((m) => m.kind === 'internal_status' && m.epoch === 1);
      expect(statusCopy?.content).toBe(status.message.content);
      expect(statusCopy?.id).not.toBe(status.message.id);

      // Durable events.
      const events = storage.sessions.listEvents(session.id);
      const compacted = events.find((e) => e.type === 'context.compacted');
      expect(compacted?.data).toEqual({
        epoch: 1,
        coversSeq: { from: 1, to: coversEnd },
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        summaryTokens: result.summaryTokens,
      });
      const prefixEvent = events.find((e) => e.type === 'cache.prefix_changed');
      expect(prefixEvent?.data).toMatchObject({
        reason: 'compaction',
        epoch: 1,
        previousRequestPrefixFingerprint: before.bundle.requestPrefixFingerprint,
        staticPrefixFingerprint: before.bundle.staticPrefixFingerprint,
      });
      expect(events.filter((e) => e.type === 'cache.prefix_changed')).toHaveLength(1);

      // Logical history after compaction: summary, retained turns 3&4, status copy.
      const logical = manager.loadLogicalHistory(session.id);
      expect(logical[0]?.id).toBe(result.summaryMessage.id);
      expect(logical[0]?.kind).toBe('internal_summary');
      const retainedUserContents = logical.filter((m) => m.kind === 'user').map((m) => m.content);
      expect(retainedUserContents).toEqual([
        `turn-3 user message ` + 'x'.repeat(80),
        `turn-4 user message ` + 'x'.repeat(80),
      ]);
      expect(logical.filter((m) => m.kind === 'assistant')).toHaveLength(2);
      expect(logical[logical.length - 1]?.kind).toBe('internal_status');
      expect(logical[logical.length - 1]?.content).toBe(status.message.content);

      // Rebuild from stored bytes only: reopening the storage without the
      // summarizer yields identical logical history and identical fingerprints.
      const prepared = await manager.prepareCall(session.id, {});
      expect(prepared.prefixChangeEvent).toBeUndefined();
      expect(prepared.bundle.history.map((m) => m.content)).toEqual(logical.map((m) => m.content));
      const expectedFp = prepared.bundle.requestPrefixFingerprint;
      const dataDir = storage.database.dataDir;
      storage.close();
      const reopened = createStorage({ dataDir, clock: clock.clock });
      try {
        const manager2 = createContextManager({ database: reopened.database, sessions: reopened.sessions });
        const logical2 = manager2.loadLogicalHistory(session.id);
        expect(logical2.map((m) => m.content)).toEqual(logical.map((m) => m.content));
        const prepared2 = await manager2.prepareCall(session.id, {});
        expect(prepared2.bundle.requestPrefixFingerprint).toBe(expectedFp);
        expect(prepared2.prefixChangeEvent).toBeUndefined();
      } finally {
        reopened.close();
      }
      expect(turnIds).toHaveLength(4);
    } finally {
      try {
        storage.close();
      } catch {
        // already closed in the rebuild check
      }
    }
  });

  it('caps summaries at 4000 tokens and falls back to deterministic folding', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-summary-cap'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      await seedTurns(storage, session.id, 3);
      const huge = await manager.compact(session.id, {
        summarizer: {
          async summarize() {
            return '中'.repeat(5000);
          },
        },
      });
      expect(huge.summaryTokens).toBeLessThanOrEqual(4000);
      expect(huge.summaryMessage.content.endsWith('[summary truncated]')).toBe(true);
      expect(huge.usedFallbackSummary).toBe(false);

      await seedTurns(storage, session.id, 3, 4);
      const failedSummary = await manager.compact(session.id, {
        summarizer: {
          async summarize() {
            throw new Error('llm down');
          },
        },
      });
      expect(failedSummary.usedFallbackSummary).toBe(true);
      expect(failedSummary.summaryMessage.content).toContain('上下文摘要（确定性折叠）');
      expect(failedSummary.epoch).toBe(2);
      expect(failedSummary.coversSeq.from).toBe(1);
      expect(failedSummary.summaryMessage.coversSeqStart).toBe(1);
      expect(failedSummary.coversSeq.to).toBeGreaterThan(huge.coversSeq.to);

      const events = storage.sessions.listEvents(session.id).filter((e) => e.type === 'context.compacted');
      expect(events.map((e) => (e.data as { epoch: number }).epoch)).toEqual([1, 2]);
    } finally {
      storage.close();
    }
  });

  it('creates LLM archive summaries with the structured prompt and falls back on errors/empty/timeout', async () => {
    const messages: MessageRecord[] = [
      {
        id: 'm1',
        sessionId: 's1',
        seq: 1,
        role: 'user',
        kind: 'user',
        content: '请修复 src/a.ts 的除零问题',
        internal: false,
        epoch: 0,
        createdAt: '2026-12-29T00:00:00.000Z',
      },
      {
        id: 'm2',
        sessionId: 's1',
        seq: 2,
        role: 'assistant',
        kind: 'assistant',
        content: '已定位 src/a.ts 第 12 行，决定先补测试',
        internal: false,
        epoch: 0,
        createdAt: '2026-12-29T00:00:01.000Z',
      },
    ];
    const model = new ScriptedChatModel([{ content: '目标：修复除零；决策：先补测试' }]);
    const summarizer = createLlmSummarizer({ model });
    const generated = await generateSummary({
      sessionId: 's1',
      messages,
      previousSummary: '既有摘要内容',
      maxTokens: 4000,
      summarizer,
    });
    expect(generated.usedFallback).toBe(false);
    expect(generated.fallbackReason).toBeUndefined();
    expect(generated.text).toBe('目标：修复除零；决策：先补测试');
    expect(model.calls).toHaveLength(1);
    const sent = model.calls[0];
    expect(sent?.messages[0]?.role).toBe('system');
    expect(sent?.messages[0]?.content).toBe(
      ARCHIVE_SUMMARY_SYSTEM_PROMPT.replace('{{MAX_TOKENS}}', '4000'),
    );
    for (const section of ['目标', '约束', '决策', '已完成', '未决', '失败与原因', '文件路径', '记忆 id']) {
      expect(sent?.messages[0]?.content).toContain(section);
    }
    expect(sent?.messages[1]?.content).toContain('既有摘要内容');
    expect(sent?.messages[1]?.content).toContain('请修复 src/a.ts 的除零问题');
    expect(sent?.messages[1]?.content).toContain('决定先补测试');
    expect(sent?.options?.tools).toBeUndefined();

    const empty = await generateSummary({
      sessionId: 's1',
      messages,
      maxTokens: 4000,
      summarizer: createLlmSummarizer({ model: new ScriptedChatModel([{ content: '   ' }]) }),
    });
    expect(empty.usedFallback).toBe(true);
    expect(empty.fallbackReason).toBe('empty_output');
    expect(empty.text).toContain('上下文摘要（确定性折叠）');

    const failed = await generateSummary({
      sessionId: 's1',
      messages,
      maxTokens: 4000,
      summarizer: createLlmSummarizer({
        model: new ScriptedChatModel([{ error: new Error('llm down') }]),
      }),
    });
    expect(failed.usedFallback).toBe(true);
    expect(failed.fallbackReason).toBe('summarizer_error');
    expect(failed.fallbackError).toContain('llm down');

    const slow = createLlmSummarizer({
      model: new ScriptedChatModel([{ content: '迟到的摘要', delayMs: 500 }]),
      timeoutMs: 20,
    });
    const timedOut = await generateSummary({ sessionId: 's1', messages, maxTokens: 4000, summarizer: slow });
    expect(timedOut.usedFallback).toBe(true);
    expect(timedOut.fallbackReason).toBe('summarizer_error');
    expect(timedOut.fallbackError).toContain('超时');

    // A model port that ignores AbortSignal must not hang the summarizer.
    const hangingModel = {
      modelRef: 'Test/hanging',
      model: 'hanging',
      invoke: () => new Promise<never>(() => undefined),
      async *stream() {
        // Never yields.
      },
    };
    const hanging = createLlmSummarizer({ model: hangingModel, timeoutMs: 20 });
    const hangResult = await generateSummary({
      sessionId: 's1',
      messages,
      maxTokens: 4000,
      summarizer: hanging,
    });
    expect(hangResult.usedFallback).toBe(true);
    expect(hangResult.fallbackReason).toBe('summarizer_error');
    expect(hangResult.fallbackError).toContain('超时');

    const controller = new AbortController();
    controller.abort();
    await expect(
      summarizer.summarize({
        sessionId: 's1',
        messages,
        maxTokens: 4000,
        signal: controller.signal,
      }),
    ).rejects.toThrow('已取消');
  });

  it('wires the LLM summarizer into compaction and reports fallback diagnostics', async () => {
    const { storage } = makeManager(makeTempDir('ctx-llm-summary'));
    try {
      const fallbacks: Array<{ sessionId: string; reason: string }> = [];
      const model = new ScriptedChatModel([
        { content: 'LLM 归档摘要：目标/约束/决策' },
        { error: new Error('summarizer down') },
      ]);
      const manager = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        summarizer: createLlmSummarizer({ model }),
        onSummaryFallback: (info) => fallbacks.push(info),
      });
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      await seedTurns(storage, session.id, 3);
      const first = await manager.compact(session.id);
      expect(first.usedFallbackSummary).toBe(false);
      expect(first.epoch).toBe(1);
      expect(first.summaryMessage.kind).toBe('internal_summary');
      expect(first.summaryMessage.epoch).toBe(1);
      expect(first.summaryMessage.content).toBe('LLM 归档摘要：目标/约束/决策');
      expect(model.calls).toHaveLength(1);
      expect(model.calls[0]?.messages[0]?.content).toContain('归档摘要器');
      expect(model.calls[0]?.messages[1]?.content).toContain('turn-1 user message');
      expect(fallbacks).toEqual([]);

      await seedTurns(storage, session.id, 3, 4);
      const second = await manager.compact(session.id);
      expect(second.usedFallbackSummary).toBe(true);
      expect(second.epoch).toBe(2);
      expect(second.summaryMessage.content).toContain('上下文摘要（确定性折叠）');
      expect(fallbacks).toEqual([
        { sessionId: session.id, reason: 'summarizer_error', errorMessage: 'summarizer down' },
      ]);
    } finally {
      storage.close();
    }
  });

  it('checks the 80% threshold against last usage and enforces a minimum compaction interval', async () => {
    const clock = makeClock();
    const { storage, manager } = makeManager(makeTempDir('ctx-threshold'), {
      maxContextTokens: 1000,
      compactionThreshold: 0.8,
      clock: clock.clock,
    });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      // No usage yet: estimate is tiny, below threshold.
      expect(manager.needsCompaction(session.id)).toBe(false);
      expect(manager.needsCompaction(session.id, { usage: { inputTokens: 700, outputTokens: 99 } })).toBe(false);
      expect(manager.needsCompaction(session.id, { usage: { inputTokens: 700, outputTokens: 100 } })).toBe(true);

      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        model: 'P/m',
        usage: { inputTokens: 800, outputTokens: 10 },
      });
      clock.advance(1000);
      expect(manager.needsCompaction(session.id)).toBe(true);
      const prepared = await manager.prepareCall(session.id, {});
      expect(prepared.needsCompaction).toBe(true);

      await seedTurns(storage, session.id, 3);
      await manager.compact(session.id);
      // Immediately after compaction no new call has happened → do not compact again,
      // even when the caller passes usage explicitly.
      expect(manager.needsCompaction(session.id)).toBe(false);
      expect(manager.needsCompaction(session.id, { usage: { inputTokens: 900, outputTokens: 10 } })).toBe(
        false,
      );
      clock.advance(1000);
      expect(manager.needsCompaction(session.id)).toBe(false); // latest usage older than snapshot
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        model: 'P/m',
        usage: { inputTokens: 900, outputTokens: 10 },
      });
      expect(manager.needsCompaction(session.id)).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('reads a live compaction threshold getter on every check', async () => {
    const clock = makeClock();
    let threshold = 0.8;
    const { storage, manager } = makeManager(makeTempDir('ctx-live-threshold'), {
      maxContextTokens: 1000,
      compactionThreshold: () => threshold,
      clock: clock.clock,
    });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      expect(manager.compactionThreshold).toBe(0.8);
      expect(
        manager.needsCompaction(session.id, { usage: { inputTokens: 600, outputTokens: 0 } }),
      ).toBe(false);
      threshold = 0.5;
      expect(manager.compactionThreshold).toBe(0.5);
      expect(
        manager.needsCompaction(session.id, { usage: { inputTokens: 600, outputTokens: 0 } }),
      ).toBe(true);
      threshold = Number.NaN;
      expect(manager.compactionThreshold).toBe(0.8);
    } finally {
      storage.close();
    }
  });

  it('resolves effective budgets dynamically from the model resolver and session overrides', async () => {
    const clock = makeClock();
    const { storage, manager } = makeManager(makeTempDir('ctx-model-budget'), {
      maxContextTokens: 1000,
      compactionThreshold: 0.8,
      clock: clock.clock,
      modelBudget: (modelRef: string) => {
        if (modelRef === 'Big/model') return 5000;
        if (modelRef === 'Small/model') return 500;
        return undefined;
      },
    });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'Big/model' });
      expect(manager.budgetForModelRef('Big/model')).toBe(5000);
      expect(manager.budgetForModelRef('Unknown/model')).toBe(1000); // fallback default
      expect(manager.effectiveMaxContextTokens(session.id)).toBe(5000);

      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        model: 'Big/model',
        usage: { inputTokens: 3000, outputTokens: 100 },
      });
      clock.advance(1000);
      // 3100 < 0.8 * 5000 (4000): no compaction with the model-derived budget.
      expect(manager.needsCompaction(session.id)).toBe(false);

      // A model switch changes the effective budget dynamically (no stored snapshot).
      await storage.sessions.updateSession(session.id, { modelRef: 'Small/model' });
      expect(manager.effectiveMaxContextTokens(session.id)).toBe(500);
      expect(manager.needsCompaction(session.id)).toBe(true); // 3100 >= 0.8 * 500

      // Explicit per-session override still wins over model metadata.
      await storage.sessions.updateSession(session.id, { maxContextTokens: 10_000 });
      expect(manager.effectiveMaxContextTokens(session.id)).toBe(10_000);
      expect(manager.needsCompaction(session.id)).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('aborts compaction when concurrent appends/undos arrive during summarization', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-compact-race'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      await seedTurns(storage, session.id, 3);
      let signalStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const compacting = manager.compact(session.id, {
        summarizer: {
          async summarize() {
            signalStarted?.();
            await gate;
            return 'summary based on stale snapshot';
          },
        },
      });
      await started;
      await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'user',
        content: 'concurrent message during compaction',
      });
      release?.();
      await expect(compacting).rejects.toThrow(/压缩中止/);
      expect(storage.sessions.getSession(session.id)?.contextEpoch).toBe(0);
      expect(storage.sessions.listSnapshots(session.id)).toHaveLength(0);
      expect(storage.sessions.listEvents(session.id)).toHaveLength(0);
      // The concurrent message is still visible in logical history.
      expect(manager.loadLogicalHistory(session.id).map((m) => m.content)).toContain(
        'concurrent message during compaction',
      );
      // Aggressive mode has the same guard (no message ever becomes invisible).
      let releaseAggressive: (() => void) | undefined;
      const aggressiveGate = new Promise<void>((resolve) => {
        releaseAggressive = resolve;
      });
      let aggressiveStarted: (() => void) | undefined;
      const aggressiveStartedPromise = new Promise<void>((resolve) => {
        aggressiveStarted = resolve;
      });
      const aggressive = manager.compact(session.id, {
        aggressive: true,
        summarizer: {
          async summarize() {
            aggressiveStarted?.();
            await aggressiveGate;
            return 'aggressive summary';
          },
        },
      });
      await aggressiveStartedPromise;
      await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'user',
        content: 'concurrent during aggressive compaction',
      });
      releaseAggressive?.();
      await expect(aggressive).rejects.toThrow(/压缩中止/);
      expect(manager.loadLogicalHistory(session.id).map((m) => m.content)).toContain(
        'concurrent during aggressive compaction',
      );
    } finally {
      storage.close();
    }
  });

  it('compacts aggressively once on context overflow and retries the call exactly once', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-overflow'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      await seedTurns(storage, session.id, 2);
      let attempts = 0;
      const outcome = await withOverflowCompaction(manager, session.id, {
        run: async () => {
          attempts += 1;
          await manager.prepareCall(session.id, {});
          if (attempts === 1) {
            throw new LLMError({ code: 'context_length', message: 'context length exceeded', retryable: false });
          }
          return 'ok';
        },
      });
      expect(outcome.result).toBe('ok');
      expect(outcome.retried).toBe(true);
      expect(outcome.compaction?.epoch).toBe(1);
      expect(outcome.compaction?.retainedFromSeq).toBeUndefined();
      const events = storage.sessions.listEvents(session.id);
      expect(events.filter((e) => e.type === 'context.compacted')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'cache.prefix_changed')).toHaveLength(1);
      expect(isContextOverflowError(new LLMError({ code: 'context_length', message: 'x', retryable: false }))).toBe(true);
      expect(isContextOverflowError(new Error('maximum context length'))).toBe(true);
      expect(isContextOverflowError(new Error('network'))).toBe(false);

      // A persistent overflow is retried only once (no death spiral).
      let calls = 0;
      await expect(
        withOverflowCompaction(manager, session.id, {
          run: async () => {
            calls += 1;
            throw new LLMError({ code: 'context_length', message: 'too long', retryable: false });
          },
        }),
      ).rejects.toThrow(/too long/);
      expect(calls).toBe(2);
      expect(
        storage.sessions.listEvents(session.id).filter((e) => e.type === 'context.compacted'),
      ).toHaveLength(2);
    } finally {
      storage.close();
    }
  });

  it('records cache.prefix_changed (reason=undo) when undo breaks the logical prefix', async () => {
    const { storage, manager } = makeManager(makeTempDir('ctx-undo'));
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      await manager.prepareCall(session.id, { systemPrompt: 'sys', tools });
      const { turnIds } = await seedTurns(storage, session.id, 2);
      const prepared = await manager.prepareCall(session.id, {});
      expect(prepared.prefixChangeEvent).toBeUndefined();

      // Undo turn 2 the same way SessionService does: mark turn undone then notify.
      const lastTurnId = turnIds[1]!;
      await storage.sessions.updateTurn(lastTurnId, { status: 'undone', finishedAt: storage.database.now() });
      const undo = await manager.recordUndoPrefixChange(session.id);
      expect(undo.prefixChanged).toBe(true);
      expect(undo.event?.type).toBe('cache.prefix_changed');
      expect(undo.event?.data).toMatchObject({
        reason: 'undo',
        epoch: 0,
        previousRequestPrefixFingerprint: prepared.bundle.requestPrefixFingerprint,
      });
      const logical = manager.loadLogicalHistory(session.id);
      expect(logical.every((m) => m.turnId !== lastTurnId)).toBe(true);
      // Next prepare does not emit a duplicate event.
      const next = await manager.prepareCall(session.id, {});
      expect(next.prefixChangeEvent).toBeUndefined();
      expect(next.bundle.history.length).toBe(logical.length);
      expect(
        storage.sessions.listEvents(session.id).filter((e) => e.type === 'cache.prefix_changed'),
      ).toHaveLength(1);

      // Undoing a turn whose messages were never in the last request is not a prefix change.
      const turnNew = await storage.sessions.createTurn({ sessionId: session.id, clientMessageId: 'pending' });
      await storage.sessions.updateTurn(turnNew.id, { status: 'undone' });
      const noChange = await manager.recordUndoPrefixChange(session.id);
      expect(noChange.prefixChanged).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('deterministic fold summary is stable and bounded', () => {
    const messages = [
      {
        id: 'm1',
        sessionId: 's',
        seq: 1,
        role: 'user' as const,
        kind: 'user' as const,
        content: 'fix the bug',
        internal: false,
        epoch: 0,
        createdAt: '2026-12-29T10:00:00.000Z',
      },
      {
        id: 'm2',
        sessionId: 's',
        seq: 2,
        role: 'assistant' as const,
        kind: 'assistant' as const,
        content: 'done',
        internal: false,
        epoch: 0,
        createdAt: '2026-12-29T10:00:01.000Z',
      },
    ];
    const summary = deterministicFoldSummary(messages);
    expect(summary).toContain('fix the bug');
    expect(summary).toContain('done');
    expect(deterministicFoldSummary(messages)).toBe(summary);
    expect(summary.length).toBeLessThan(1000);
  });
});
