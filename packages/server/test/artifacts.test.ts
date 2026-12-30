import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TOOL_ARTIFACT_MAX_BYTES,
  ToolArtifactResponseSchema,
  type EventEnvelope,
} from '@cra2/protocol';
import { api, createTestServer, jsonOf, ScriptedServerModel } from './helpers.js';
import type { ServerApp } from '../src/index.js';

interface ErrorEnvelopeShape {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function createWorkspaceAndSession(
  server: ServerApp,
  workspaceDir: string,
): Promise<{ workspaceId: string; sessionId: string }> {
  const workspaceResponse = await api(server, '/api/workspaces', {
    method: 'POST',
    json: { path: workspaceDir },
  });
  expect(workspaceResponse.status).toBe(201);
  const workspace = await jsonOf<{ workspace: { id: string } }>(workspaceResponse);
  const sessionResponse = await api(server, '/api/sessions', {
    method: 'POST',
    json: { workspaceId: workspace.workspace.id, permissionMode: 'auto' },
  });
  expect(sessionResponse.status).toBe(201);
  const session = await jsonOf<{ session: { id: string } }>(sessionResponse);
  return { workspaceId: workspace.workspace.id, sessionId: session.session.id };
}

function writeArtifact(dataDir: string, sessionId: string, toolCallId: string, content: string | Buffer): string {
  const dir = path.join(dataDir, 'artifacts', sessionId);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${toolCallId}.txt`);
  writeFileSync(target, content);
  return target;
}

async function expectErrorEnvelope(
  response: Response,
  statuses: readonly number[],
  forbidden: readonly string[] = [],
): Promise<ErrorEnvelopeShape> {
  expect(statuses, `unexpected status ${String(response.status)}`).toContain(response.status);
  const text = await response.text();
  for (const value of forbidden) {
    expect(text, `error leaked ${value}`).not.toContain(value);
  }
  const body = JSON.parse(text) as ErrorEnvelopeShape;
  expect(typeof body.error.code).toBe('string');
  expect(body.error.code.length).toBeGreaterThan(0);
  expect(typeof body.error.message).toBe('string');
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

async function waitForRunDone(server: ServerApp, sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
      await api(server, `/api/sessions/${sessionId}`),
    );
    if (detail.runs.length > 0 && detail.runs.every((run) => run.status !== 'running')) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('run did not finish in time');
}

describe('GET /api/sessions/:id/artifacts/:toolCallId', () => {
  it('serves text artifacts with Bearer and cookie auth without leaking server paths', async () => {
    const t = await createTestServer();
    try {
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      const content = '完整输出第一行\nsecond line\n';
      writeArtifact(t.appHome, sessionId, 'call_1', content);

      const response = await api(t.server, `/api/sessions/${sessionId}/artifacts/call_1`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const rawText = await response.text();
      expect(rawText).not.toContain(t.appHome);
      expect(rawText).not.toContain(`${path.sep}artifacts${path.sep}`);
      const body = ToolArtifactResponseSchema.parse(JSON.parse(rawText));
      expect(body).toEqual({
        sessionId,
        toolCallId: 'call_1',
        content,
        byteLength: Buffer.byteLength(content, 'utf8'),
      });

      // Cookie auth follows the same rules as every other /api/* route.
      const login = await t.server.fetch(
        new Request('http://127.0.0.1/api/auth/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: t.server.token }),
        }),
      );
      expect(login.status).toBe(200);
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      expect(cookie).toContain('cra2_session=');
      const cookieResponse = await api(t.server, `/api/sessions/${sessionId}/artifacts/call_1`, {
        token: '',
        headers: { cookie },
      });
      expect(cookieResponse.status).toBe(200);
      expect((await jsonOf<{ content: string }>(cookieResponse)).content).toBe(content);
    } finally {
      await t.cleanup();
    }
  });

  it('requires authentication (401 for missing and invalid credentials)', async () => {
    const t = await createTestServer();
    try {
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      writeArtifact(t.appHome, sessionId, 'call_1', 'secret-content');

      const missing = await t.server.fetch(
        new Request(`http://127.0.0.1/api/sessions/${sessionId}/artifacts/call_1`),
      );
      const missingBody = await expectErrorEnvelope(missing, [401], ['secret-content', t.appHome]);
      expect(missingBody.error.code).toBe('unauthorized');

      const wrong = await t.server.fetch(
        new Request(`http://127.0.0.1/api/sessions/${sessionId}/artifacts/call_1`, {
          headers: { authorization: 'Bearer wrong-token' },
        }),
      );
      const wrongBody = await expectErrorEnvelope(wrong, [401], ['secret-content', t.appHome]);
      expect(wrongBody.error.code).toBe('invalid_auth');
    } finally {
      await t.cleanup();
    }
  });

  it('rejects unsafe ids, traversal segments and oversized values with an error envelope', async () => {
    const t = await createTestServer();
    try {
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      writeArtifact(t.appHome, sessionId, 'call_1', 'artifact-secret');
      writeFileSync(path.join(t.appHome, 'artifacts', 'outside-secret.txt'), 'outside-secret');

      // Percent-encoded dot segments are normalized away by URL parsing, so the
      // request never reaches the artifact route (generic 404 envelope).
      for (const segment of ['%2e', '%2e%2e']) {
        const badSession = await api(t.server, `/api/sessions/${segment}/artifacts/call_1`);
        const sessionBody = await expectErrorEnvelope(badSession, [404], [
          'artifact-secret',
          'outside-secret',
          t.appHome,
        ]);
        expect(sessionBody.error.code).toBe('not_found');

        const badCall = await api(t.server, `/api/sessions/${sessionId}/artifacts/${segment}`);
        const callBody = await expectErrorEnvelope(badCall, [404], [
          'artifact-secret',
          'outside-secret',
          t.appHome,
        ]);
        expect(callBody.error.code).toBe('not_found');
      }

      // Single-segment values that reach the route are rejected by the strict
      // protocol schema before any session/filesystem lookup (422).
      const invalidSegments = [
        '..%2f..%2foutside-secret',
        '..%5c..%5coutside-secret',
        'a%2fb',
        'a%5cb',
        'sess.dot',
        'sess%20space',
        'sess%3acolon',
        '_call_1',
        'call_1_',
        'a'.repeat(121),
        '%2e%2e%2f' + sessionId,
      ];
      for (const segment of invalidSegments) {
        const badSession = await api(t.server, `/api/sessions/${segment}/artifacts/call_1`);
        const sessionBody = await expectErrorEnvelope(badSession, [422], [
          'artifact-secret',
          'outside-secret',
          t.appHome,
        ]);
        expect(sessionBody.error.code).toBe('validation_error');

        const badCall = await api(t.server, `/api/sessions/${sessionId}/artifacts/${segment}`);
        const callBody = await expectErrorEnvelope(badCall, [422], [
          'artifact-secret',
          'outside-secret',
          t.appHome,
        ]);
        expect(callBody.error.code).toBe('validation_error');
      }

      // Raw dot segments are normalized by URL parsing and must not match a route.
      const rawDot = await api(t.server, `/api/sessions/${sessionId}/artifacts/..`);
      const rawDotBody = await expectErrorEnvelope(rawDot, [404], [t.appHome]);
      expect(rawDotBody.error.code).toBe('not_found');
    } finally {
      await t.cleanup();
    }
  });

  it('does not read files outside the requested session or for missing sessions', async () => {
    const t = await createTestServer({
      steps: [
        { kind: 'text', text: 'a' },
        { kind: 'text', text: 'b' },
      ],
    });
    try {
      const first = await createWorkspaceAndSession(t.server, t.workspaceDir);
      const second = await createWorkspaceAndSession(t.server, t.workspaceDir);
      writeArtifact(t.appHome, second.sessionId, 'call_shared', 'second-session-secret');
      // Sibling directory sharing the prefix and artifact root file.
      writeArtifact(t.appHome, `${first.sessionId}2`, 'call_shared', 'prefix-sibling-secret');
      writeFileSync(path.join(t.appHome, 'artifacts', 'root-secret.txt'), 'root-secret');

      const ownMissing = await api(t.server, `/api/sessions/${first.sessionId}/artifacts/call_shared`);
      const ownBody = await expectErrorEnvelope(ownMissing, [404], [
        'second-session-secret',
        'prefix-sibling-secret',
        'root-secret',
        t.appHome,
      ]);
      expect(ownBody.error.code).toBe('artifact_not_found');

      const other = await api(t.server, `/api/sessions/${second.sessionId}/artifacts/call_shared`);
      expect(other.status).toBe(200);
      expect((await jsonOf<{ content: string }>(other)).content).toBe('second-session-secret');

      // A syntactically valid session id that is not in the database must not
      // read even when an artifact directory/file exists on disk.
      const fakeSessionId = 'sess_fake000000000000';
      writeArtifact(t.appHome, fakeSessionId, 'call_shared', 'fake-session-secret');
      const fake = await api(t.server, `/api/sessions/${fakeSessionId}/artifacts/call_shared`);
      const fakeBody = await expectErrorEnvelope(fake, [404], ['fake-session-secret', t.appHome]);
      expect(fakeBody.error.code).toBe('session_not_found');

      // Requesting a directory target returns not_found rather than reading it.
      mkdirSync(path.join(t.appHome, 'artifacts', first.sessionId, 'call_dir.txt'), { recursive: true });
      const dirResponse = await api(t.server, `/api/sessions/${first.sessionId}/artifacts/call_dir`);
      const dirBody = await expectErrorEnvelope(dirResponse, [404], [t.appHome]);
      expect(dirBody.error.code).toBe('artifact_not_found');
    } finally {
      await t.cleanup();
    }
  });

  it('enforces the size limit and rejects binary/non-UTF-8 content', async () => {
    const t = await createTestServer();
    try {
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      writeArtifact(t.appHome, sessionId, 'call_big', 'a'.repeat(TOOL_ARTIFACT_MAX_BYTES + 1));
      const big = await api(t.server, `/api/sessions/${sessionId}/artifacts/call_big`);
      const bigBody = await expectErrorEnvelope(big, [413], [t.appHome, 'artifacts']);
      expect(bigBody.error.code).toBe('artifact_too_large');

      writeArtifact(t.appHome, sessionId, 'call_at_limit', 'a'.repeat(TOOL_ARTIFACT_MAX_BYTES));
      const atLimit = await api(t.server, `/api/sessions/${sessionId}/artifacts/call_at_limit`);
      expect(atLimit.status).toBe(200);
      const atLimitBody = ToolArtifactResponseSchema.parse(await jsonOf(atLimit));
      expect(atLimitBody.byteLength).toBe(TOOL_ARTIFACT_MAX_BYTES);

      writeArtifact(t.appHome, sessionId, 'call_nul', Buffer.from('hello\0world', 'utf8'));
      writeArtifact(t.appHome, sessionId, 'call_invalid', Buffer.from([0xff, 0xfe, 0xfd, 0x80]));
      writeArtifact(t.appHome, sessionId, 'call_pdf', Buffer.from('%PDF-1.7\n1 0 obj\n', 'utf8'));
      for (const callId of ['call_nul', 'call_invalid', 'call_pdf']) {
        const response = await api(t.server, `/api/sessions/${sessionId}/artifacts/${callId}`);
        const body = await expectErrorEnvelope(response, [422], [t.appHome, 'hello', 'PDF']);
        expect(body.error.code).toBe('artifact_not_text');
      }
    } finally {
      await t.cleanup();
    }
  });

  it('serves a real truncated tool output produced by the executor', async () => {
    const model = new ScriptedServerModel([
      {
        kind: 'tool',
        toolCalls: [{ id: 'call_big_read', name: 'read_file', args: { path: 'big.txt' } }],
      },
      { kind: 'text', text: '已完成读取。' },
    ]);
    const t = await createTestServer({ model });
    try {
      const lines = Array.from(
        { length: 1600 },
        (_, index) => `big line ${String(index + 1).padStart(4, '0')} ${'x'.repeat(40)}`,
      );
      writeFileSync(path.join(t.workspaceDir, 'big.txt'), `${lines.join('\n')}\n`);
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);

      const send = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '读取大文件', clientMessageId: 'artifact-real-1' },
      });
      expect(send.status).toBe(202);
      await waitForRunDone(t.server, sessionId);

      const events = await jsonOf<{ events: EventEnvelope[] }>(
        await api(t.server, `/api/sessions/${sessionId}/events?after=0`),
      );
      const completed = events.events.find(
        (event) => event.type === 'tool.completed' && typeof (event.data as { toolCallId?: unknown }).toolCallId === 'string',
      );
      expect(completed).toBeDefined();
      const data = completed?.data as { toolCallId: string; truncated?: boolean; fullOutputPath?: string };
      expect(data.truncated).toBe(true);
      expect(typeof data.fullOutputPath).toBe('string');

      const response = await api(t.server, `/api/sessions/${sessionId}/artifacts/${data.toolCallId}`);
      expect(response.status).toBe(200);
      const rawText = await response.text();
      expect(rawText).not.toContain(t.appHome);
      expect(rawText).not.toContain(path.join('artifacts', sessionId));
      const body = ToolArtifactResponseSchema.parse(JSON.parse(rawText));
      expect(body.toolCallId).toBe(data.toolCallId);
      expect(body.byteLength).toBeGreaterThan(64 * 1024);
      expect(body.content).toContain('big.txt');
      expect(body.content).toContain('big line 0001');
      expect(body.content).toContain('还有更多内容');
    } finally {
      await t.cleanup();
    }
  });
});
