import { chmodSync, readFileSync, statSync } from 'node:fs';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import {
  createStorage,
  editFile,
  encodeText,
  ReadTracker,
  writeFile,
} from '../src/index.js';
import { makeWorkspace, writeText } from './helpers.js';

describe('write_file', () => {
  it('creates new files with UTF-8/LF, parent directories and a snapshot', () => {
    const { root, dataDir, workspace } = makeWorkspace('write-new');
    const storage = createStorage({ dataDir });
    const tracker = new ReadTracker();
    try {
      const result = writeFile(
        workspace,
        { path: 'nested/new.txt', content: 'a\r\nb\r\n' },
        { sessionId: 's1', turnId: 't1', tracker, snapshots: storage.snapshots },
      );
      expect(result.ok).toBe(true);
      expect(result.content).toContain('新建');
      const target = `${root}/nested/new.txt`;
      expect(readFileSync(target, 'utf8')).toBe('a\nb\n');
      const files = result.metadata?.files as { kind: string; addedLines: number }[];
      expect(files[0]?.kind).toBe('create');
      expect(files[0]?.addedLines).toBe(2);
      const snapshots = storage.snapshots.listByTurn('s1', 't1');
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.beforeExists).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('requires a prior read or overwrite:true for existing files', () => {
    const { root, workspace } = makeWorkspace('write-existing');
    writeText(root, 'a.txt', 'old');
    const tracker = new ReadTracker();
    const blocked = writeFile(workspace, { path: 'a.txt', content: 'new' }, { sessionId: 's1', tracker });
    expect(blocked.ok).toBe(false);
    expect(blocked.content).toContain('overwrite:true');

    const overwrite = writeFile(
      workspace,
      { path: 'a.txt', content: 'new', overwrite: true },
      { sessionId: 's1', tracker },
    );
    expect(overwrite.ok).toBe(true);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('new');

    tracker.record('s1', `${root}/a.txt`, {
      mtimeMs: 0,
      size: 3,
      hash: '0'.repeat(64),
    });
    // Stale tracker record must block even with overwrite:true.
    const stale = writeFile(
      workspace,
      { path: 'a.txt', content: 'newer', overwrite: true },
      { sessionId: 's1', tracker },
    );
    expect(stale.ok).toBe(false);
    expect(stale.content).toContain('已被修改');
  });

  it('preserves CRLF, UTF-8 BOM, UTF-16 and GB18030 encodings', () => {
    const { root, workspace } = makeWorkspace('write-enc');
    writeText(root, 'crlf.txt', 'one\r\ntwo\r\n');
    const crlf = writeFile(workspace, { path: 'crlf.txt', content: 'a\nb\n', overwrite: true });
    expect(crlf.ok).toBe(true);
    expect(readFileSync(`${root}/crlf.txt`, 'utf8')).toBe('a\r\nb\r\n');

    writeText(root, 'bom.txt', encodeText('old\n', 'utf-8', true));
    const bom = writeFile(workspace, { path: 'bom.txt', content: 'new\n', overwrite: true });
    expect(bom.ok).toBe(true);
    const bomBytes = readFileSync(`${root}/bom.txt`);
    expect(bomBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(bomBytes.subarray(3).toString('utf8')).toBe('new\n');

    writeText(root, 'utf16.txt', encodeText('old\n', 'utf-16le', true));
    const utf16 = writeFile(workspace, { path: 'utf16.txt', content: 'new\n', overwrite: true });
    expect(utf16.ok).toBe(true);
    expect(readFileSync(`${root}/utf16.txt`).equals(encodeText('new\n', 'utf-16le', true))).toBe(true);

    writeText(root, 'gbk.txt', iconv.encode('旧内容\n', 'gb18030'));
    const gbk = writeFile(workspace, { path: 'gbk.txt', content: '新内容\n', overwrite: true });
    expect(gbk.ok).toBe(true);
    expect(iconv.decode(readFileSync(`${root}/gbk.txt`), 'gb18030')).toBe('新内容\n');
  });

  it('preserves the trailing newline state of existing files', () => {
    const { root, workspace } = makeWorkspace('write-trailing');
    writeText(root, 'with.txt', 'old\n');
    writeFile(workspace, { path: 'with.txt', content: 'new', overwrite: true });
    expect(readFileSync(`${root}/with.txt`, 'utf8')).toBe('new\n');
    writeText(root, 'without.txt', 'old');
    writeFile(workspace, { path: 'without.txt', content: 'new\n', overwrite: true });
    expect(readFileSync(`${root}/without.txt`, 'utf8')).toBe('new');
  });

  it('rejects content that cannot be represented in the original encoding', () => {
    const { root, workspace } = makeWorkspace('write-unrep');
    const original = 'Grüße aus München\n';
    writeText(root, 'latin1.txt', iconv.encode(original, 'iso-8859-1'));
    const result = writeFile(workspace, { path: 'latin1.txt', content: '中文\n', overwrite: true });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('无法用原编码');
    expect(iconv.decode(readFileSync(`${root}/latin1.txt`), 'iso-8859-1')).toBe(original);
  });

  it('rejects files over the 10 MiB write limit', () => {
    const { workspace } = makeWorkspace('write-limit');
    const huge = 'a'.repeat(10 * 1024 * 1024 + 1);
    const result = writeFile(workspace, { path: 'huge.txt', content: huge });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('过大');
  });

  it('rejects outside, denied and binary targets', () => {
    const { root, dataDir, workspace } = makeWorkspace('write-errors');
    writeText(root, 'bin.dat', Buffer.from([0x00, 0x01, 0x02]));
    expect(writeFile(workspace, { path: '../x.txt', content: 'x' }).content).toContain('超出工作区范围');
    expect(writeFile(workspace, { path: `${dataDir}/x.txt`, content: 'x' }).content).toContain('数据目录');
    expect(writeFile(workspace, { path: 'bin.dat', content: 'x', overwrite: true }).content).toContain('二进制');
  });
});

describe('edit_file', () => {
  it('replaces a unique exact match and reports the mode', () => {
    const { root, workspace } = makeWorkspace('edit-exact');
    writeText(root, 'a.ts', 'const a = 1;\nconst b = 2;\n');
    const result = editFile(workspace, { path: 'a.ts', old_string: 'const b = 2;', new_string: 'const b = 3;' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('精确匹配');
    expect(readFileSync(`${root}/a.ts`, 'utf8')).toBe('const a = 1;\nconst b = 3;\n');
  });

  it('detects overlapping occurrences for uniqueness and replaces non-overlapping ones', () => {
    const { root, workspace } = makeWorkspace('edit-overlap');
    writeText(root, 'a.txt', 'aaa\n');
    const ambiguous = editFile(workspace, { path: 'a.txt', old_string: 'aa', new_string: 'b' });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.content).toContain('出现 2 次');
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('aaa\n');
    const all = editFile(workspace, { path: 'a.txt', old_string: 'aa', new_string: 'b', replace_all: true });
    expect(all.ok).toBe(true);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('ba\n');
  });

  it('rejects ambiguous overlapping normalized line blocks', () => {
    const { root, workspace } = makeWorkspace('edit-overlap-norm');
    writeText(root, 'a.txt', '\u201cdup\u201d\n\u201cdup\u201d\n\u201cdup\u201d\n');
    const result = editFile(workspace, {
      path: 'a.txt',
      old_string: '"dup"\n"dup"',
      new_string: 'x',
    });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('归一化匹配到 2 处');
  });

  it('rejects ambiguous exact matches unless replace_all is set', () => {
    const { root, workspace } = makeWorkspace('edit-multi');
    writeText(root, 'a.txt', 'foo\nbar\nfoo\n');
    const ambiguous = editFile(workspace, { path: 'a.txt', old_string: 'foo', new_string: 'baz' });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.content).toContain('出现 2 次');
    expect(ambiguous.content).toContain('行号：1, 3');
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('foo\nbar\nfoo\n');

    const all = editFile(workspace, {
      path: 'a.txt',
      old_string: 'foo',
      new_string: 'baz',
      replace_all: true,
    });
    expect(all.ok).toBe(true);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('baz\nbar\nbaz\n');
  });

  it('returns diagnostics on zero matches without modifying the file', () => {
    const { root, workspace } = makeWorkspace('edit-zero');
    writeText(root, 'a.txt', 'alpha\nbeta\ngamma\n');
    const result = editFile(workspace, { path: 'a.txt', old_string: 'betta', new_string: 'delta' });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('未找到 old_string 的匹配');
    expect(result.content).toContain('最相似的行');
    expect(result.content).toContain('文件前 20 行');
    expect(result.content).toContain('未修改任何文件');
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('alpha\nbeta\ngamma\n');

    const applied = editFile(workspace, { path: 'a.txt', old_string: 'delta', new_string: 'gamma' });
    expect(applied.ok).toBe(false);
    expect(applied.content).toContain('可能已经应用过该修改');
  });

  it('matches curly quotes/dashes and trailing whitespace via conservative normalization', () => {
    const { root, workspace } = makeWorkspace('edit-norm');
    writeText(root, 'a.txt', 'const msg = \u201cHello\u201d;   \nconst n = 1 \u2013 2;\t\n');
    const quotes = editFile(workspace, {
      path: 'a.txt',
      old_string: 'const msg = "Hello";',
      new_string: 'const msg = "Hi";',
    });
    expect(quotes.ok).toBe(true);
    expect(quotes.content).toContain('[matched with normalization: quotes/dashes, trailing-whitespace]');
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('const msg = "Hi";\nconst n = 1 \u2013 2;\t\n');

    const dashes = editFile(workspace, {
      path: 'a.txt',
      old_string: 'const n = 1 - 2;',
      new_string: 'const n = 3;',
    });
    expect(dashes.ok).toBe(true);
    expect(dashes.content).toContain('quotes/dashes');
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('const msg = "Hi";\nconst n = 3;\n');
  });

  it('reports only the normalization kinds actually used by the matched lines', () => {
    const { root, workspace } = makeWorkspace('edit-norm-kinds');
    writeText(root, 'a.txt', '\u201cunrelated\u201d line\nmatch me\n');
    const result = editFile(workspace, { path: 'a.txt', old_string: 'match me   ', new_string: 'matched' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('[matched with normalization: trailing-whitespace]');
    expect(result.content).not.toContain('quotes/dashes');
  });

  it('does not apply NFKC or other Unicode folding', () => {
    const { root, workspace } = makeWorkspace('edit-nfkc');
    writeText(root, 'a.txt', 'const x = \uff21;\nconst y = \ufb01le;\nconst z = \u2460;\n');
    // Full-width A must not match ASCII A.
    const fullWidth = editFile(workspace, { path: 'a.txt', old_string: 'const x = A;', new_string: 'const x = B;' });
    expect(fullWidth.ok).toBe(false);
    // Ligature ﬁ must not match "fi".
    const ligature = editFile(workspace, { path: 'a.txt', old_string: 'const y = file;', new_string: 'const y = f;' });
    expect(ligature.ok).toBe(false);
    // Circled digit ① must not match "1".
    const circled = editFile(workspace, { path: 'a.txt', old_string: 'const z = 1;', new_string: 'const z = 2;' });
    expect(circled.ok).toBe(false);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('const x = \uff21;\nconst y = \ufb01le;\nconst z = \u2460;\n');
  });

  it('maps normalized matches back to original offsets with mixed EOL and CRLF', () => {
    const { root, workspace } = makeWorkspace('edit-offsets');
    const original = 'first\r\n\u201cquoted\u201d line   \r\nthird\nfourth\r\n';
    writeText(root, 'a.txt', original);
    const result = editFile(workspace, {
      path: 'a.txt',
      old_string: '"quoted" line',
      new_string: 'replaced\nline',
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('first\r\nreplaced\r\nline\r\nthird\nfourth\r\n');
  });

  it('preserves BOM, UTF-16 and GB18030 encodings on edit', () => {
    const { root, workspace } = makeWorkspace('edit-enc');
    writeText(root, 'bom.txt', encodeText('alpha\nbeta\n', 'utf-8', true));
    expect(editFile(workspace, { path: 'bom.txt', old_string: 'beta', new_string: 'gamma' }).ok).toBe(true);
    expect(readFileSync(`${root}/bom.txt`).equals(encodeText('alpha\ngamma\n', 'utf-8', true))).toBe(true);

    writeText(root, 'utf16.txt', encodeText('alpha\nbeta\n', 'utf-16le', true));
    expect(editFile(workspace, { path: 'utf16.txt', old_string: 'beta', new_string: 'gamma' }).ok).toBe(true);
    expect(readFileSync(`${root}/utf16.txt`).equals(encodeText('alpha\ngamma\n', 'utf-16le', true))).toBe(true);

    writeText(root, 'gbk.txt', iconv.encode('第一行\n第二行\n', 'gb18030'));
    expect(editFile(workspace, { path: 'gbk.txt', old_string: '第二行', new_string: '新行' }).ok).toBe(true);
    expect(iconv.decode(readFileSync(`${root}/gbk.txt`), 'gb18030')).toBe('第一行\n新行\n');
  });

  it('rejects ambiguous normalized matches and supports replace_all', () => {
    const { root, workspace } = makeWorkspace('edit-norm-multi');
    writeText(root, 'a.txt', '\u201cdup\u201d\nother\n\u201cdup\u201d\n');
    const ambiguous = editFile(workspace, { path: 'a.txt', old_string: '"dup"', new_string: 'x' });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.content).toContain('归一化匹配到 2 处');
    expect(ambiguous.content).toContain('行号：1, 3');
    const all = editFile(workspace, {
      path: 'a.txt',
      old_string: '"dup"',
      new_string: 'x',
      replace_all: true,
    });
    expect(all.ok).toBe(true);
    expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('x\nother\nx\n');
  });

  it('only matches whole lines in normalization mode (no partial-line fuzzy match)', () => {
    const { root, workspace } = makeWorkspace('edit-wholeline');
    writeText(root, 'a.txt', 'prefix \u201cquoted\u201d suffix\n');
    const result = editFile(workspace, { path: 'a.txt', old_string: '"quoted"', new_string: 'x' });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('未找到 old_string 的匹配');
  });

  it('detects stale files modified after a tracked read', () => {
    const { root, workspace } = makeWorkspace('edit-stale');
    const filePath = writeText(root, 'a.txt', 'one\ntwo\n');
    const tracker = new ReadTracker();
    tracker.record('s1', filePath, {
      mtimeMs: 0,
      size: 8,
      hash: 'f'.repeat(64),
    });
    const result = editFile(
      workspace,
      { path: 'a.txt', old_string: 'one', new_string: 'ONE' },
      { sessionId: 's1', tracker },
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('已被修改');
    expect(readFileSync(filePath, 'utf8')).toBe('one\ntwo\n');
  });

  it('records snapshots that restore the pre-edit content', () => {
    const { root, dataDir, workspace } = makeWorkspace('edit-snapshot');
    const storage = createStorage({ dataDir });
    try {
      writeText(root, 'a.txt', 'before\n');
      const result = editFile(
        workspace,
        { path: 'a.txt', old_string: 'before', new_string: 'after' },
        { sessionId: 's1', turnId: 't1', snapshots: storage.snapshots },
      );
      expect(result.ok).toBe(true);
      expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('after\n');
      storage.snapshots.restoreTurn('s1', 't1');
      expect(readFileSync(`${root}/a.txt`, 'utf8')).toBe('before\n');
    } finally {
      storage.close();
    }
  });

  it('rejects invalid byte sequences for editing', () => {
    const { root, workspace } = makeWorkspace('edit-invalid');
    writeText(root, 'bad.txt', Buffer.from([0x61, 0xc3, 0x28, 0x62]));
    const result = editFile(workspace, { path: 'bad.txt', old_string: 'a', new_string: 'b' });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('无法编辑');
  });

  it('preserves POSIX executable permission bits across atomic writes', () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, workspace } = makeWorkspace('edit-mode');
    const filePath = writeText(root, 'script.sh', '#!/bin/sh\necho old\n');
    chmodSync(filePath, 0o755);
    expect(editFile(workspace, { path: 'script.sh', old_string: 'old', new_string: 'new' }).ok).toBe(true);
    expect(statSync(filePath).mode & 0o777).toBe(0o755);
  });
});
