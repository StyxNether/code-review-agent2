import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  api,
  createTestServer,
  durableFrameOfType,
  jsonOf,
  ScriptedServerModel,
  SseReader,
  writeValidModels,
} from './helpers.js';
import type { ServerApp } from '../src/index.js';

interface ErrorEnvelopeShape {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

interface FrameEnvelope {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: string;
  data: Record<string, unknown>;
}

async function setupSession(
  server: ServerApp,
  workspaceDir: string,
  permissionMode: 'ask' | 'auto' | 'full' = 'ask',
): Promise<{ workspaceId: string; sessionId: string }> {
  const workspace = await jsonOf<{ workspace: { id: string } }>(
    await api(server, '/api/workspaces', { method: 'POST', json: { path: workspaceDir } }),
  );
  const session = await jsonOf<{ session: { id: string } }>(
    await api(server, '/api/sessions', {
      method: 'POST',
      json: { workspaceId: workspace.workspace.id, title: '流式测试', permissionMode },
    }),
  );
  return { workspaceId: workspace.workspace.id, sessionId: session.session.id };
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 8_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe('server chat/Sse/approval contract', () => {
  it('streams durable + ephemeral events, enforces idempotency/409, undo, cancel and export', async () => {
    const model = new ScriptedServerModel([
      {
        kind: 'tool',
        text: '我先创建文件。',
        toolCalls: [
          {
            id: 'call_write_1',
            name: 'write_file',
            args: { path: 'hello.txt', content: 'hello from agent\n', purpose: '写示例文件' },
          },
        ],
      },
      { kind: 'text', text: '已完成写入。' },
      { kind: 'text', text: '第二轮回复。' },
      {
        kind: 'tool',
        text: '需要再写一个文件。',
        toolCalls: [
          {
            id: 'call_write_2',
            name: 'write_file',
            args: { path: 'second.txt', content: 'second\n', purpose: '第二轮写文件' },
          },
        ],
      },
      { kind: 'text', text: '不应到达的第三轮回复。' },
    ]);
    const t = await createTestServer({ model });
    try {
      await writeValidModels(t.server);
      const { sessionId } = await setupSession(t.server, t.workspaceDir, 'ask');

      const badAfter = await api(t.server, `/api/sessions/${sessionId}/stream?after=abc`);
      expect(badAfter.status).toBe(400);
      expect((await jsonOf<ErrorEnvelopeShape>(badAfter)).error.code).toBe('invalid_query');

      const streamResponse = await api(t.server, `/api/sessions/${sessionId}/stream?after=0`);
      expect(streamResponse.status).toBe(200);
      expect(streamResponse.headers.get('content-type')).toContain('text/event-stream');
      const reader = await SseReader.open(streamResponse);

      const sent = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '请写入 hello.txt', clientMessageId: 'msg-1' },
      });
      expect(sent.status).toBe(202);
      const sentBody = await jsonOf<{ runId: string; turnId: string; userMessageSeq: number }>(sent);
      expect(sentBody.runId).toBeTruthy();
      expect(sentBody.turnId).toBeTruthy();
      expect(sentBody.userMessageSeq).toBeGreaterThan(0);
      const runId = sentBody.runId;

      const approvalFrame = await durableFrameOfType(reader, 'approval.requested');
      const approvalEnvelope = approvalFrame.data as FrameEnvelope;
      expect(approvalEnvelope.runId).toBe(runId);
      const approvalData = approvalEnvelope.data as {
        approvalId: string;
        toolCallId: string;
        tool: string;
        purpose?: string;
        preview?: { kind: string; content: string };
        risk: { level: string; reasons: string[] };
      };
      expect(approvalData.tool).toBe('write_file');
      expect(approvalData.toolCallId).toBe('call_write_1');
      expect(approvalData.purpose).toBe('写示例文件');
      expect(approvalData.preview?.content).toContain('hello from agent');
      expect(approvalData.risk.level).toBe('medium');
      const approvalId = approvalData.approvalId;

      // Duplicate clientMessageId while the run is active returns the original turn.
      const duplicateDuringRun = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '请写入 hello.txt', clientMessageId: 'msg-1' },
      });
      expect(duplicateDuringRun.status).toBe(200);
      expect(await jsonOf(duplicateDuringRun)).toMatchObject({
        runId,
        turnId: sentBody.turnId,
        duplicate: true,
      });

      // A second concurrent message is rejected with 409.
      const concurrent = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '另一个消息', clientMessageId: 'msg-other' },
      });
      expect(concurrent.status).toBe(409);
      expect((await jsonOf<ErrorEnvelopeShape>(concurrent)).error.code).toBe('run_active');

      const pending = await jsonOf<{ approvals: Array<{ id: string; status: string }> }>(
        await api(t.server, `/api/approvals?status=pending&sessionId=${sessionId}`),
      );
      expect(pending.approvals.some((approval) => approval.id === approvalId)).toBe(true);

      const decision = await api(t.server, `/api/approvals/${approvalId}/decision`, {
        method: 'POST',
        json: { allow: true, scope: 'once' },
      });
      expect(decision.status).toBe(200);
      const decisionBody = await jsonOf<{
        approval: { status: string; decision?: { allow: boolean; scope: string; decidedBy: string } };
      }>(decision);
      expect(decisionBody.approval.status).toBe('approved');
      expect(decisionBody.approval.decision).toMatchObject({ allow: true, scope: 'once', decidedBy: 'user' });

      const repeatedDecision = await api(t.server, `/api/approvals/${approvalId}/decision`, {
        method: 'POST',
        json: { allow: true, scope: 'once' },
      });
      expect(repeatedDecision.status).toBe(409);
      expect((await jsonOf<ErrorEnvelopeShape>(repeatedDecision)).error.code).toBe('approval_already_resolved');

      const completedFrame = await durableFrameOfType(reader, 'run.completed');
      const completedEnvelope = completedFrame.data as FrameEnvelope;
      expect(completedEnvelope.runId).toBe(runId);

      // Tool completed and approval resolved events were persisted in order.
      expect(reader.all.some((frame) => frame.event === 'tool.started')).toBe(true);
      expect(reader.all.some((frame) => frame.event === 'tool.completed')).toBe(true);
      expect(reader.all.some((frame) => frame.event === 'approval.resolved')).toBe(true);
      const durableFrames = reader.all.filter((frame) => frame.id !== undefined);
      const durableSeqs = durableFrames.map((frame) => Number(frame.id));
      expect(durableSeqs).toEqual([...durableSeqs].sort((a, b) => a - b));
      expect(new Set(durableSeqs).size).toBe(durableSeqs.length);

      // Ephemeral deltas carry no SSE id and no seq.
      const deltaFrames = reader.all.filter((frame) => frame.event === 'message.delta');
      expect(deltaFrames.length).toBeGreaterThan(0);
      for (const frame of deltaFrames) {
        expect(frame.id).toBeUndefined();
        const payload = frame.data as { seq?: unknown; messageId?: string; data?: { delta?: string } };
        expect(payload.seq).toBeUndefined();
        expect(typeof payload.messageId).toBe('string');
        expect(typeof payload.data?.delta).toBe('string');
      }

      expect(readFileSync(path.join(t.workspaceDir, 'hello.txt'), 'utf8')).toBe('hello from agent\n');

      const detail = await jsonOf<{
        messages: Array<{ role: string; content: string }>;
        runs: Array<{ id: string; status: string; usageSummary?: { calls: number } }>;
        changes: Array<{ path: string; kind: string; diff: string; addedLines: number }>;
        callUsage: Array<{ cachedTokens?: number }>;
      }>(await api(t.server, `/api/sessions/${sessionId}`));
      expect(detail.runs).toHaveLength(1);
      expect(detail.runs[0]?.status).toBe('completed');
      expect(detail.messages.some((message) => message.role === 'assistant' && message.content.includes('已完成写入'))).toBe(
        true,
      );
      const change = detail.changes.find((entry) => entry.path === 'hello.txt');
      expect(change?.kind).toBe('create');
      expect(change?.diff).toContain('+hello from agent');
      expect(change?.addedLines).toBeGreaterThan(0);
      expect(detail.callUsage.length).toBeGreaterThanOrEqual(2);
      expect(detail.callUsage[0]?.cachedTokens).toBe(40);

      const eventsResponse = await api(t.server, `/api/sessions/${sessionId}/events?after=0`);
      const eventsBody = await jsonOf<{
        events: Array<{ seq: number; type: string }>;
        latestSeq: number;
      }>(eventsResponse);
      const eventSeqs = eventsBody.events.map((event) => event.seq);
      expect(eventSeqs).toEqual([...eventSeqs].sort((a, b) => a - b));
      expect(eventsBody.events.some((event) => event.type === 'message.delta')).toBe(false);
      expect(eventsBody.events.some((event) => event.type === 'run.started')).toBe(true);
      expect(eventsBody.latestSeq).toBe(eventSeqs.at(-1));

      // Undo restores (deletes) the created file and appends turn.undone.
      const undo = await api(t.server, `/api/sessions/${sessionId}/undo`, {
        method: 'POST',
        json: { restoreFiles: true },
      });
      expect(undo.status).toBe(200);
      const undoBody = await jsonOf<{
        undone: boolean;
        turn: { status: string };
        restoredFileChanges?: Array<{ path: string; action: string }>;
      }>(undo);
      expect(undoBody.undone).toBe(true);
      expect(undoBody.turn.status).toBe('undone');
      expect(undoBody.restoredFileChanges?.[0]?.action).toBe('deleted');
      expect(existsSync(path.join(t.workspaceDir, 'hello.txt'))).toBe(false);
      const undoneFrame = await reader.waitFor((frame) => frame.event === 'turn.undone');
      expect(Number(undoneFrame.id)).toBeGreaterThan(completedEnvelope.seq);

      // Second turn after undo.
      const second = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '第二轮', clientMessageId: 'msg-2' },
      });
      expect(second.status).toBe(202);
      const secondBody = await jsonOf<{ runId: string; turnId: string }>(second);
      const secondCompleted = await reader.waitFor(
        (frame) =>
          frame.event === 'run.completed' &&
          (frame.data as FrameEnvelope).runId === secondBody.runId,
      );
      expect(secondCompleted.id).toBeDefined();

      // Idempotent replay after completion does not create a new run.
      const duplicateAfter = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '第二轮', clientMessageId: 'msg-2' },
      });
      expect(duplicateAfter.status).toBe(200);
      expect(await jsonOf(duplicateAfter)).toMatchObject({
        runId: secondBody.runId,
        turnId: secondBody.turnId,
        duplicate: true,
      });
      const afterDuplicate = await jsonOf<{ runs: unknown[] }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(afterDuplicate.runs).toHaveLength(2);

      const latestSeqBefore = Math.max(
        ...reader.all.filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id)),
      );

      // Reconnect with Last-Event-ID: it takes precedence over the static `after`
      // query and only durable events strictly after it are replayed.
      const reconnectResponse = await api(t.server, `/api/sessions/${sessionId}/stream?after=0`, {
        headers: { 'last-event-id': String(latestSeqBefore) },
      });
      expect(reconnectResponse.status).toBe(200);
      const reconnectReader = await SseReader.open(reconnectResponse);

      const third = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '再写第二个文件', clientMessageId: 'msg-3' },
      });
      expect(third.status).toBe(202);
      const thirdBody = await jsonOf<{ runId: string }>(third);
      const approvalFrame2 = await durableFrameOfType(reconnectReader, 'approval.requested');
      expect(Number(approvalFrame2.id)).toBeGreaterThan(latestSeqBefore);
      const reconnectFrames = reconnectReader.all.filter((frame) => frame.id !== undefined);
      expect(reconnectFrames.every((frame) => Number(frame.id) > latestSeqBefore)).toBe(true);
      const approvalId2 = (approvalFrame2.data as FrameEnvelope).data.approvalId as string;

      // Concurrent message while approval is pending → 409.
      const concurrentAgain = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '并发消息', clientMessageId: 'msg-4' },
      });
      expect(concurrentAgain.status).toBe(409);
      expect((await jsonOf<ErrorEnvelopeShape>(concurrentAgain)).error.code).toBe('run_active');

      // Cancel terminates the run and cancels pending approvals.
      const cancel = await api(t.server, `/api/sessions/${sessionId}/cancel`, {
        method: 'POST',
        json: { reason: '测试取消' },
      });
      expect(cancel.status).toBe(200);
      expect(await jsonOf(cancel)).toEqual({ cancelled: true });
      const cancelledFrame = await reconnectReader.waitFor(
        (frame) =>
          frame.event === 'run.cancelled' && (frame.data as FrameEnvelope).runId === thirdBody.runId,
      );
      expect(cancelledFrame.id).toBeDefined();
      expect(existsSync(path.join(t.workspaceDir, 'second.txt'))).toBe(false);

      const decisionAfterCancel = await api(t.server, `/api/approvals/${approvalId2}/decision`, {
        method: 'POST',
        json: { allow: true, scope: 'once' },
      });
      expect(decisionAfterCancel.status).toBe(409);

      // Subsequent cancel with no active run reports false.
      const cancelAgain = await api(t.server, `/api/sessions/${sessionId}/cancel`, { method: 'POST' });
      expect(cancelAgain.status).toBe(200);
      expect(await jsonOf(cancelAgain)).toEqual({ cancelled: false });

      // Full replay from after=0 starts with seq 1 and includes all durable events.
      const replayResponse = await api(t.server, `/api/sessions/${sessionId}/stream?after=0`);
      const replayReader = await SseReader.open(replayResponse);
      const firstFrame = await replayReader.waitFor((frame) => frame.id !== undefined);
      expect(firstFrame.id).toBe('1');
      expect(firstFrame.event).toBe('run.started');
      expect(replayReader.all.every((frame) => frame.id === undefined || Number(frame.id) >= 1)).toBe(true);
      await replayReader.close();
      await reconnectReader.close();
      await reader.close();

      // Export md/json from the same session data.
      const exportMd = await api(t.server, `/api/sessions/${sessionId}/export?format=md`);
      expect(exportMd.status).toBe(200);
      expect(exportMd.headers.get('content-type')).toContain('text/markdown');
      const md = await exportMd.text();
      expect(md).toContain('流式测试');
      expect(md).toContain('已完成写入。');
      const exportJson = await api(t.server, `/api/sessions/${sessionId}/export?format=json`);
      const exported = await jsonOf<{
        version: number;
        session: { id: string; title: string };
        messages: unknown[];
        findings: unknown[];
      }>(exportJson);
      expect(exported.version).toBe(1);
      expect(exported.session.id).toBe(sessionId);
      expect(exported.messages.length).toBeGreaterThan(0);
      expect(Array.isArray(exported.findings)).toBe(true);
      const badFormat = await api(t.server, `/api/sessions/${sessionId}/export?format=xml`);
      expect(badFormat.status).toBe(422);
    } finally {
      await t.cleanup();
    }
  });

  it('denies an approval and returns the rejection to the model without writing files', async () => {
    const model = new ScriptedServerModel([
      {
        kind: 'tool',
        toolCalls: [
          {
            id: 'call_write_denied',
            name: 'write_file',
            args: { path: 'denied.txt', content: 'should not exist\n', purpose: '测试拒绝' },
          },
        ],
      },
      { kind: 'text', text: '无法写入文件，已遵守拒绝决定。' },
    ]);
    const t = await createTestServer({ model });
    try {
      await writeValidModels(t.server);
      const { sessionId } = await setupSession(t.server, t.workspaceDir, 'ask');
      const sent = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '请写文件', clientMessageId: 'deny-1' },
      });
      expect(sent.status).toBe(202);
      const approval = await waitFor(async () => {
        const response = await api(t.server, `/api/approvals?status=pending&sessionId=${sessionId}`);
        const body = await jsonOf<{ approvals: Array<{ id: string }> }>(response);
        return body.approvals[0];
      });
      const decision = await api(t.server, `/api/approvals/${approval.id}/decision`, {
        method: 'POST',
        json: { allow: false, scope: 'once', reason: '不允许写入该文件' },
      });
      expect(decision.status).toBe(200);
      const decided = await jsonOf<{
        approval: { status: string; decision?: { allow: boolean; reason?: string } };
      }>(decision);
      expect(decided.approval.status).toBe('denied');
      expect(decided.approval.decision).toMatchObject({ allow: false, reason: '不允许写入该文件' });

      const completed = await waitFor(async () => {
        const response = await api(t.server, `/api/sessions/${sessionId}`);
        const body = await jsonOf<{
          runs: Array<{ status: string }>;
          messages: Array<{ role: string; content: string }>;
        }>(response);
        return body.runs[0]?.status === 'completed' ? body : undefined;
      });
      expect(existsSync(path.join(t.workspaceDir, 'denied.txt'))).toBe(false);
      const toolMessage = completed.messages.find((message) => message.role === 'tool');
      expect(toolMessage?.content).toContain('审批被拒绝');
      expect(toolMessage?.content).toContain('不允许写入该文件');
      const assistant = completed.messages.filter((message) => message.role === 'assistant').at(-1);
      expect(assistant?.content).toContain('无法写入文件');

      const approvals = await jsonOf<{ approvals: Array<{ status: string }> }>(
        await api(t.server, '/api/approvals?status=denied'),
      );
      expect(approvals.approvals.some((entry) => entry.status === 'denied')).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  it('returns 422 for invalid message payloads and unknown sessions', async () => {
    const t = await createTestServer();
    try {
      await writeValidModels(t.server);
      const { sessionId } = await setupSession(t.server, t.workspaceDir, 'ask');
      const empty = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '   ' },
      });
      expect(empty.status).toBe(422);
      const unknown = await api(t.server, '/api/sessions/sess_missing/messages', {
        method: 'POST',
        json: { text: 'hi' },
      });
      expect(unknown.status).toBe(404);
      const badJson = await t.server.fetch(
        new Request(`http://127.0.0.1/api/sessions/${sessionId}/messages`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${t.server.token}`,
            'content-type': 'application/json',
          },
          body: '{not-json',
        }),
      );
      expect(badJson.status).toBe(400);
      expect((await jsonOf<ErrorEnvelopeShape>(badJson)).error.code).toBe('invalid_json');
    } finally {
      await t.cleanup();
    }
  });
});
