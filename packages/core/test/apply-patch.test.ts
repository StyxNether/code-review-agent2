import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyPatch,
  createStorage,
  encodeText,
  parsePatch,
  PatchParseError,
  ReadTracker,
} from '../src/index.js';
import { makeTempDir, makeWorkspace, writeText } from './helpers.js';

describe('patch parser', () => {
  it('rejects malformed patches and git diff headers', () => {
    expect(() => parsePatch('')).toThrow(PatchParseError);
    expect(() => parsePatch('*** Begin Patch\n*** End Patch')).not.toThrow();
    expect(() => parsePatch('*** Begin Patch\n*** Add File: a.txt\nhello\n*** End Patch')).toThrow(
      /\+ 开头/,
    );
    expect(() => parsePatch('*** Begin Patch\ndiff --git a/x b/x\n*** End Patch')).toThrow(/git diff/);
    expect(() => parsePatch('*** Begin Patch\n*** Unknown: x\n*** End Patch')).toThrow(/无法识别/);
    expect(() => parsePatch('*** Begin Patch\n*** Update File: a.txt\n*** End Patch')).toThrow(/缺少 hunk/);
    expect(() => parsePatch('*** Begin Patch\n*** Add File: a.txt\n+x')).toThrow(/End Patch/);
  });

  it('parses Add/Update/Delete/Move with @@ anchors and End of File', () => {
    const parsed = parsePatch(
      [
        '*** Begin Patch',
        '*** Add File: new.txt',
        '+hello',
        '+world',
        '*** Update File: a.txt',
        '*** Move to: b.txt',
        '@@ anchor',
        ' keep',
        '-old',
        '+new',
        '*** End of File',
        '*** Delete File: c.txt',
        '*** End Patch',
      ].join('\n'),
    );
    expect(parsed.operations).toHaveLength(3);
    expect(parsed.operations[0]).toEqual({ kind: 'add', path: 'new.txt', content: 'hello\nworld\n' });
    const update = parsed.operations[1];
    expect(update?.kind).toBe('update');
    if (update?.kind === 'update') {
      expect(update.moveTo).toBe('b.txt');
      expect(update.hunks[0]?.anchor).toBe('anchor');
      expect(update.hunks[0]?.endOfFile).toBe(true);
      expect(update.hunks[0]?.lines).toEqual([
        { type: 'context', text: 'keep' },
        { type: 'remove', text: 'old' },
        { type: 'add', text: 'new' },
      ]);
    }
    expect(parsed.operations[2]).toEqual({ kind: 'delete', path: 'c.txt' });
  });

  it('accepts hunk content lines that start with +++ or ---', () => {
    const parsed = parsePatch(
      [
        '*** Begin Patch',
        '*** Add File: notes.md',
        '+++ heading',
        '*** Update File: a.txt',
        '@@',
        '--- old line',
        '+++ new line',
        '*** End Patch',
      ].join('\n'),
    );
    expect(parsed.operations[0]).toEqual({ kind: 'add', path: 'notes.md', content: '++ heading\n' });
    const update = parsed.operations[1];
    if (update?.kind === 'update') {
      expect(update.hunks[0]?.lines).toEqual([
        { type: 'remove', text: '-- old line' },
        { type: 'add', text: '++ new line' },
      ]);
    }
  });
});

describe('apply_patch', () => {
  it('applies multi-file Add/Update/Delete/Move and records a committed journal', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-multi');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'a.txt', 'one\ntwo\nthree\n');
      writeText(root, 'c.txt', 'delete me\n');
      writeText(root, 'd.txt', 'move me\n');
      const patch = [
        '*** Begin Patch',
        '*** Add File: new.txt',
        '+hello',
        '+world',
        '*** Update File: a.txt',
        '@@',
        ' one',
        '-two',
        '+TWO',
        ' three',
        '*** Delete File: c.txt',
        '*** Update File: d.txt',
        '*** Move to: moved.txt',
        '@@',
        '-move me',
        '+moved content',
        '*** End Patch',
      ].join('\n');
      const result = applyPatch(
        workspace,
        { patch, purpose: '多文件修改' },
        { dataDir, patchJournals: storage.patchJournals, snapshots: storage.snapshots, sessionId: 's1' },
      );
      expect(result.ok).toBe(true);
      expect(readFileSync(path.join(root, 'new.txt'), 'utf8')).toBe('hello\nworld\n');
      expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
      expect(existsSync(path.join(root, 'c.txt'))).toBe(false);
      expect(existsSync(path.join(root, 'd.txt'))).toBe(false);
      expect(readFileSync(path.join(root, 'moved.txt'), 'utf8')).toBe('moved content\n');
      const journal = storage.patchJournals.list()[0];
      expect(journal?.status).toBe('committed');
      expect(journal?.finishedAt).toBeTruthy();
      expect(journal?.entries.every((entry) => entry.status === 'committed')).toBe(true);
      expect(journal?.journalPath && existsSync(journal.journalPath)).toBe(true);
      const files = result.metadata?.files as { kind: string; path: string }[];
      expect(files.map((file) => file.kind).sort()).toEqual(['create', 'delete', 'move', 'update']);
    } finally {
      storage.close();
    }
  });

  it('supports @@ anchors and *** End of File disambiguation', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-anchor');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'dup.txt', 'section A\nvalue = 1\nsection B\nvalue = 1\n');
      const anchored = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: dup.txt',
            '@@ section B',
            ' section B',
            '-value = 1',
            '+value = 2',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(anchored.ok).toBe(true);
      expect(readFileSync(path.join(root, 'dup.txt'), 'utf8')).toBe(
        'section A\nvalue = 1\nsection B\nvalue = 2\n',
      );

      writeText(root, 'eof.txt', 'head\nvalue = 1\ntail\nvalue = 1\n');
      const eof = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: eof.txt',
            '@@',
            '-value = 1',
            '+value = 9',
            '*** End of File',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(eof.ok).toBe(true);
      expect(readFileSync(path.join(root, 'eof.txt'), 'utf8')).toBe('head\nvalue = 1\ntail\nvalue = 9\n');
    } finally {
      storage.close();
    }
  });

  it('rejects anchorless pure-add hunks while keeping @@ and End of File additions valid', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-pure-add');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'target.txt', 'head\nbody\n');
      writeText(root, 'other.txt', 'alpha\n');
      const rejected = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: other.txt',
            '@@',
            '-alpha',
            '+ALPHA',
            '*** Update File: target.txt',
            '+must not be inserted at top',
            '*** End Patch',
          ].join('\n'),
        },
        {
          dataDir,
          patchJournals: storage.patchJournals,
          snapshots: storage.snapshots,
          sessionId: 's1',
        },
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.content).toContain('纯新增');
      expect(rejected.content).toContain('@@');
      expect(rejected.content).toContain('End of File');
      expect(readFileSync(path.join(root, 'target.txt'), 'utf8')).toBe('head\nbody\n');
      expect(readFileSync(path.join(root, 'other.txt'), 'utf8')).toBe('alpha\n');
      expect(storage.patchJournals.list()).toHaveLength(0);

      // @@ anchored pure-add inserts after the anchor line.
      writeText(root, 'anchor-add.txt', 'head\nsection B\nvalue = 1\n');
      const anchoredAdd = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: anchor-add.txt',
            '@@ section B',
            '+inserted after anchor',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(anchoredAdd.ok).toBe(true);
      expect(readFileSync(path.join(root, 'anchor-add.txt'), 'utf8')).toBe(
        'head\nsection B\ninserted after anchor\nvalue = 1\n',
      );

      // *** End of File pure-add appends at the end.
      writeText(root, 'eof-add.txt', 'head\n');
      const eofAdd = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: eof-add.txt',
            '+tail added',
            '*** End of File',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(eofAdd.ok).toBe(true);
      expect(readFileSync(path.join(root, 'eof-add.txt'), 'utf8')).toBe('head\ntail added\n');
    } finally {
      storage.close();
    }
  });

  it('pre-validates the whole patch in memory (all-or-nothing)', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-prevalidate');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'a.txt', 'alpha\n');
      const result = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: a.txt',
            '@@',
            '-alpha',
            '+ALPHA',
            '*** Update File: missing.txt',
            '@@',
            '-x',
            '+y',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(result.ok).toBe(false);
      expect(result.content).toContain('missing.txt');
      expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
      expect(storage.patchJournals.list()).toHaveLength(0);
    } finally {
      storage.close();
    }
  });

  it('rejects ambiguous hunk context', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-ambiguous');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'a.txt', 'same\nsame\n');
      const result = applyPatch(
        workspace,
        {
          patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-same', '+changed', '*** End Patch'].join(
            '\n',
          ),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(result.ok).toBe(false);
      expect(result.content).toContain('不唯一');
      expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('same\nsame\n');
    } finally {
      storage.close();
    }
  });

  it('enforces file-count and patch-size limits', () => {
    const { dataDir, workspace } = makeWorkspace('patch-limits');
    const storage = createStorage({ dataDir });
    try {
      const many = ['*** Begin Patch'];
      for (let index = 0; index < 21; index += 1) {
        many.push(`*** Add File: f${index}.txt`, '+x');
      }
      many.push('*** End Patch');
      const tooMany = applyPatch(
        workspace,
        { patch: many.join('\n') },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(tooMany.ok).toBe(false);
      expect(tooMany.content).toContain('涉及文件过多');

      const huge = `*** Begin Patch\n*** Add File: big.txt\n+${'x'.repeat(1024 * 1024 + 10)}\n*** End Patch`;
      const tooLarge = applyPatch(
        workspace,
        { patch: huge },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(tooLarge.ok).toBe(false);
      expect(tooLarge.content).toContain('补丁文本过大');
    } finally {
      storage.close();
    }
  });

  it('rejects outside, credential and data-directory paths', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-paths');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, '.env', 'KEY=value\n');
      const outside = applyPatch(
        workspace,
        { patch: '*** Begin Patch\n*** Add File: ../escape.txt\n+x\n*** End Patch' },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(outside.ok).toBe(false);
      expect(outside.content).toContain('超出工作区范围');

      const credential = applyPatch(
        workspace,
        { patch: '*** Begin Patch\n*** Update File: .env\n@@\n-KEY=value\n+KEY=other\n*** End Patch' },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(credential.ok).toBe(false);
      expect(credential.content).toContain('凭证类路径');

      const data = applyPatch(
        workspace,
        { patch: `*** Begin Patch\n*** Add File: ${path.join(dataDir, 'x.txt')}\n+x\n*** End Patch` },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(data.ok).toBe(false);
      expect(data.content).toContain('数据目录');
    } finally {
      storage.close();
    }
  });

  it('rejects stale files modified after a tracked read', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-stale');
    const storage = createStorage({ dataDir });
    try {
      const filePath = writeText(root, 'a.txt', 'old\n');
      const tracker = new ReadTracker();
      tracker.record('s1', filePath, { mtimeMs: 0, size: 4, hash: '0'.repeat(64) });
      const result = applyPatch(
        workspace,
        { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch' },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1', tracker },
      );
      expect(result.ok).toBe(false);
      expect(result.content).toContain('已被修改');
      expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    } finally {
      storage.close();
    }
  });

  it('rejects stale and oversized Delete File targets without side effects', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-delete-guards');
    const storage = createStorage({ dataDir });
    try {
      const stalePath = writeText(root, 'stale.txt', 'old\n');
      const otherPath = writeText(root, 'other.txt', 'other\n');
      const tracker = new ReadTracker();
      tracker.record('s1', stalePath, { mtimeMs: 0, size: 4, hash: '0'.repeat(64) });
      const stale = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: other.txt',
            '@@',
            '-other',
            '+OTHER',
            '*** Delete File: stale.txt',
            '*** End Patch',
          ].join('\n'),
        },
        {
          dataDir,
          patchJournals: storage.patchJournals,
          snapshots: storage.snapshots,
          sessionId: 's1',
          tracker,
        },
      );
      expect(stale.ok).toBe(false);
      expect(stale.content).toContain('已被修改');
      expect(existsSync(stalePath)).toBe(true);
      expect(readFileSync(otherPath, 'utf8')).toBe('other\n');
      expect(storage.patchJournals.list()).toHaveLength(0);
      expect(storage.snapshots.listBySession('s1')).toHaveLength(0);

      const bigPath = path.join(root, 'big.bin');
      writeFileSync(bigPath, Buffer.alloc(10 * 1024 * 1024 + 1, 1));
      const big = applyPatch(
        workspace,
        { patch: '*** Begin Patch\n*** Delete File: big.bin\n*** End Patch' },
        { dataDir, patchJournals: storage.patchJournals, snapshots: storage.snapshots, sessionId: 's1' },
      );
      expect(big.ok).toBe(false);
      expect(big.content).toContain('过大');
      expect(existsSync(bigPath)).toBe(true);
      expect(storage.patchJournals.list()).toHaveLength(0);
      expect(storage.snapshots.listBySession('s1')).toHaveLength(0);
      const snapshotsDir = path.join(dataDir, 'artifacts', 'snapshots');
      expect(existsSync(snapshotsDir) ? readdirSync(snapshotsDir) : []).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it('rolls back committed files when a later write fails', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-rollback');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'a.txt', 'alpha\n');
      writeText(root, 'c.txt', 'gamma\n');
      const patch = [
        '*** Begin Patch',
        '*** Update File: a.txt',
        '@@',
        '-alpha',
        '+ALPHA',
        '*** Add File: b.txt',
        '+beta',
        '*** Update File: c.txt',
        '@@',
        '-gamma',
        '+GAMMA',
        '*** End Patch',
      ].join('\n');
      const result = applyPatch(
        workspace,
        { patch },
        {
          dataDir,
          patchJournals: storage.patchJournals,
          snapshots: storage.snapshots,
          sessionId: 's1',
          hooks: {
            beforeWrite: (absolutePath) => {
              if (absolutePath.endsWith('c.txt')) {
                throw new Error('simulated disk failure');
              }
            },
          },
        },
      );
      expect(result.ok).toBe(false);
      expect(result.content).toContain('simulated disk failure');
      expect(result.content).toContain('恢复日志');
      expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('alpha\n');
      expect(existsSync(path.join(root, 'b.txt'))).toBe(false);
      expect(readFileSync(path.join(root, 'c.txt'), 'utf8')).toBe('gamma\n');
      const journal = storage.patchJournals.list()[0];
      expect(journal?.status).toBe('rolled_back');
      expect(journal?.entries.map((entry) => entry.status)).toEqual([
        'rolled_back',
        'rolled_back',
        'rolled_back',
      ]);
      const metadata = result.metadata?.patchJournal as {
        committed: string[];
        rolledBack: string[];
        failed: { path: string; error: string }[];
        journalPath: string;
      };
      expect(metadata.committed).toEqual([]);
      expect(metadata.rolledBack).toEqual(['c.txt', 'b.txt', 'a.txt']);
      expect(metadata.failed[0]?.path).toBe('c.txt');
      expect(existsSync(metadata.journalPath)).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('rolls back move operations when a later write fails', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-move-rollback');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'd.txt', 'move me\n');
      writeText(root, 'e.txt', 'keep\n');
      const patch = [
        '*** Begin Patch',
        '*** Update File: d.txt',
        '*** Move to: moved.txt',
        '@@',
        '-move me',
        '+moved',
        '*** Update File: e.txt',
        '@@',
        '-keep',
        '+KEEP',
        '*** End Patch',
      ].join('\n');
      const result = applyPatch(
        workspace,
        { patch },
        {
          dataDir,
          patchJournals: storage.patchJournals,
          snapshots: storage.snapshots,
          sessionId: 's1',
          hooks: {
            beforeWrite: (absolutePath) => {
              if (absolutePath.endsWith('e.txt')) {
                throw new Error('boom');
              }
            },
          },
        },
      );
      expect(result.ok).toBe(false);
      expect(readFileSync(path.join(root, 'd.txt'), 'utf8')).toBe('move me\n');
      expect(existsSync(path.join(root, 'moved.txt'))).toBe(false);
      expect(readFileSync(path.join(root, 'e.txt'), 'utf8')).toBe('keep\n');
    } finally {
      storage.close();
    }
  });

  it('preserves CRLF and BOM when updating files', () => {
    const { root, dataDir, workspace } = makeWorkspace('patch-enc');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'crlf.txt', 'one\r\ntwo\r\n');
      writeText(root, 'bom.txt', encodeText('alpha\nbeta\n', 'utf-8', true));
      const result = applyPatch(
        workspace,
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: crlf.txt',
            '@@',
            '-two',
            '+TWO',
            '*** Update File: bom.txt',
            '@@',
            '-beta',
            '+BETA',
            '*** End Patch',
          ].join('\n'),
        },
        { dataDir, patchJournals: storage.patchJournals, sessionId: 's1' },
      );
      expect(result.ok).toBe(true);
      expect(readFileSync(path.join(root, 'crlf.txt'), 'utf8')).toBe('one\r\nTWO\r\n');
      expect(readFileSync(path.join(root, 'bom.txt')).equals(encodeText('alpha\nBETA\n', 'utf-8', true))).toBe(
        true,
      );
    } finally {
      storage.close();
    }
  });

  it('recovers a crashed patch journal on the next storage open', () => {
    const dataDir = makeTempDir('patch-crash-data');
    const { root, workspace } = makeWorkspace('patch-crash');
    const filePath = writeText(root, 'a.txt', 'original\n');
    const first = createStorage({ dataDir, recoverOnOpen: false });
    const backupPath = writeText(dataDir, 'artifacts/backup.bin', 'original\n');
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
    first.close();
    // Simulate a crash after writing the file but before finishing the journal.
    writeText(root, 'a.txt', 'half-applied\n');
    const second = createStorage({ dataDir, recoverOnOpen: true });
    try {
      expect(second.recovery.recovered[0]?.journalId).toBe(journal.id);
      expect(readFileSync(filePath, 'utf8')).toBe('original\n');
      expect(second.patchJournals.get(journal.id)?.status).toBe('rolled_back');
      // The workspace remains usable after recovery.
      const applied = applyPatch(
        workspace,
        { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-original\n+updated\n*** End Patch' },
        { dataDir, patchJournals: second.patchJournals, sessionId: 's1' },
      );
      expect(applied.ok).toBe(true);
      expect(readFileSync(filePath, 'utf8')).toBe('updated\n');
    } finally {
      second.close();
    }
  });
});
