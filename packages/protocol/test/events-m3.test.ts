import { describe, expect, it } from 'vitest';
import {
  CachePrefixChangedDataSchema,
  ContextCompactedDataSchema,
  DURABLE_EVENT_PAYLOAD_SCHEMAS,
  DURABLE_EVENT_TYPES,
  DurableEventEnvelopeSchema,
  EPHEMERAL_EVENT_PAYLOAD_SCHEMAS,
  EPHEMERAL_EVENT_TYPES,
  EphemeralEventSchema,
  MemoryCandidateSchema,
  MemoryEventSchema,
  MessageCompletedDataSchema,
  PersistedMessageSchema,
  StatusUpdatedDataSchema,
  ToolCompletedDataSchema,
  ToolStartedDataSchema,
  UsageUpdatedDataSchema,
} from '../src/index.js';

const ts = '2026-12-29T10:00:00.000Z';

describe('durable vs ephemeral event protocol', () => {
  it('separates durable and ephemeral event types', () => {
    expect(DURABLE_EVENT_TYPES).not.toContain('message.delta');
    expect(DURABLE_EVENT_TYPES).not.toContain('reasoning.delta');
    expect(DURABLE_EVENT_TYPES).not.toContain('tool.delta');
    expect(EPHEMERAL_EVENT_TYPES).toEqual(['message.delta', 'reasoning.delta', 'tool.delta']);
    expect(Object.keys(DURABLE_EVENT_PAYLOAD_SCHEMAS).sort()).toEqual([...DURABLE_EVENT_TYPES].sort());
    expect(Object.keys(EPHEMERAL_EVENT_PAYLOAD_SCHEMAS).sort()).toEqual([...EPHEMERAL_EVENT_TYPES].sort());
  });

  it('validates durable envelopes with seq and ephemeral envelopes without seq', () => {
    const durable = {
      seq: 0,
      ts,
      sessionId: 's1',
      type: 'run.started',
      data: { runId: 'r1', kind: 'chat', model: 'P/m', permissionMode: 'auto' },
    };
    expect(DurableEventEnvelopeSchema.safeParse(durable).success).toBe(true);
    expect(DurableEventEnvelopeSchema.safeParse({ ...durable, seq: -1 }).success).toBe(false);
    expect(DurableEventEnvelopeSchema.safeParse({ ...durable, type: 'message.delta' }).success).toBe(false);

    const ephemeral = {
      ts,
      sessionId: 's1',
      runId: 'r1',
      type: 'message.delta',
      messageId: 'm1',
      data: { delta: 'hi' },
    };
    expect(EphemeralEventSchema.safeParse(ephemeral).success).toBe(true);
    expect(EphemeralEventSchema.safeParse({ ...ephemeral, seq: 1 }).success).toBe(false);
    // message.delta requires messageId
    const { messageId: _messageId, ...withoutMessageId } = ephemeral;
    expect(EphemeralEventSchema.safeParse(withoutMessageId).success).toBe(false);
    // tool.delta requires toolCallId
    expect(
      EphemeralEventSchema.safeParse({
        ts,
        sessionId: 's1',
        runId: 'r1',
        type: 'tool.delta',
        data: { stream: 'stdout', delta: 'x' },
      }).success,
    ).toBe(false);
    expect(
      EphemeralEventSchema.safeParse({
        ts,
        sessionId: 's1',
        runId: 'r1',
        type: 'tool.delta',
        toolCallId: 'call-1',
        data: { stream: 'stdout', delta: 'x' },
      }).success,
    ).toBe(true);
    // reasoning delta requires messageId and no seq
    expect(
      EphemeralEventSchema.safeParse({
        ts,
        sessionId: 's1',
        runId: 'r1',
        type: 'reasoning.delta',
        messageId: 'm1',
        data: { delta: 'think' },
      }).success,
    ).toBe(true);
  });

  it('validates durable payload schemas listed in Design §12.3', () => {
    const payloads: Record<string, unknown> = {
      'message.completed': { messageId: 'm1', role: 'assistant', content: 'done', stopReason: 'stop' },
      'tool.started': { toolCallId: 'c1', tool: 'read_file', argsSummary: '{"path":"a.ts"}' },
      'tool.completed': { toolCallId: 'c1', ok: true, durationMs: 12 },
      'context.compacted': {
        epoch: 1,
        coversSeq: { from: 1, to: 10 },
        tokensBefore: 9000,
        tokensAfter: 3000,
        summaryTokens: 700,
      },
      'cache.prefix_changed': {
        reason: 'compaction',
        staticPrefixFingerprint: 'a'.repeat(64),
        requestPrefixFingerprint: 'b'.repeat(64),
        previousRequestPrefixFingerprint: 'c'.repeat(64),
        epoch: 1,
      },
      'usage.updated': {
        runId: 'r1',
        callIndex: 0,
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80, cacheHitRate: 0.8 },
      },
      'approval.requested': {
        approvalId: 'a1',
        toolCallId: 'c1',
        tool: 'run_command',
        risk: { level: 'medium', reasons: ['执行仓库代码'] },
        timeoutMs: 600000,
      },
      'status.updated': {
        status: { cwd: '/w', toolCallCount: 3, plan: [{ id: '1', title: 'x', status: 'pending' }] },
        messageSeq: 4,
      },
      'memory.updated': { action: 'created', memoryId: 'mem_1', scope: 'project', quarantined: true },
      'turn.undone': { turnId: 't1', restoredFileChanges: [{ path: 'a.ts', action: 'restored' }] },
    };
    for (const [type, data] of Object.entries(payloads)) {
      const schema = DURABLE_EVENT_PAYLOAD_SCHEMAS[type as keyof typeof DURABLE_EVENT_PAYLOAD_SCHEMAS];
      expect(schema, type).toBeDefined();
      expect(schema.safeParse(data).success, type).toBe(true);
    }
  });

  it('rejects invalid payloads', () => {
    expect(MessageCompletedDataSchema.safeParse({ messageId: 'm1', role: 'bot', content: '' }).success).toBe(
      false,
    );
    expect(ToolStartedDataSchema.safeParse({ toolCallId: 'c1', tool: 'x' }).success).toBe(false);
    expect(ToolCompletedDataSchema.safeParse({ toolCallId: 'c1', ok: true, durationMs: -1 }).success).toBe(
      false,
    );
    expect(UsageUpdatedDataSchema.safeParse({ runId: 'r1', usage: { inputTokens: -1 } }).success).toBe(false);
    expect(
      ContextCompactedDataSchema.safeParse({
        epoch: 1,
        coversSeq: { from: 5, to: 2 },
        tokensBefore: 10,
        tokensAfter: 5,
        summaryTokens: 2,
      }).success,
    ).toBe(true); // range ordering enforced by ring logic, not the schema
    expect(
      CachePrefixChangedDataSchema.safeParse({
        reason: 'unknown',
        staticPrefixFingerprint: 'a',
        requestPrefixFingerprint: 'b',
        epoch: 0,
      }).success,
    ).toBe(false);
    expect(StatusUpdatedDataSchema.safeParse({ status: { pendingApprovals: -1 } }).success).toBe(false);
  });
});

describe('M3 memory and message DTOs', () => {
  it('validates memory candidates with optional key/importance/ttl', () => {
    const minimal = MemoryCandidateSchema.parse({
      kind: 'semantic',
      scope: 'user',
      content: '偏好中文回答',
      evidence: ['用户原话：以后用中文'],
    });
    expect(minimal.key).toBeUndefined();
    expect(minimal.importance).toBeUndefined();
    const full = MemoryCandidateSchema.parse({
      kind: 'procedural',
      scope: 'project',
      key: 'project.package-manager',
      content: '使用 pnpm',
      evidence: ['file:package.json'],
      importance: 0.9,
      ttl: 3600,
    });
    expect(full.ttl).toBe(3600);
    expect(
      MemoryCandidateSchema.safeParse({ kind: 'semantic', scope: 'user', content: 'x', evidence: [] }).success,
    ).toBe(false);
    expect(
      MemoryCandidateSchema.safeParse({
        kind: 'semantic',
        scope: 'user',
        content: 'x',
        evidence: ['e'],
        ttl: 0,
      }).success,
    ).toBe(false);
  });

  it('validates memory events and persisted messages', () => {
    const event = MemoryEventSchema.parse({
      id: 'mev_1',
      memoryId: 'mem_1',
      action: 'created',
      actor: 'user',
      createdAt: ts,
      after: { key: 'k' },
    });
    expect(event.action).toBe('created');
    expect(
      MemoryEventSchema.safeParse({ id: 'm', memoryId: 'x', action: 'nope', actor: 'u', createdAt: ts }).success,
    ).toBe(false);

    const message = PersistedMessageSchema.parse({
      id: 'msg_1',
      sessionId: 's1',
      seq: 1,
      role: 'user',
      kind: 'internal_status',
      content: '<agent_status>...</agent_status>',
      internal: true,
      epoch: 0,
      coversSeqStart: 0,
      coversSeqEnd: 0,
      createdAt: ts,
    });
    expect(message.internal).toBe(true);
    expect(
      PersistedMessageSchema.safeParse({ ...message, kind: 'internal_unknown' }).success,
    ).toBe(false);
  });
});
