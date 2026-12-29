import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Approval } from '@cra2/protocol';
import {
  createCoreReadModel,
  createContextManager,
  createSessionService,
  createWorkspace,
} from '../src/index.js';
import {
  createStorage,
  MIGRATIONS,
  openStorageDatabase,
  recoverIncompletePatchJournals,
  runMigrations,
  StorageError,
  writePatchJournalArtifact,
  type Migration,
} from '../src/storage/index.js';
import { makeTempDir, makeWorkspace, writeText } from './helpers.js';

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'appr-1',
    sessionId: 'sess-1',
    runId: 'run-1',
    toolCallId: 'call-1',
    tool: 'run_command',
    args: { command: 'rm -rf build' },
    purpose: '清理构建产物',
    command: 'rm -rf build',
    risk: { level: 'high', reasons: ['递归删除'] },
    status: 'pending',
    createdAt: '2026-12-29T10:00:00.000Z',
    timeoutMs: 600_000,
    ...overrides,
  };
}

describe('SQLite storage foundation', () => {
  it('opens with WAL, foreign_keys, busy_timeout and applies versioned migrations', () => {
    const dataDir = makeTempDir('storage-open');
    const storage = createStorage({ dataDir });
    try {
      const sqlite = storage.database.sqlite;
      expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
      const tables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as { name: string }[];
      const names = tables.map((row) => row.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'schema_migrations',
          'workspaces',
          'approvals',
          'file_snapshots',
          'patch_journal',
          'sessions',
          'messages',
          'turns',
          'runs',
          'events',
          'call_usage',
          'context_snapshots',
          'memories',
          'memories_fts',
          'memory_events',
          'reviews',
        ]),
      );
      expect(names).not.toContain('settings');
      const migrations = sqlite
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as { version: number }[];
      expect(migrations.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(storage.database.migrationResult.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(storage.database.migrationResult.currentVersion).toBe(7);
    } finally {
      storage.close();
    }
  });

  it('re-running migrations on an existing database is a no-op', () => {
    const dataDir = makeTempDir('storage-reopen');
    const first = openStorageDatabase({ dataDir });
    first.close();
    const second = openStorageDatabase({ dataDir });
    try {
      expect(second.migrationResult.appliedVersions).toEqual([]);
      expect(second.migrationResult.currentVersion).toBe(7);
    } finally {
      second.close();
    }
  });

  it('migration v6 clears legacy auto-materialized session budgets', () => {
    const dataDir = makeTempDir('storage-budget-migration');
    const legacy = openStorageDatabase({ dataDir, migrations: MIGRATIONS.slice(0, 5) });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model_ref, permission_mode, status, created_at, updated_at, max_context_tokens)
           VALUES ('sess-legacy', 'legacy', 'DeepSeek/deepseek-flash', 'auto', 'active', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z', 100000)`,
        )
        .run();
    } finally {
      legacy.close();
    }
    const upgraded = openStorageDatabase({ dataDir });
    try {
      expect(upgraded.migrationResult.appliedVersions).toEqual([6, 7]);
      expect(upgraded.migrationResult.currentVersion).toBe(7);
      const row = upgraded.sqlite
        .prepare("SELECT max_context_tokens AS budget FROM sessions WHERE id = 'sess-legacy'")
        .get() as { budget: number | null };
      expect(row.budget).toBeNull();
    } finally {
      upgraded.close();
    }
  });

  it('migration v7 normalizes legacy empty ReviewResult rows for reads and session export', () => {
    const base = makeWorkspace('storage-review-migration');
    const legacy = openStorageDatabase({ dataDir: base.dataDir, migrations: MIGRATIONS.slice(0, 6) });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model_ref, permission_mode, status, created_at, updated_at)
           VALUES ('sess-legacy', 'legacy', 'DeepSeek/deepseek-flash', 'auto', 'active', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`,
        )
        .run();
      legacy.sqlite
        .prepare(
          `INSERT INTO reviews (id, run_id, session_id, kind, target_json, result_json, created_at)
           VALUES ('rev-legacy', 'run-legacy', 'sess-legacy', 'inline', ?, ?, '2026-12-29T00:00:00.000Z')`,
        )
        .run(
          JSON.stringify({ kind: 'inline', root: base.root, files: ['a.py'] }),
          JSON.stringify({ files: [], summary: '' }),
        );
      legacy.sqlite
        .prepare(
          `INSERT INTO reviews (id, run_id, session_id, kind, target_json, result_json, created_at)
           VALUES ('rev-broken', 'run-broken', 'sess-broken', 'inline', ?, ?, '2026-12-29T00:00:00.000Z')`,
        )
        .run(
          JSON.stringify({ kind: 'inline', root: base.root, files: ['a.py'] }),
          JSON.stringify({ files: 'oops' }),
        );
      legacy.sqlite
        .prepare(
          `INSERT INTO reviews (id, run_id, session_id, kind, target_json, result_json, created_at)
           VALUES ('rev-extra', 'run-extra', 'sess-extra', 'inline', ?, ?, '2026-12-29T00:00:00.000Z')`,
        )
        .run(
          JSON.stringify({ kind: 'inline', root: base.root, files: ['a.py'] }),
          JSON.stringify({
            files: [{ file: 'a.py', findings: [], summary: '无问题' }],
            summary: '无问题',
            extra: 1,
          }),
        );
    } finally {
      legacy.close();
    }

    const storage = createStorage({ dataDir: base.dataDir });
    try {
      expect(storage.database.migrationResult.appliedVersions).toEqual([7]);
      expect(storage.database.migrationResult.currentVersion).toBe(7);
      const record = storage.reviews.getByRunId('run-legacy');
      expect(record?.result.files).toHaveLength(1);
      expect(record?.result.files[0]?.file).toBe('a.py');
      expect(record?.result.summary.trim()).not.toBe('');

      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
      });
      const service = createSessionService({
        database: storage.database,
        sessions: storage.sessions,
        snapshots: storage.snapshots,
        context,
        reviews: storage.reviews,
      });
      expect(service.exportSessionData('sess-legacy').findings).toEqual([]);
      expect(service.exportSession('sess-legacy', 'md')).toContain('# legacy');

      const readModel = createCoreReadModel({
        storage,
        workspaceFactory: (root) => createWorkspace({ root, dataDir: base.dataDir }),
      });
      expect(readModel.getSessionDetail('sess-legacy')?.reviews.map((entry) => entry.id)).toEqual([
        'rev-legacy',
      ]);

      // Structurally corrupt rows (including unexpected top-level fields) are
      // not rewritten and still fail loudly.
      expect(() => storage.reviews.getByRunId('run-broken')).toThrow(StorageError);
      expect(() => storage.reviews.getByRunId('run-extra')).toThrow(StorageError);
      const extraRow = storage.database.sqlite
        .prepare("SELECT result_json AS raw FROM reviews WHERE id = 'rev-extra'")
        .get() as { raw: string };
      expect(JSON.parse(extraRow.raw)).toMatchObject({ extra: 1 });
    } finally {
      storage.close();
    }
  });

  it('rolls back a failing migration and records nothing', () => {
    const dataDir = makeTempDir('storage-migfail');
    const database = openStorageDatabase({ dataDir });
    try {
      const migrations: Migration[] = [
        { version: 99, name: 'broken', statements: ['CREATE TABLE broken_a (x INTEGER)', 'NOT VALID SQL'] },
      ];
      expect(() => runMigrations(database.sqlite, migrations)).toThrow(StorageError);
      const table = database.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='broken_a'")
        .get();
      expect(table).toBeUndefined();
      const row = database.sqlite.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
        v: number;
      };
      expect(row.v).toBe(7);
    } finally {
      database.close();
    }
  });

  it('serializes concurrent single-writer transactions', async () => {
    const dataDir = makeTempDir('storage-writer');
    const database = openStorageDatabase({ dataDir });
    try {
      database.sqlite.exec('CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)');
      database.sqlite.prepare('INSERT INTO counter (id, value) VALUES (1, 0)').run();
      const events: string[] = [];
      const tasks = Array.from({ length: 5 }, (_, index) =>
        database.writeTransaction(async () => {
          events.push(`start-${index}`);
          const row = database.sqlite.prepare('SELECT value FROM counter WHERE id = 1').get() as {
            value: number;
          };
          await new Promise((resolve) => setTimeout(resolve, 5));
          database.sqlite.prepare('UPDATE counter SET value = ? WHERE id = 1').run(row.value + 1);
          events.push(`end-${index}`);
          return index;
        }),
      );
      const results = await Promise.all(tasks);
      expect(results).toEqual([0, 1, 2, 3, 4]);
      for (let index = 0; index < 5; index += 1) {
        expect(events[2 * index]).toBe(`start-${index}`);
        expect(events[2 * index + 1]).toBe(`end-${index}`);
      }
      const final = database.sqlite.prepare('SELECT value FROM counter WHERE id = 1').get() as {
        value: number;
      };
      expect(final.value).toBe(5);
    } finally {
      database.close();
    }
  });

  it('queues a concurrent writeTransaction that arrives while another is awaiting', async () => {
    const dataDir = makeTempDir('storage-writer-concurrent');
    const database = openStorageDatabase({ dataDir });
    try {
      database.sqlite.exec('CREATE TABLE log (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      let releaseFirst: (() => void) | undefined;
      const firstStarted = new Promise<void>((resolve) => {
        const first = database.writeTransaction(async () => {
          database.sqlite.prepare("INSERT INTO log (value) VALUES ('first-start')").run();
          resolve();
          await new Promise<void>((done) => {
            releaseFirst = done;
          });
          database.sqlite.prepare("INSERT INTO log (value) VALUES ('first-end')").run();
        });
        void first;
      });
      await firstStarted;
      // This call arrives while the first transaction is awaiting inside fn.
      const second = database.writeTransaction(() => {
        database.sqlite.prepare("INSERT INTO log (value) VALUES ('second')").run();
        return 'second-done';
      });
      // The second write must not run until the first commits.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = database.sqlite.prepare('SELECT value FROM log ORDER BY id').all() as {
        value: string;
      }[];
      expect(before.map((row) => row.value)).toEqual(['first-start']);
      releaseFirst?.();
      await expect(second).resolves.toBe('second-done');
      const after = database.sqlite.prepare('SELECT value FROM log ORDER BY id').all() as {
        value: string;
      }[];
      expect(after.map((row) => row.value)).toEqual(['first-start', 'first-end', 'second']);
    } finally {
      database.close();
    }
  });

  it('rolls back a failed writeTransaction and keeps the queue usable', async () => {
    const dataDir = makeTempDir('storage-rollback');
    const database = openStorageDatabase({ dataDir });
    try {
      database.sqlite.exec('CREATE TABLE t (value INTEGER NOT NULL)');
      await expect(
        database.writeTransaction(() => {
          database.sqlite.prepare('INSERT INTO t (value) VALUES (1)').run();
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const count = database.sqlite.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number };
      expect(count.c).toBe(0);
      await database.writeTransaction(() => {
        database.sqlite.prepare('INSERT INTO t (value) VALUES (2)').run();
      });
      const next = database.sqlite.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number };
      expect(next.c).toBe(1);
    } finally {
      database.close();
    }
  });
});

describe('workspace store', () => {
  it('creates idempotently by real path and lists/removes records', () => {
    const dataDir = makeTempDir('workspace-store');
    const storage = createStorage({ dataDir });
    try {
      const created = storage.workspaces.create({
        path: 'E:\\proj',
        pathReal: 'E:\\proj',
        name: 'proj',
      });
      expect(created.id).toBeTruthy();
      const again = storage.workspaces.create({ path: 'E:\\proj', pathReal: 'E:\\proj' });
      expect(again.id).toBe(created.id);
      expect(storage.workspaces.get(created.id)?.name).toBe('proj');
      expect(storage.workspaces.findByPathReal('E:\\proj')?.id).toBe(created.id);
      expect(storage.workspaces.list()).toHaveLength(1);
      expect(storage.workspaces.remove(created.id)).toBe(true);
      expect(storage.workspaces.list()).toHaveLength(0);
    } finally {
      storage.close();
    }
  });
});

describe('approval store', () => {
  it('persists approvals and enforces pending-only decisions', () => {
    const dataDir = makeTempDir('approval-store');
    const storage = createStorage({ dataDir });
    try {
      const approval = storage.approvals.create(makeApproval());
      expect(storage.approvals.get(approval.id)?.status).toBe('pending');
      expect(storage.approvals.list({ status: 'pending', sessionId: 'sess-1' })).toHaveLength(1);
      expect(storage.approvals.list({ status: 'approved' })).toHaveLength(0);

      const decided = storage.approvals.decide(
        approval.id,
        { allow: true, scope: 'once', decidedBy: 'user' },
        '2026-12-29T10:01:00.000Z',
      );
      expect(decided?.status).toBe('approved');
      expect(decided?.decision?.allow).toBe(true);
      expect(decided?.resolvedAt).toBe('2026-12-29T10:01:00.000Z');
      // Second decision must not overwrite the resolved state.
      expect(
        storage.approvals.decide(
          approval.id,
          { allow: false, scope: 'once', decidedBy: 'user' },
          '2026-12-29T10:02:00.000Z',
        ),
      ).toBeUndefined();
      expect(storage.approvals.get(approval.id)?.status).toBe('approved');
    } finally {
      storage.close();
    }
  });

  it('cancels pending approvals and expires timed-out ones', () => {
    const dataDir = makeTempDir('approval-cancel');
    const storage = createStorage({ dataDir });
    try {
      storage.approvals.create(makeApproval({ id: 'a1', runId: 'run-1' }));
      storage.approvals.create(makeApproval({ id: 'a2', runId: 'run-2' }));
      const cancelled = storage.approvals.cancelPending({ runId: 'run-1' }, '2026-12-29T10:05:00.000Z');
      expect(cancelled.map((item) => item.id)).toEqual(['a1']);
      expect(storage.approvals.get('a1')?.decision?.decidedBy).toBe('cancel');
      expect(storage.approvals.get('a2')?.status).toBe('pending');

      const expired = storage.approvals.expirePending(new Date('2026-12-29T10:20:00.000Z'));
      expect(expired.map((item) => item.id)).toEqual(['a2']);
      expect(storage.approvals.get('a2')?.status).toBe('expired');
      expect(storage.approvals.get('a2')?.decision?.decidedBy).toBe('timeout');
    } finally {
      storage.close();
    }
  });

  it('survives a database reopen', () => {
    const dataDir = makeTempDir('approval-reopen');
    const first = createStorage({ dataDir });
    first.approvals.create(makeApproval({ id: 'persisted' }));
    first.close();
    const second = createStorage({ dataDir });
    try {
      expect(second.approvals.get('persisted')?.tool).toBe('run_command');
    } finally {
      second.close();
    }
  });
});

describe('file snapshot store', () => {
  it('records before/after snapshots and restores files', () => {
    const dataDir = makeTempDir('snapshot-store');
    const storage = createStorage({ dataDir });
    const root = makeTempDir('snapshot-ws');
    try {
      const filePath = writeText(root, 'a.txt', 'original');
      const snapshot = storage.snapshots.recordSnapshot({
        sessionId: 's1',
        turnId: 't1',
        path: filePath,
        beforeBytes: readFileSync(filePath),
        afterBytes: Buffer.from('changed'),
      });
      expect(snapshot.beforeExists).toBe(true);
      expect(snapshot.beforeHash).toBeTruthy();
      expect(snapshot.afterHash).toBeTruthy();
      expect(snapshot.backupPath && existsSync(snapshot.backupPath)).toBe(true);
      writeFileSync(filePath, 'changed');
      const restored = storage.snapshots.restoreSnapshot(snapshot.id);
      expect(restored.action).toBe('restored');
      expect(readFileSync(filePath, 'utf8')).toBe('original');
    } finally {
      storage.close();
    }
  });

  it('deletes files that did not exist before when restoring', () => {
    const dataDir = makeTempDir('snapshot-delete');
    const storage = createStorage({ dataDir });
    const root = makeTempDir('snapshot-delete-ws');
    try {
      const filePath = path.join(root, 'new.txt');
      const snapshot = storage.snapshots.recordSnapshot({
        sessionId: 's1',
        path: filePath,
        beforeBytes: null,
        afterBytes: Buffer.from('created'),
      });
      writeFileSync(filePath, 'created');
      const restored = storage.snapshots.restoreSnapshot(snapshot.id);
      expect(restored.action).toBe('deleted');
      expect(existsSync(filePath)).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('restores a turn to the state before its earliest snapshot', () => {
    const dataDir = makeTempDir('snapshot-turn');
    const storage = createStorage({ dataDir });
    const root = makeTempDir('snapshot-turn-ws');
    try {
      const filePath = writeText(root, 'a.txt', 'v0');
      storage.snapshots.recordSnapshot({
        sessionId: 's1',
        turnId: 't1',
        path: filePath,
        beforeBytes: Buffer.from('v0'),
        afterBytes: Buffer.from('v1'),
      });
      writeFileSync(filePath, 'v1');
      storage.snapshots.recordSnapshot({
        sessionId: 's1',
        turnId: 't1',
        path: filePath,
        beforeBytes: Buffer.from('v1'),
        afterBytes: Buffer.from('v2'),
      });
      writeFileSync(filePath, 'v2');
      expect(storage.snapshots.listByTurn('s1', 't1')).toHaveLength(2);
      storage.snapshots.restoreTurn('s1', 't1');
      expect(readFileSync(filePath, 'utf8')).toBe('v0');
    } finally {
      storage.close();
    }
  });
});

describe('patch journal and startup recovery', () => {
  it('recovers incomplete journals by rolling back committed entries', () => {
    const dataDir = makeTempDir('journal-recover');
    const root = makeTempDir('journal-recover-ws');
    const filePath = writeText(root, 'a.txt', 'before');
    const backupPath = writeText(dataDir, 'artifacts/backup-a.bin', 'before');
    const first = createStorage({ dataDir, recoverOnOpen: false });
    const journal = first.patchJournals.create({
      sessionId: 's1',
      entries: [
        {
          path: filePath,
          kind: 'update',
          status: 'committed',
          beforeExists: true,
          backupPath,
        },
      ],
    });
    const artifactPath = writePatchJournalArtifact(dataDir, journal);
    first.patchJournals.update(journal.id, { journalPath: artifactPath });
    first.close();
    // Simulate a crash after the file was written but before the journal finished.
    writeFileSync(filePath, 'after');

    const second = createStorage({ dataDir, recoverOnOpen: true });
    try {
      expect(second.recovery.recovered).toHaveLength(1);
      expect(second.recovery.recovered[0]?.rolledBack).toEqual([filePath]);
      expect(readFileSync(filePath, 'utf8')).toBe('before');
      const updated = second.patchJournals.get(journal.id);
      expect(updated?.status).toBe('rolled_back');
      expect(updated?.finishedAt).toBeTruthy();
      expect(updated?.entries[0]?.status).toBe('rolled_back');
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as { status: string };
      expect(artifact.status).toBe('rolled_back');
    } finally {
      second.close();
    }
  });

  it('rolls back move entries by restoring the source and deleting the destination', () => {
    const dataDir = makeTempDir('journal-move');
    const root = makeTempDir('journal-move-ws');
    const source = path.join(root, 'old.txt');
    const destination = writeText(root, 'new.txt', 'moved');
    const backupPath = writeText(dataDir, 'artifacts/backup-old.bin', 'original');
    const storage = createStorage({ dataDir, recoverOnOpen: false });
    try {
      storage.patchJournals.create({
        sessionId: 's1',
        entries: [
          {
            path: source,
            kind: 'move',
            fromPath: destination,
            status: 'committed',
            beforeExists: true,
            backupPath,
          },
        ],
      });
      const report = recoverIncompletePatchJournals(storage.database, storage.patchJournals);
      expect(report.recovered[0]?.rolledBack).toEqual([source]);
      expect(readFileSync(source, 'utf8')).toBe('original');
      expect(existsSync(destination)).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('marks recovery failed when a backup file is missing', () => {
    const dataDir = makeTempDir('journal-missing');
    const root = makeTempDir('journal-missing-ws');
    const filePath = writeText(root, 'a.txt', 'changed');
    const storage = createStorage({ dataDir, recoverOnOpen: false });
    try {
      const journal = storage.patchJournals.create({
        sessionId: 's1',
        entries: [
          {
            path: filePath,
            kind: 'update',
            status: 'committed',
            beforeExists: true,
            backupPath: path.join(dataDir, 'missing.bin'),
          },
        ],
      });
      const report = recoverIncompletePatchJournals(storage.database, storage.patchJournals);
      expect(report.recovered[0]?.failed).toHaveLength(1);
      expect(storage.patchJournals.get(journal.id)?.status).toBe('failed');
    } finally {
      storage.close();
    }
  });
});
