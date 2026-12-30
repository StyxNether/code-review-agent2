import type { DurableEventType } from '@cra2/protocol';

/** Durable event slice used by eval contract checks. */
export interface DurableEventView {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: DurableEventType;
  data: unknown;
}

const TERMINAL_RUN_EVENTS = new Set<DurableEventType>(['run.completed', 'run.failed', 'run.cancelled']);

function scopedKey(sessionId: string, value: string): string {
  return `${sessionId}\u0000${value}`;
}

function pushAt(map: Map<string, number[]>, key: string, value: number): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [value]);
  } else {
    existing.push(value);
  }
}

/**
 * Validates durable event ordering and run pairing beyond the payload schemas:
 * seq must be unique and strictly increasing within each session, and every
 * run-scoped event must pair one-to-one with a run.started/terminal event in
 * that session.
 */
export function validateDurableEventContract(events: readonly DurableEventView[]): string[] {
  const problems: string[] = [];
  const seenSeq = new Set<string>();
  const lastSeq = new Map<string, number>();
  for (const event of events) {
    if (!Number.isInteger(event.seq) || event.seq < 0) {
      problems.push(`session=${event.sessionId} seq 不是非负整数：${String(event.seq)}`);
      continue;
    }
    const key = scopedKey(event.sessionId, String(event.seq));
    if (seenSeq.has(key)) {
      problems.push(`session=${event.sessionId} seq=${String(event.seq)} 重复`);
    }
    seenSeq.add(key);
    const previous = lastSeq.get(event.sessionId);
    if (previous !== undefined && event.seq < previous) {
      problems.push(
        `session=${event.sessionId} seq 非单调递增：${String(event.seq)} 出现在 ${String(previous)} 之后`,
      );
    }
    lastSeq.set(event.sessionId, event.seq);
  }

  const runStarts = new Map<string, number[]>();
  const runTerminals = new Map<string, number[]>();
  for (const event of events) {
    const data = event.data as { runId?: unknown } | undefined;
    const dataRunId = typeof data?.runId === 'string' && data.runId !== '' ? data.runId : undefined;
    if (event.type === 'run.started') {
      if (event.runId === undefined || dataRunId === undefined || event.runId !== dataRunId) {
        problems.push(`seq=${String(event.seq)} run.started 缺少匹配的 envelope/data runId`);
      } else {
        pushAt(runStarts, scopedKey(event.sessionId, event.runId), event.seq);
      }
    }
    if (TERMINAL_RUN_EVENTS.has(event.type)) {
      if (dataRunId === undefined) {
        problems.push(`seq=${String(event.seq)} ${event.type} 缺少 data.runId`);
      } else {
        if (event.runId !== dataRunId) {
          problems.push(
            `seq=${String(event.seq)} ${event.type} 缺少匹配的 envelope runId（期望 ${dataRunId}）`,
          );
        }
        pushAt(runTerminals, scopedKey(event.sessionId, dataRunId), event.seq);
      }
    }
  }

  for (const event of events) {
    if (event.runId === undefined) {
      continue;
    }
    const key = scopedKey(event.sessionId, event.runId);
    const startSeqs = runStarts.get(key);
    if (startSeqs === undefined || startSeqs.length === 0) {
      problems.push(
        `seq=${String(event.seq)} ${event.type} 的 runId=${event.runId} 缺少同会话 run.started`,
      );
    } else if (event.seq < (startSeqs[0] ?? 0)) {
      problems.push(
        `seq=${String(event.seq)} ${event.type} 出现在 run.started(seq=${String(startSeqs[0] ?? 0)}) 之前`,
      );
    }
  }

  const runKeys = new Set([...runStarts.keys(), ...runTerminals.keys()]);
  for (const key of runKeys) {
    const [sessionId, runId] = key.split('\u0000');
    const startSeqs = runStarts.get(key) ?? [];
    const terminalSeqs = runTerminals.get(key) ?? [];
    if (startSeqs.length > 1) {
      problems.push(
        `session=${sessionId ?? ''} runId=${runId ?? ''} run.started 重复（${String(startSeqs.length)} 次）`,
      );
    }
    if (startSeqs.length > 0) {
      if (terminalSeqs.length === 0) {
        problems.push(`session=${sessionId ?? ''} runId=${runId ?? ''} 缺少终态事件`);
      } else if (terminalSeqs.length > 1) {
        problems.push(
          `session=${sessionId ?? ''} runId=${runId ?? ''} 终态事件重复（${String(terminalSeqs.length)} 次）`,
        );
      }
      const startSeq = startSeqs[0];
      const terminalSeq = terminalSeqs[0];
      if (startSeq !== undefined && terminalSeq !== undefined && terminalSeq < startSeq) {
        problems.push(`session=${sessionId ?? ''} runId=${runId ?? ''} 终态事件先于 run.started`);
      }
    }
  }
  return problems;
}

export interface ToolEventPairingResult {
  pairs: number;
  problems: string[];
}

/**
 * Validates tool.started/tool.completed pairing per session, uniqueness, and
 * that each completion follows its start in durable sequence order.
 */
export function validateToolEventPairing(events: readonly DurableEventView[]): ToolEventPairingResult {
  const starts = new Map<string, number[]>();
  const completions = new Map<string, number[]>();
  const problems: string[] = [];
  for (const event of events) {
    if (event.type !== 'tool.started' && event.type !== 'tool.completed') {
      continue;
    }
    const data = event.data as { toolCallId?: unknown } | undefined;
    const toolCallId = data?.toolCallId;
    if (typeof toolCallId !== 'string' || toolCallId === '') {
      problems.push(`session=${event.sessionId} seq=${String(event.seq)} 缺少有效 toolCallId`);
      continue;
    }
    const key = scopedKey(event.sessionId, toolCallId);
    const target = event.type === 'tool.started' ? starts : completions;
    const existing = target.get(key);
    if (existing === undefined) {
      target.set(key, [event.seq]);
    } else {
      existing.push(event.seq);
    }
  }

  let pairs = 0;
  for (const [key, startSeqs] of starts) {
    const [sessionId, toolCallId] = key.split('\u0000');
    const completeSeqs = completions.get(key) ?? [];
    if (startSeqs.length !== 1) {
      problems.push(
        `session=${sessionId ?? ''} tool.started 重复 toolCallId=${toolCallId ?? ''}（${String(startSeqs.length)} 次）`,
      );
    }
    if (completeSeqs.length === 0) {
      problems.push(
        `session=${sessionId ?? ''} 缺少 tool.completed：${toolCallId ?? ''}`,
      );
    } else if (completeSeqs.length !== 1) {
      problems.push(
        `session=${sessionId ?? ''} tool.completed 重复 toolCallId=${toolCallId ?? ''}（${String(completeSeqs.length)} 次）`,
      );
    } else if (startSeqs.length === 1) {
      const startSeq = startSeqs[0] ?? 0;
      const completeSeq = completeSeqs[0] ?? 0;
      if (completeSeq <= startSeq) {
        problems.push(
          `session=${sessionId ?? ''} tool.completed 未晚于 tool.started：${toolCallId ?? ''}（started seq=${String(startSeq)}，completed seq=${String(completeSeq)}）`,
        );
      } else {
        pairs += 1;
      }
    }
  }
  for (const key of completions.keys()) {
    if (!starts.has(key)) {
      const [sessionId, toolCallId] = key.split('\u0000');
      problems.push(
        `session=${sessionId ?? ''} 孤立 tool.completed：${toolCallId ?? ''}`,
      );
    }
  }
  return { pairs, problems };
}
