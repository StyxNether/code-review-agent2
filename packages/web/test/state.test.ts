import { describe, expect, it } from 'vitest';
import type { EphemeralEvent, EventEnvelope, SessionDetailResponse } from '@cra2/protocol';
import {
  applyDurableEvent,
  applyEphemeralEvent,
  createChatState,
  isReviewSessionDetail,
  messagesFromDetail,
  toolResultContent,
} from '../src/state';

function durable(seq: number, type: EventEnvelope['type'], data: unknown, runId?: string): EventEnvelope {
  return {
    seq,
    ts: '2026-12-29T00:00:00.000Z',
    sessionId: 'sess_1',
    ...(runId !== undefined ? { runId } : {}),
    type,
    data,
  };
}

describe('chat state reducer', () => {
  it('applies durable events in seq order and ignores duplicates/older seq', () => {
    let state = createChatState();
    state = applyDurableEvent(state, durable(1, 'run.started', { runId: 'run_1', kind: 'chat', model: 'm', permissionMode: 'ask' }, 'run_1'));
    expect(state.running).toBe(true);
    expect(state.activeRunId).toBe('run_1');
    state = applyDurableEvent(state, durable(2, 'tool.started', { toolCallId: 'c1', tool: 'write_file', argsSummary: 'path=a.txt' }, 'run_1'));
    expect(state.tools.c1?.tool).toBe('write_file');
    expect(state.tools.c1?.status).toBe('started');
    state = applyDurableEvent(state, durable(3, 'tool.completed', { toolCallId: 'c1', ok: true, durationMs: 12, preview: 'done' }, 'run_1'));
    expect(state.tools.c1?.status).toBe('completed');
    expect(state.tools.c1?.ok).toBe(true);
    expect(state.toolOrder).toEqual(['c1']);

    // Duplicate seq is ignored.
    const afterDuplicate = applyDurableEvent(state, durable(2, 'tool.started', { toolCallId: 'c2', tool: 'grep', argsSummary: '' }));
    expect(afterDuplicate).toBe(state);

    state = applyDurableEvent(state, durable(4, 'run.completed', { runId: 'run_1', finishReason: 'stop' }, 'run_1'));
    expect(state.running).toBe(false);
    expect(state.refreshRevision).toBe(1);
    expect(state.lastSeq).toBe(4);
  });

  it('clears partial streaming buffers when a run is cancelled/fails', () => {
    let state = createChatState();
    const delta: EphemeralEvent = {
      ts: '2026-12-29T00:00:00.000Z',
      sessionId: 'sess_1',
      runId: 'run_1',
      type: 'message.delta',
      messageId: 'msg_partial',
      data: { delta: '部分输出' },
    };
    state = applyEphemeralEvent(state, delta);
    expect(state.streaming.msg_partial?.text).toBe('部分输出');
    state = applyDurableEvent(state, durable(1, 'run.started', { runId: 'run_1', kind: 'chat', model: 'm', permissionMode: 'ask' }, 'run_1'));
    state = applyDurableEvent(state, durable(2, 'run.cancelled', { runId: 'run_1', reason: '用户取消' }, 'run_1'));
    expect(state.streaming).toEqual({});
    expect(state.running).toBe(false);
    expect(state.refreshRevision).toBe(1);
  });

  it('completes streamed messages and removes their streaming buffer', () => {
    let state = createChatState();
    const delta: EphemeralEvent = {
      ts: '2026-12-29T00:00:00.000Z',
      sessionId: 'sess_1',
      runId: 'run_1',
      type: 'message.delta',
      messageId: 'msg_a',
      data: { delta: '你好' },
    };
    state = applyEphemeralEvent(state, delta);
    state = applyEphemeralEvent(state, {
      ...delta,
      type: 'reasoning.delta',
      data: { delta: '思考' },
    });
    expect(state.streaming.msg_a).toEqual({ text: '你好', reasoning: '思考' });
    state = applyDurableEvent(
      state,
      durable(1, 'message.completed', { messageId: 'msg_a', role: 'assistant', content: '你好世界' }, 'run_1'),
    );
    expect(state.streaming.msg_a).toBeUndefined();
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.content).toBe('你好世界');

    // Ephemeral events never advance the durable sequence.
    expect(state.lastSeq).toBe(1);
  });

  it('tracks tool deltas, plans, status, usage and context notices', () => {
    let state = createChatState();
    state = applyEphemeralEvent(state, {
      ts: '2026-12-29T00:00:00.000Z',
      sessionId: 'sess_1',
      runId: 'run_1',
      type: 'tool.delta',
      toolCallId: 'c9',
      data: { stream: 'stdout', delta: 'line1\n' },
    });
    expect(state.tools.c9?.liveOutput).toBe('line1\n');
    state = applyDurableEvent(state, durable(1, 'plan.updated', { items: [{ id: 'p1', title: '修复', status: 'pending' }] }));
    expect(state.plan).toHaveLength(1);
    state = applyDurableEvent(
      state,
      durable(2, 'status.updated', {
        status: { round: 2, maxRounds: 10, toolCallCount: 1, contextTokens: 500, maxContextTokens: 1000, pendingApprovals: 0, cwd: '/w' },
      }),
    );
    expect(state.status?.round).toBe(2);
    state = applyDurableEvent(
      state,
      durable(3, 'usage.updated', { runId: 'run_1', usage: { inputTokens: 1, outputTokens: 1 }, sessionTotals: { calls: 1, inputTokens: 100, outputTokens: 20, cachedTokens: 40, cacheHitRate: 0.4 } }),
    );
    expect(state.usage?.calls).toBe(1);
    state = applyDurableEvent(
      state,
      durable(4, 'context.compacted', { epoch: 1, coversSeq: { from: 1, to: 3 }, tokensBefore: 900, tokensAfter: 300, summaryTokens: 100 }),
    );
    expect(state.notices.at(-1)?.text).toContain('epoch 1');
    state = applyDurableEvent(
      state,
      durable(5, 'cache.prefix_changed', { reason: 'compaction', staticPrefixFingerprint: 'a', requestPrefixFingerprint: 'b', epoch: 1 }),
    );
    expect(state.notices.at(-1)?.text).toContain('compaction');
    state = applyDurableEvent(state, durable(6, 'approval.requested', { approvalId: 'a1' }));
    expect(state.approvalsRevision).toBe(1);
    state = applyDurableEvent(
      state,
      durable(7, 'approval.resolved', { approvalId: 'a1', toolCallId: 'c1', status: 'approved' }, 'run_1'),
    );
    expect(state.approvalsRevision).toBe(2);
    expect(state.refreshRevision).toBe(1);
    state = applyDurableEvent(state, durable(8, 'permission.mode_changed', { from: 'ask', to: 'auto', changedBy: 'user' }));
    expect(state.refreshRevision).toBe(2);
  });

  it('identifies review sessions from review runs or persisted review records', () => {
    const detail = (runs: Array<{ kind: 'chat' | 'review' }>, reviews: unknown[]) =>
      ({ runs, reviews }) as unknown as Pick<SessionDetailResponse, 'runs' | 'reviews'>;
    expect(isReviewSessionDetail(detail([{ kind: 'review' }], []))).toBe(true);
    expect(isReviewSessionDetail(detail([{ kind: 'chat' }], [{ id: 'rev_1' }]))).toBe(true);
    expect(isReviewSessionDetail(detail([{ kind: 'chat' }], []))).toBe(false);
    expect(isReviewSessionDetail(detail([], []))).toBe(false);
  });

  it('projects persisted session detail messages, hiding internal injections', () => {
    const detail = {
      session: {},
      messages: [
        { id: 'm1', sessionId: 's', seq: 1, role: 'user', kind: 'user', content: 'hi', internal: false, epoch: 0, createdAt: '2026-12-29T00:00:00.000Z' },
        { id: 'm2', sessionId: 's', seq: 2, role: 'user', kind: 'internal_status', content: '<agent_status/>', internal: true, epoch: 0, createdAt: '2026-12-29T00:00:00.000Z' },
        { id: 'm3', sessionId: 's', seq: 3, role: 'assistant', kind: 'assistant', content: 'ok', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }], internal: false, epoch: 0, createdAt: '2026-12-29T00:00:00.000Z' },
        { id: 'm4', sessionId: 's', seq: 4, role: 'tool', kind: 'tool', content: 'file body', toolCallId: 'c1', internal: false, epoch: 0, createdAt: '2026-12-29T00:00:00.000Z' },
      ],
    } as unknown as SessionDetailResponse;
    const messages = messagesFromDetail(detail);
    expect(messages.map((message) => message.id)).toEqual(['m1', 'm3', 'm4']);
    expect(toolResultContent(messages, 'c1')).toBe('file body');
  });
});
