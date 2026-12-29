import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStorage, writePatchJournalArtifact } from '../src/index.js';
import { makeWorkspace, writeText } from './helpers.js';

describe('session deletion artifact cleanup', () => {
  it('removes only the deleted session artifacts and leaves other sessions, workspace and outside files intact', async () => {
    const base = makeWorkspace('session-artifacts-clean');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const sessionA = await storage.sessions.createSession({ modelRef: 'P/m', title: 'A' });
      const sessionB = await storage.sessions.createSession({ modelRef: 'P/m', title: 'B' });
      const artifacts = path.join(base.dataDir, 'artifacts');

      const toolA = writeText(artifacts, path.join(sessionA.id, 'call_a.txt'), 'output A');
      const nestedA = writeText(artifacts, path.join(sessionA.id, 'nested', 'call_a2.txt'), 'nested A');
      const toolB = writeText(artifacts, path.join(sessionB.id, 'call_b.txt'), 'output B');
      const unrelatedArtifact = writeText(artifacts, 'root-file.txt', 'root');
      const unrelatedSnapshots = writeText(artifacts, 'snapshots/unrelated.bin', 'unrelated');
      const unrelatedJournals = writeText(artifacts, 'patch-journals/unrelated.json', '{}');
      const unrelatedReview = writeText(artifacts, 'reviews/unrelated.md', '# unrelated');

      const snapA = storage.snapshots.recordSnapshot({
        sessionId: sessionA.id,
        path: path.join(base.root, 'a.txt'),
        beforeBytes: Buffer.from('old A'),
      });
      const snapB = storage.snapshots.recordSnapshot({
        sessionId: sessionB.id,
        path: path.join(base.root, 'b.txt'),
        beforeBytes: Buffer.from('old B'),
      });
      expect(snapA.backupPath).toBeDefined();
      expect(snapB.backupPath).toBeDefined();

      const journalBackupA = writeText(artifacts, 'patch-journals/journal-a-0.bak', 'backup A');
      const journalA = storage.patchJournals.create({
        id: 'journal-a',
        sessionId: sessionA.id,
        entries: [
          {
            path: path.join(base.root, 'a.txt'),
            kind: 'update',
            status: 'committed',
            beforeExists: true,
            backupPath: journalBackupA,
          },
        ],
      });
      const journalArtifactA = writePatchJournalArtifact(base.dataDir, journalA);
      storage.patchJournals.update(journalA.id, { journalPath: journalArtifactA });

      const journalBackupB = writeText(artifacts, 'patch-journals/journal-b-0.bak', 'backup B');
      const journalB = storage.patchJournals.create({
        id: 'journal-b',
        sessionId: sessionB.id,
        entries: [
          {
            path: path.join(base.root, 'b.txt'),
            kind: 'update',
            status: 'committed',
            beforeExists: true,
            backupPath: journalBackupB,
          },
        ],
      });
      const journalArtifactB = writePatchJournalArtifact(base.dataDir, journalB);
      storage.patchJournals.update(journalB.id, { journalPath: journalArtifactB });

      const reportA = writeText(artifacts, 'reviews/run-a.md', '# review A');
      const reportB = writeText(artifacts, 'reviews/run-b.md', '# review B');
      const reviewResult = {
        files: [{ file: 'a.txt', findings: [], summary: '无问题' }],
        summary: '无问题',
      };
      await storage.reviews.create({
        runId: 'run-a',
        sessionId: sessionA.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['a.txt'] },
        result: reviewResult,
        reportPath: reportA,
      });
      await storage.reviews.create({
        runId: 'run-b',
        sessionId: sessionB.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['b.txt'] },
        result: reviewResult,
        reportPath: reportB,
      });

      const workspaceFile = writeText(base.root, 'a.txt', 'workspace content');
      const dataDirFile = writeText(base.dataDir, 'settings.json', '{}');
      const outsideDir = path.join(path.dirname(base.dataDir), 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, 'outside-victim.txt');
      writeFileSync(outsideFile, 'outside');

      expect(await storage.sessions.deleteSession(sessionA.id)).toBe(true);

      // Deleted session artifacts (tool outputs, snapshot backup, patch journal, report).
      expect(existsSync(path.join(artifacts, sessionA.id))).toBe(false);
      expect(existsSync(toolA)).toBe(false);
      expect(existsSync(nestedA)).toBe(false);
      expect(existsSync(snapA.backupPath ?? '')).toBe(false);
      expect(existsSync(journalArtifactA)).toBe(false);
      expect(existsSync(journalBackupA)).toBe(false);
      expect(existsSync(reportA)).toBe(false);

      // Other session and unrelated artifacts stay.
      expect(existsSync(toolB)).toBe(true);
      expect(existsSync(snapB.backupPath ?? '')).toBe(true);
      expect(existsSync(journalArtifactB)).toBe(true);
      expect(existsSync(journalBackupB)).toBe(true);
      expect(existsSync(reportB)).toBe(true);
      expect(existsSync(unrelatedArtifact)).toBe(true);
      expect(existsSync(unrelatedSnapshots)).toBe(true);
      expect(existsSync(unrelatedJournals)).toBe(true);
      expect(existsSync(unrelatedReview)).toBe(true);

      // Workspace, dataDir files and files outside dataDir stay untouched.
      expect(existsSync(workspaceFile)).toBe(true);
      expect(existsSync(dataDirFile)).toBe(true);
      expect(existsSync(outsideFile)).toBe(true);

      // Only the deleted session's rows were removed.
      expect(storage.sessions.getSession(sessionA.id)).toBeUndefined();
      expect(storage.sessions.getSession(sessionB.id)).toBeDefined();
      expect(storage.reviews.getByRunId('run-a')).toBeUndefined();
      expect(storage.reviews.getByRunId('run-b')).toBeDefined();
    } finally {
      storage.close();
    }
  });

  it('does not touch artifacts when the database deletion fails and rolls back', async () => {
    const base = makeWorkspace('session-artifacts-db-fail');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const artifacts = path.join(base.dataDir, 'artifacts');
      const toolFile = writeText(artifacts, path.join(session.id, 'call_1.txt'), 'output');
      const snap = storage.snapshots.recordSnapshot({
        sessionId: session.id,
        path: path.join(base.root, 'a.txt'),
        beforeBytes: Buffer.from('old'),
      });
      const report = writeText(artifacts, 'reviews/run-fail.md', '# report');
      await storage.reviews.create({
        runId: 'run-fail',
        sessionId: session.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['a.txt'] },
        result: {
          files: [{ file: 'a.txt', findings: [], summary: '无问题' }],
          summary: '无问题',
        },
        reportPath: report,
      });

      storage.database.sqlite.exec(
        "CREATE TRIGGER fail_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'simulated db failure'); END;",
      );
      let error: unknown;
      try {
        await storage.sessions.deleteSession(session.id);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeDefined();
      expect(storage.sessions.getSession(session.id)).toBeDefined();
      expect(storage.reviews.list({ sessionId: session.id })).toHaveLength(1);
      expect(existsSync(toolFile)).toBe(true);
      expect(existsSync(snap.backupPath ?? '')).toBe(true);
      expect(existsSync(report)).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('enforces sessionId and artifact path containment against forged paths', async () => {
    const base = makeWorkspace('session-artifacts-containment');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const evilSession = await storage.sessions.createSession({
        id: '../victim-dir',
        modelRef: 'P/m',
      });
      const victimDir = path.join(base.dataDir, 'victim-dir');
      mkdirSync(victimDir, { recursive: true });
      const victimFile = writeText(victimDir, 'keep.txt', 'keep');
      const workspaceVictim = writeText(base.root, 'victim.txt', 'workspace');
      const outsideReport = writeText(base.root, 'outside-report.md', 'outside');

      await storage.reviews.create({
        runId: 'run-evil',
        sessionId: evilSession.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['victim.txt'] },
        result: {
          files: [{ file: 'victim.txt', findings: [], summary: '无问题' }],
          summary: '无问题',
        },
        reportPath: workspaceVictim,
      });
      const snap = storage.snapshots.recordSnapshot({
        sessionId: evilSession.id,
        path: path.join(base.root, 'victim.txt'),
        beforeBytes: Buffer.from('old'),
      });
      // Forge the recorded backup path to point outside artifacts/snapshots.
      storage.database.sqlite
        .prepare('UPDATE file_snapshots SET backup_path = ? WHERE id = ?')
        .run(outsideReport, snap.id);

      expect(await storage.sessions.deleteSession(evilSession.id)).toBe(true);
      expect(existsSync(victimFile)).toBe(true);
      expect(existsSync(workspaceVictim)).toBe(true);
      expect(existsSync(outsideReport)).toBe(true);
      // The unreferenced real snapshot backup is not guessed/deleted.
      expect(existsSync(snap.backupPath ?? '')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('never deletes shared artifact directories when a session id matches a reserved directory name', async () => {
    const base = makeWorkspace('session-artifacts-reserved');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const artifacts = path.join(base.dataDir, 'artifacts');
      const report = writeText(artifacts, 'reviews/run-keep.md', '# keep');
      const snapshot = writeText(artifacts, 'snapshots/keep.bin', 'keep');
      const journal = writeText(artifacts, 'patch-journals/keep.json', '{}');
      for (const id of ['reviews', 'snapshots', 'patch-journals']) {
        const session = await storage.sessions.createSession({ id, modelRef: 'P/m' });
        expect(await storage.sessions.deleteSession(session.id)).toBe(true);
        expect(existsSync(report)).toBe(true);
        expect(existsSync(snapshot)).toBe(true);
        expect(existsSync(journal)).toBe(true);
        expect(existsSync(path.join(artifacts, id))).toBe(true);
      }
    } finally {
      storage.close();
    }
  });

  it('skips forged snapshot and report paths that belong to another session', async () => {
    const base = makeWorkspace('session-artifacts-forged');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const sessionA = await storage.sessions.createSession({ modelRef: 'P/m' });
      const sessionB = await storage.sessions.createSession({ modelRef: 'P/m' });
      const snapA = storage.snapshots.recordSnapshot({
        sessionId: sessionA.id,
        path: path.join(base.root, 'a.txt'),
        beforeBytes: Buffer.from('A'),
      });
      const snapB = storage.snapshots.recordSnapshot({
        sessionId: sessionB.id,
        path: path.join(base.root, 'b.txt'),
        beforeBytes: Buffer.from('B'),
      });
      expect(snapB.backupPath).toBeDefined();
      // Forge A's snapshot record to point at B's snapshot backup file.
      storage.database.sqlite
        .prepare('UPDATE file_snapshots SET backup_path = ? WHERE id = ?')
        .run(snapB.backupPath, snapA.id);

      const artifacts = path.join(base.dataDir, 'artifacts');
      const reportB = writeText(artifacts, 'reviews/run-b.md', '# B');
      await storage.reviews.create({
        runId: 'run-a',
        sessionId: sessionA.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['a.txt'] },
        result: {
          files: [{ file: 'a.txt', findings: [], summary: '无问题' }],
          summary: '无问题',
        },
        reportPath: reportB,
      });
      await storage.reviews.create({
        runId: 'run-b',
        sessionId: sessionB.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['b.txt'] },
        result: {
          files: [{ file: 'b.txt', findings: [], summary: '无问题' }],
          summary: '无问题',
        },
        reportPath: reportB,
      });

      expect(await storage.sessions.deleteSession(sessionA.id)).toBe(true);
      expect(existsSync(snapB.backupPath ?? '')).toBe(true);
      expect(existsSync(reportB)).toBe(true);
      expect(storage.sessions.getSession(sessionB.id)).toBeDefined();
    } finally {
      storage.close();
    }
  });

  it('reports cleanup failures via the diagnostic sink and isolates sink exceptions', async () => {
    const base = makeWorkspace('session-artifacts-sink');
    const reported: Array<{ sessionId: string; path: string; error: unknown }> = [];
    const storage = createStorage({
      dataDir: base.dataDir,
      onArtifactCleanupError: (info) => {
        reported.push(info);
        throw new Error('diagnostic sink failure');
      },
    });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const artifacts = path.join(base.dataDir, 'artifacts');
      mkdirSync(path.join(artifacts, 'reviews'), { recursive: true });
      // A NUL in the recorded filename makes lstat fail with
      // ERR_INVALID_ARG_VALUE, surfacing a cleanup error to the sink.
      const badRunId = 'bad\u0000run';
      await storage.reviews.create({
        runId: badRunId,
        sessionId: session.id,
        kind: 'inline',
        target: { kind: 'inline', root: base.root, files: ['a.txt'] },
        result: {
          files: [{ file: 'a.txt', findings: [], summary: '无问题' }],
          summary: '无问题',
        },
        reportPath: path.join(artifacts, 'reviews', `${badRunId}.md`),
      });
      await expect(storage.sessions.deleteSession(session.id)).resolves.toBe(true);
      expect(storage.sessions.getSession(session.id)).toBeUndefined();
      expect(reported).toHaveLength(1);
      expect(reported[0]?.sessionId).toBe(session.id);
      expect(reported[0]?.path).toContain('bad\u0000run.md');
    } finally {
      storage.close();
    }
  });

  it('does not follow a symlinked or junctioned session artifact directory', async () => {
    const base = makeWorkspace('session-artifacts-link');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const outsideDir = path.join(path.dirname(base.dataDir), 'outside-target');
      mkdirSync(outsideDir, { recursive: true });
      const victim = writeText(outsideDir, 'victim.txt', 'keep me');
      mkdirSync(path.join(base.dataDir, 'artifacts'), { recursive: true });
      symlinkSync(
        outsideDir,
        path.join(base.dataDir, 'artifacts', session.id),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      expect(await storage.sessions.deleteSession(session.id)).toBe(true);
      expect(existsSync(victim)).toBe(true);
    } finally {
      storage.close();
    }
  });
});
