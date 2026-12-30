import { describe, expect, it } from 'vitest';
import {
  createCoreReadModel,
  createStorage,
  createWorkspace,
  createWorkspaceService,
  type CoreReadModelOptions,
} from '../src/index.js';
import { makeWorkspace, writeText } from './helpers.js';

const CREATED_AT = '2026-12-29T10:00:00.000Z';

describe('core read model', () => {
  it('aggregates session detail, events, approvals, reviews, usage and file changes', async () => {
    const ws = makeWorkspace('read-model');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const workspaces = createWorkspaceService(storage.workspaces);
      const workspaceRecord = workspaces.register({
        path: ws.root,
        pathReal: ws.workspace.rootReal,
        name: '读取模型工作区',
      });
      const readModel = createCoreReadModel({
        storage,
        workspaceFactory: (root) => createWorkspace({ root, dataDir: ws.dataDir, appHome: ws.dataDir }),
      });

      const session = await storage.sessions.createSession({
        workspaceId: workspaceRecord.id,
        title: '读取模型会话',
        modelRef: 'Test/scripted',
        permissionMode: 'ask',
      });
      const emptySession = await storage.sessions.createSession({
        workspaceId: workspaceRecord.id,
        title: '无用量会话',
        modelRef: 'Test/scripted',
        permissionMode: 'auto',
      });
      const userMessage = await storage.sessions.appendMessage({
        sessionId: session.id,
        kind: 'user',
        content: '请检查',
        internal: false,
      });
      const turn = await storage.sessions.createTurn({
        sessionId: session.id,
        userMessageId: userMessage.id,
        clientMessageId: 'client-1',
        status: 'completed',
      });
      const run = await storage.sessions.createRun({
        sessionId: session.id,
        kind: 'chat',
        model: 'Test/scripted',
        permissionMode: 'ask',
      });
      await storage.sessions.updateRun(run.id, { status: 'completed' });
      await storage.sessions.recordCallUsage({
        sessionId: session.id,
        runId: run.id,
        model: 'Test/scripted',
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
      });
      await storage.sessions.createSnapshot({
        sessionId: session.id,
        epoch: 0,
        coversSeqStart: 1,
        coversSeqEnd: 1,
        tokensBefore: 10,
        tokensAfter: 5,
        summaryTokens: 5,
      });
      const approval = storage.approvals.create({
        id: 'appr-read-1',
        sessionId: session.id,
        runId: run.id,
        toolCallId: 'call-read-1',
        tool: 'run_command',
        args: { command: 'pnpm test' },
        command: 'pnpm test',
        purpose: '运行测试',
        risk: { level: 'medium', reasons: ['执行仓库代码'] },
        status: 'pending',
        createdAt: CREATED_AT,
        timeoutMs: 60_000,
      });
      const resolvedApproval = storage.approvals.create({
        id: 'appr-read-2',
        sessionId: session.id,
        runId: run.id,
        toolCallId: 'call-read-2',
        tool: 'write_file',
        args: { path: 'note.txt' },
        risk: { level: 'medium', reasons: ['文件修改'] },
        status: 'approved',
        decision: { allow: true, scope: 'once', decidedBy: 'user' },
        createdAt: CREATED_AT,
        resolvedAt: CREATED_AT,
        timeoutMs: 60_000,
      });
      const review = await storage.reviews.create({
        runId: 'run-review-read',
        sessionId: session.id,
        workspaceId: workspaceRecord.id,
        kind: 'inline',
        target: { kind: 'inline', root: ws.root, files: ['note.txt'] },
        result: {
          files: [{ file: 'note.txt', findings: [], summary: '未发现问题' }],
          summary: '未发现问题',
        },
      });

      // File changes: one normal create and one credential-class snapshot masked.
      const notePath = writeText(ws.root, 'note.txt', 'hello from read model\n');
      const secondTurn = await storage.sessions.createTurn({
        sessionId: session.id,
        clientMessageId: 'client-3',
        status: 'completed',
      });
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        runId: run.id,
        turnId: secondTurn.id,
        path: notePath,
        beforeBytes: null,
        afterBytes: Buffer.from('hello from read model\n'),
      });
      const envPath = writeText(ws.root, '.env', 'FAKE_SECRET=not-a-real-key\n');
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        turnId: secondTurn.id,
        path: envPath,
        beforeBytes: null,
        afterBytes: Buffer.from('FAKE_SECRET=not-a-real-key\n'),
      });
      // A third turn whose snapshot is excluded after undo.
      const undoneTurn = await storage.sessions.createTurn({
        sessionId: session.id,
        clientMessageId: 'client-4',
        status: 'running',
      });
      const secondPath = writeText(ws.root, 'second.txt', 'second file\n');
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        turnId: undoneTurn.id,
        path: secondPath,
        beforeBytes: null,
        afterBytes: Buffer.from('second file\n'),
      });
      await storage.sessions.updateTurn(undoneTurn.id, { status: 'undone' });

      await storage.sessions.appendEvent(session.id, {
        type: 'permission.mode_changed',
        data: { from: 'ask', to: 'auto', changedBy: 'user' },
      });
      await storage.sessions.appendEvent(session.id, {
        type: 'session.updated',
        data: { title: '读取模型会话' },
      });

      expect(readModel.getSessionDetail('missing')).toBeUndefined();
      const detail = readModel.getSessionDetail(session.id);
      expect(detail).toBeDefined();
      if (detail === undefined) {
        return;
      }
      expect(detail.session.id).toBe(session.id);
      expect(detail.workspace?.id).toBe(workspaceRecord.id);
      expect(detail.messages.map((message) => message.id)).toEqual([userMessage.id]);
      expect(detail.turns.map((item) => item.id)).toEqual([turn.id, secondTurn.id, undoneTurn.id]);
      expect(detail.runs.map((item) => item.id)).toEqual([run.id]);
      expect(readModel.listRuns(session.id).map((item) => item.id)).toEqual([run.id]);
      expect(readModel.listRuns('missing')).toEqual([]);
      expect(detail.usage.calls).toBe(1);
      expect(detail.usage.cachedTokens).toBe(40);
      expect(detail.callUsage).toHaveLength(1);
      expect(detail.snapshots).toHaveLength(1);
      expect(detail.pendingApprovals.map((item) => item.id)).toEqual([approval.id]);
      expect(detail.reviews.map((item) => item.id)).toEqual([review.id]);

      const noteChange = detail.changes.find((item) => item.path === 'note.txt');
      expect(noteChange).toMatchObject({ kind: 'create', existsNow: true });
      expect(noteChange?.diff).toContain('+hello from read model');
      expect(noteChange?.addedLines).toBeGreaterThan(0);
      const envChange = detail.changes.find((item) => item.path === '.env');
      expect(envChange).toMatchObject({
        credentialMasked: true,
        diff: '（凭证文件内容已脱敏）',
        addedLines: 0,
        removedLines: 0,
      });
      expect(envChange?.diff).not.toContain('FAKE_SECRET');
      expect(detail.changes.some((item) => item.path === 'second.txt')).toBe(false);
      expect(readModel.listSessionChanges(session.id)).toEqual(detail.changes);
      expect(readModel.listSessionChanges('missing')).toEqual([]);
      expect(readModel.listSessionChanges(emptySession.id)).toEqual([]);

      // Lookups used by session routes.
      expect(readModel.getMessage(userMessage.id)?.seq).toBe(userMessage.seq);
      expect(readModel.getTurnByClientMessageId(session.id, 'client-1')?.id).toBe(turn.id);
      expect(readModel.getTurnByClientMessageId(session.id, 'missing')).toBeUndefined();
      const runningRun = await storage.sessions.createRun({
        sessionId: emptySession.id,
        kind: 'chat',
        model: 'Test/scripted',
        permissionMode: 'auto',
      });
      expect(readModel.findRunningRun(emptySession.id)?.id).toBe(runningRun.id);
      expect(readModel.findRunningRun(session.id)).toBeUndefined();

      // Events: replay filter and latest seq.
      const events = readModel.listEvents(session.id);
      expect(events.map((event) => event.type)).toEqual(['permission.mode_changed', 'session.updated']);
      expect(readModel.latestEventSeq(session.id)).toBe(events.at(-1)?.seq);
      expect(readModel.latestEventSeq('missing')).toBe(0);
      expect(readModel.listEvents(session.id, { afterSeq: events[0]?.seq ?? 0 }).map((event) => event.type)).toEqual([
        'session.updated',
      ]);
      expect(readModel.listEvents(session.id, { runId: 'no-such-run' })).toEqual([]);

      // Approvals and reviews.
      expect(readModel.listApprovals({ sessionId: session.id }).map((item) => item.id)).toEqual([
        approval.id,
        resolvedApproval.id,
      ]);
      expect(readModel.listApprovals({ status: 'pending', sessionId: session.id })).toEqual([approval]);
      expect(readModel.getApproval(approval.id)?.status).toBe('pending');
      expect(readModel.getApproval('missing')).toBeUndefined();
      expect(readModel.listReviews({ sessionId: session.id, kind: 'inline' }).map((item) => item.id)).toEqual([
        review.id,
      ]);
      expect(readModel.listReviews({ sessionId: session.id, kind: 'project' })).toEqual([]);
      expect(readModel.getReview(review.id)?.runId).toBe('run-review-read');
      expect(readModel.getReviewByRunId('run-review-read')?.id).toBe(review.id);
      expect(readModel.getReviewByRunId('missing')).toBeUndefined();

      // Usage overview: global and per-session, filtering zero-call sessions.
      const globalUsage = readModel.getUsageOverview();
      expect(globalUsage?.sessionId).toBeUndefined();
      expect(globalUsage?.summary.calls).toBe(1);
      expect(globalUsage?.sessions.map((entry) => entry.sessionId)).toEqual([session.id]);
      expect(globalUsage?.sessions[0]?.title).toBe('读取模型会话');
      const sessionUsage = readModel.getUsageOverview(session.id);
      expect(sessionUsage?.sessionId).toBe(session.id);
      expect(sessionUsage?.summary.inputTokens).toBe(100);
      expect(sessionUsage?.calls).toHaveLength(1);
      expect(readModel.getUsageOverview('missing')).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it('fails closed without workspaceFactory and keeps redacted snapshots masked on resolution errors', async () => {
    const ws = makeWorkspace('read-model-fail-closed');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const workspaceRecord = storage.workspaces.create({
        path: ws.root,
        pathReal: ws.workspace.rootReal,
        name: 'fail-closed',
      });
      const session = await storage.sessions.createSession({
        workspaceId: workspaceRecord.id,
        modelRef: 'Test/scripted',
        permissionMode: 'ask',
      });
      const envPath = writeText(ws.root, '.env', 'FAKE_SECRET=value\n');
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        path: envPath,
        beforeBytes: null,
        afterBytes: Buffer.from('FAKE_SECRET=value\n'),
      });

      // Missing factory must throw instead of emitting an unmasked diff.
      const missingFactory = createCoreReadModel({ storage } as unknown as CoreReadModelOptions);
      expect(() => missingFactory.getSessionDetail(session.id)).toThrow(/workspaceFactory/);
      expect(() => missingFactory.listSessionChanges(session.id)).toThrow(/workspaceFactory/);

      // Even when workspace resolution throws, write-time redacted snapshots stay masked.
      const brokenFactory = createCoreReadModel({
        storage,
        workspaceFactory: () => {
          throw new Error('workspace unavailable');
        },
      });
      const envChange = brokenFactory.listSessionChanges(session.id).find((item) => item.path === '.env');
      expect(envChange?.credentialMasked).toBe(true);
      expect(envChange?.diff).not.toContain('FAKE_SECRET');
    } finally {
      storage.close();
    }
  });

  it('masks secret patterns in non-credential session change diffs', async () => {
    const ws = makeWorkspace('read-model-secret-diff');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const workspaces = createWorkspaceService(storage.workspaces);
      const workspaceRecord = workspaces.register({
        path: ws.root,
        pathReal: ws.workspace.rootReal,
        name: '脱敏工作区',
      });
      const readModel = createCoreReadModel({
        storage,
        workspaceFactory: (root) => createWorkspace({ root, dataDir: ws.dataDir, appHome: ws.dataDir }),
      });
      const session = await storage.sessions.createSession({
        workspaceId: workspaceRecord.id,
        title: '脱敏会话',
        modelRef: 'Test/scripted',
        permissionMode: 'auto',
      });
      const secretPath = writeText(
        ws.root,
        'config.py',
        'API_KEY = "sk-REAL-SECRET-1234567890"\napi_key=supersecret\nnote: sk-REAL-SECRET-1234567890\n',
      );
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        path: secretPath,
        beforeBytes: Buffer.from('API_KEY = ""\napi_key=\nnote: \n'),
        afterBytes: Buffer.from(
          'API_KEY = "sk-REAL-SECRET-1234567890"\napi_key=supersecret\nnote: sk-REAL-SECRET-1234567890\n',
        ),
      });
      const safePath = writeText(ws.root, 'sk-secret-file.ts', 'export const ok = 1;\n');
      storage.snapshots.recordSnapshot({
        sessionId: session.id,
        path: safePath,
        beforeBytes: null,
        afterBytes: Buffer.from('export const ok = 1;\n'),
      });

      const changes = readModel.listSessionChanges(session.id);
      const secretChange = changes.find((item) => item.path === 'config.py');
      expect(secretChange).toBeDefined();
      expect(secretChange?.diff).toContain('sk-***');
      expect(secretChange?.diff).toContain('API_KEY=***');
      expect(secretChange?.diff).toContain('api_key=***');
      expect(secretChange?.diff).not.toContain('sk-REAL-SECRET-1234567890');
      expect(secretChange?.diff).not.toContain('supersecret');
      expect(secretChange?.addedLines).toBe(3);
      expect(secretChange?.removedLines).toBe(3);
      // Masking content (not the rendered diff) keeps path headers intact.
      const safeChange = changes.find((item) => item.path === 'sk-secret-file.ts');
      expect(safeChange?.diff).toContain('sk-secret-file.ts');
      expect(safeChange?.diff).not.toContain('sk-***');
    } finally {
      storage.close();
    }
  });

  it('wraps workspace records through the workspace service', () => {
    const ws = makeWorkspace('workspace-service');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const service = createWorkspaceService(storage.workspaces);
      expect(service.list()).toEqual([]);
      expect(service.get('missing')).toBeUndefined();
      const created = service.register({ path: ws.root, pathReal: ws.workspace.rootReal, name: '服务测试' });
      expect(service.get(created.id)?.name).toBe('服务测试');
      expect(service.findByPathReal(ws.workspace.rootReal)?.id).toBe(created.id);
      expect(service.list().map((record) => record.id)).toEqual([created.id]);
      // Registering the same real path returns the existing record.
      expect(service.register({ path: ws.root, pathReal: ws.workspace.rootReal }).id).toBe(created.id);
      expect(service.list()).toHaveLength(1);
    } finally {
      storage.close();
    }
  });
});
