import { describe, expect, it } from 'vitest';
import {
  validateDurableEventContract,
  validateToolEventPairing,
  type DurableEventView,
} from '../src/eval/contract.js';

const TS = '2026-01-02T03:04:05.000Z';

function event(
  seq: number,
  type: DurableEventView['type'],
  data: unknown,
  extra: { sessionId?: string; runId?: string } = {},
): DurableEventView {
  return {
    seq,
    ts: TS,
    sessionId: extra.sessionId ?? 'sess-1',
    ...(extra.runId !== undefined ? { runId: extra.runId } : {}),
    type,
    data,
  };
}

describe('eval durable contract validation', () => {
  it('accepts monotonic unique per-session seq and paired run/terminal events', () => {
    const events = [
      event(1, 'run.started', { runId: 'run-1' }, { runId: 'run-1' }),
      event(2, 'tool.started', { toolCallId: 'call-1', tool: 'read_file' }, { runId: 'run-1' }),
      event(3, 'tool.completed', { toolCallId: 'call-1', ok: true }, { runId: 'run-1' }),
      event(4, 'run.completed', { runId: 'run-1' }, { runId: 'run-1' }),
      // Another session restarts its own sequence at 1.
      event(1, 'run.started', { runId: 'run-2' }, { sessionId: 'sess-2', runId: 'run-2' }),
      event(2, 'run.completed', { runId: 'run-2' }, { sessionId: 'sess-2', runId: 'run-2' }),
    ];
    expect(validateDurableEventContract(events)).toEqual([]);
    expect(validateToolEventPairing(events).problems).toEqual([]);
    expect(validateToolEventPairing(events).pairs).toBe(1);
  });

  it('rejects duplicate/non-monotonic seq and unpaired run ids within a session', () => {
    const duplicate = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-1' }, { runId: 'run-1' }),
      event(1, 'run.completed', { runId: 'run-1' }, { runId: 'run-1' }),
    ]);
    expect(duplicate.join('；')).toContain('seq=1 重复');

    const decreasing = validateDurableEventContract([
      event(2, 'run.started', { runId: 'run-1' }, { runId: 'run-1' }),
      event(1, 'run.completed', { runId: 'run-1' }, { runId: 'run-1' }),
    ]);
    expect(decreasing.join('；')).toContain('非单调递增');

    const missingStart = validateDurableEventContract([
      event(1, 'run.completed', { runId: 'run-orphan' }, { runId: 'run-orphan' }),
    ]);
    expect(missingStart.join('；')).toContain('缺少同会话 run.started');

    const missingTerminal = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-open' }, { runId: 'run-open' }),
    ]);
    expect(missingTerminal.join('；')).toContain('缺少终态事件');

    const mismatchedStart = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-a' }, { runId: 'run-b' }),
    ]);
    expect(mismatchedStart.join('；')).toContain('缺少匹配的 envelope/data runId');

    const duplicateStart = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-dup' }, { runId: 'run-dup' }),
      event(2, 'run.started', { runId: 'run-dup' }, { runId: 'run-dup' }),
      event(3, 'run.completed', { runId: 'run-dup' }, { runId: 'run-dup' }),
    ]);
    expect(duplicateStart.join('；')).toContain('run.started 重复');

    const duplicateTerminal = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-two-ends' }, { runId: 'run-two-ends' }),
      event(2, 'run.completed', { runId: 'run-two-ends' }, { runId: 'run-two-ends' }),
      event(3, 'run.failed', { runId: 'run-two-ends' }, { runId: 'run-two-ends' }),
    ]);
    expect(duplicateTerminal.join('；')).toContain('终态事件重复');

    const terminalWithoutEnvelopeRun = validateDurableEventContract([
      event(1, 'run.started', { runId: 'run-no-env' }, { runId: 'run-no-env' }),
      event(2, 'run.completed', { runId: 'run-no-env' }),
    ]);
    expect(terminalWithoutEnvelopeRun.join('；')).toContain('缺少匹配的 envelope runId');
  });

  it('rejects missing, duplicate, orphaned and out-of-order tool events', () => {
    const outOfOrder = validateToolEventPairing([
      event(1, 'tool.completed', { toolCallId: 'call-1' }),
      event(2, 'tool.started', { toolCallId: 'call-1' }),
    ]);
    expect(outOfOrder.problems.join('；')).toContain('未晚于 tool.started');

    const duplicate = validateToolEventPairing([
      event(1, 'tool.started', { toolCallId: 'call-1' }),
      event(2, 'tool.started', { toolCallId: 'call-1' }),
      event(3, 'tool.completed', { toolCallId: 'call-1' }),
    ]);
    expect(duplicate.problems.join('；')).toContain('tool.started 重复');

    const orphan = validateToolEventPairing([
      event(1, 'tool.completed', { toolCallId: 'call-2' }),
    ]);
    expect(orphan.problems.join('；')).toContain('孤立 tool.completed');

    // Same toolCallId in different sessions pairs independently.
    const crossSession = validateToolEventPairing([
      event(1, 'tool.started', { toolCallId: 'call-shared' }, { sessionId: 'sess-1' }),
      event(2, 'tool.completed', { toolCallId: 'call-shared' }, { sessionId: 'sess-1' }),
      event(1, 'tool.started', { toolCallId: 'call-shared' }, { sessionId: 'sess-2' }),
      event(2, 'tool.completed', { toolCallId: 'call-shared' }, { sessionId: 'sess-2' }),
    ]);
    expect(crossSession.problems).toEqual([]);
    expect(crossSession.pairs).toBe(2);
  });
});
