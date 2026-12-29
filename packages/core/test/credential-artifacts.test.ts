import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStorage, editFile, writeFile } from '../src/index.js';
import { makeWorkspace, writeText } from './helpers.js';

function collectFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('credential artifact redaction', () => {
  it('never persists credential plaintext in snapshots and refuses rollback', () => {
    const ws = makeWorkspace('cred-snapshot');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const envPath = writeText(ws.root, '.env', 'API_KEY=sk-test-secret-before-1234\n');
      const written = writeFile(
        ws.workspace,
        { path: '.env', content: 'API_KEY=sk-test-secret-after-5678\n', overwrite: true },
        { sessionId: 's1', turnId: 't1', snapshots: storage.snapshots },
      );
      expect(written.ok).toBe(true);
      const snapshots = storage.snapshots.listBySession('s1');
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({
        path: envPath,
        beforeExists: true,
      });
      expect(snapshots[0]?.backupPath).toBeUndefined();
      const artifactsDir = path.join(ws.dataDir, 'artifacts');
      for (const file of collectFiles(artifactsDir)) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toContain('sk-test-secret-before-1234');
        expect(content).not.toContain('sk-test-secret-after-5678');
      }
      expect(() => storage.snapshots.restoreSnapshot(snapshots[0]!.id)).toThrow(/凭证.*无法回滚/);

      const edited = editFile(
        ws.workspace,
        {
          path: '.env',
          old_string: 'API_KEY=sk-test-secret-after-5678',
          new_string: 'API_KEY=sk-test-secret-edited-9999',
        },
        { sessionId: 's1', snapshots: storage.snapshots },
      );
      expect(edited.ok).toBe(true);
      expect(storage.snapshots.listBySession('s1')).toHaveLength(2);
      for (const file of collectFiles(artifactsDir)) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toContain('sk-test-secret-after-5678');
        expect(content).not.toContain('sk-test-secret-edited-9999');
      }

      // Non-credential snapshots still persist backups and restore normally.
      writeText(ws.root, 'note.txt', 'old note\n');
      const noteWrite = writeFile(
        ws.workspace,
        { path: 'note.txt', content: 'new note\n', overwrite: true },
        { sessionId: 's1', snapshots: storage.snapshots },
      );
      expect(noteWrite.ok).toBe(true);
      const noteSnapshot = storage.snapshots
        .listBySession('s1')
        .find((snapshot) => snapshot.path.endsWith('note.txt'));
      expect(noteSnapshot?.backupPath).toBeDefined();
      expect(existsSync(noteSnapshot!.backupPath!)).toBe(true);
      const restored = storage.snapshots.restoreSnapshot(noteSnapshot!.id);
      expect(restored.action).toBe('restored');
      expect(readFileSync(path.join(ws.root, 'note.txt'), 'utf8')).toBe('old note\n');
    } finally {
      storage.close();
    }
  });

  it('redacts snapshot backups detected solely by credential path patterns', () => {
    const ws = makeWorkspace('cred-snapshot-path');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      writeText(ws.root, 'certs/server.key', 'PRIVATE-KEY-MATERIAL-TEST\n');
      const result = writeFile(
        ws.workspace,
        { path: 'certs/server.key', content: 'ROTATED-KEY-MATERIAL-TEST\n', overwrite: true },
        { sessionId: 's2', snapshots: storage.snapshots },
      );
      expect(result.ok).toBe(true);
      const snapshot = storage.snapshots.listBySession('s2')[0];
      expect(snapshot?.backupPath).toBeUndefined();
      expect(snapshot?.redacted).toBe(true);
      expect(() => storage.snapshots.restoreSnapshot(snapshot!.id)).toThrow(/凭证.*无法回滚/);
      for (const file of collectFiles(path.join(ws.dataDir, 'artifacts'))) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toContain('PRIVATE-KEY-MATERIAL-TEST');
        expect(content).not.toContain('ROTATED-KEY-MATERIAL-TEST');
      }
    } finally {
      storage.close();
    }
  });

  it('persists the redacted marker for workspace-extra credential patterns and handles new files', () => {
    const ws = makeWorkspace('cred-snapshot-extra');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const extraPath = writeText(ws.root, 'secrets-custom.txt', 'EXTRA-SECRET-MATERIAL\n');
      const snapshot = storage.snapshots.recordSnapshot({
        sessionId: 's3',
        path: extraPath,
        beforeBytes: Buffer.from('EXTRA-SECRET-MATERIAL\n'),
        credential: true,
      });
      expect(snapshot).toMatchObject({ redacted: true, beforeExists: true });
      expect(snapshot.backupPath).toBeUndefined();
      expect(() => storage.snapshots.restoreSnapshot(snapshot.id)).toThrow(/凭证.*无法回滚/);
      for (const file of collectFiles(path.join(ws.dataDir, 'artifacts'))) {
        expect(readFileSync(file, 'utf8')).not.toContain('EXTRA-SECRET-MATERIAL');
      }

      // Creating a new credential file stores no plaintext; rollback only deletes it.
      const created = writeFile(
        ws.workspace,
        { path: '.env', content: 'API_KEY=sk-test-new-credential-1234\n' },
        { sessionId: 's4', snapshots: storage.snapshots },
      );
      expect(created.ok).toBe(true);
      const createSnapshot = storage.snapshots.listBySession('s4')[0];
      expect(createSnapshot).toMatchObject({ beforeExists: false, redacted: true });
      expect(createSnapshot?.backupPath).toBeUndefined();
      for (const file of collectFiles(path.join(ws.dataDir, 'artifacts'))) {
        expect(readFileSync(file, 'utf8')).not.toContain('sk-test-new-credential-1234');
      }
      const restored = storage.snapshots.restoreSnapshot(createSnapshot!.id);
      expect(restored.action).toBe('deleted');
      expect(existsSync(path.join(ws.root, '.env'))).toBe(false);
    } finally {
      storage.close();
    }
  });
});
