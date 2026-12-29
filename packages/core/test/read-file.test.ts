import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeText, readFile, ReadTracker } from '../src/files/index.js';
import { makeWorkspace, writeText } from './helpers.js';

describe('read_file', () => {
  it('returns a header, numbered lines and pagination info', () => {
    const { root, workspace } = makeWorkspace('read-basic');
    writeText(root, 'a.txt', 'line1\nline2\nline3\n');
    const result = readFile(workspace, { path: 'a.txt' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('a.txt（共 3 行，显示 1-3）');
    expect(result.content).toContain('   1 | line1');
    expect(result.content).toContain('   3 | line3');
    expect(result.metadata?.readInfo).toMatchObject({
      totalLines: 3,
      startLine: 1,
      endLine: 3,
      truncated: false,
      encoding: 'utf-8',
    });
  });

  it('paginates with offset/limit and reports next_offset', () => {
    const { root, workspace } = makeWorkspace('read-page');
    writeText(root, 'a.txt', 'l1\nl2\nl3\nl4\nl5');
    const result = readFile(workspace, { path: 'a.txt', offset: 2, limit: 2 });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('显示 2-3');
    expect(result.content).toContain('   2 | l2');
    expect(result.content).toContain('   3 | l3');
    expect(result.content).not.toContain('   4 | l4');
    expect(result.content).toContain('offset=4');
    expect(result.truncated).toBe(true);
    expect(result.metadata?.readInfo).toMatchObject({ nextOffset: 4, truncated: true });
  });

  it('handles empty files and out-of-range offsets', () => {
    const { root, workspace } = makeWorkspace('read-empty');
    writeText(root, 'empty.txt', '');
    const empty = readFile(workspace, { path: 'empty.txt' });
    expect(empty.ok).toBe(true);
    expect(empty.content).toContain('共 0 行，显示 0-0');
    expect(empty.content).toContain('空文件');

    const outOfRange = readFile(workspace, { path: 'empty.txt', offset: 2 });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.content.startsWith('错误：')).toBe(true);

    writeText(root, 'one.txt', 'only');
    const tooFar = readFile(workspace, { path: 'one.txt', offset: 5 });
    expect(tooFar.ok).toBe(false);
    expect(tooFar.content).toContain('offset 超出范围');
  });

  it('returns structured errors for missing files, directories, outside and denied paths', () => {
    const { root, dataDir, workspace } = makeWorkspace('read-errors');
    writeText(root, 'dir/file.txt', 'x');
    writeText(dataDir, 'models.json', '{}');
    expect(readFile(workspace, { path: 'missing.txt' }).content).toContain('文件不存在');
    expect(readFile(workspace, { path: 'dir' }).content).toContain('目录');
    expect(readFile(workspace, { path: '../outside.txt' }).content).toContain('超出工作区范围');
    expect(readFile(workspace, { path: path.join(dataDir, 'models.json') }).content).toContain('数据目录');
  });

  it('rejects binary, PDF and image files', () => {
    const { root, workspace } = makeWorkspace('read-binary');
    writeText(root, 'bin.dat', Buffer.from([0x61, 0x00, 0x62, 0x00]));
    writeText(root, 'doc.pdf', '%PDF-1.7\n');
    writeText(root, 'img.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(readFile(workspace, { path: 'bin.dat' }).content).toContain('二进制');
    expect(readFile(workspace, { path: 'doc.pdf' }).content).toContain('PDF');
    expect(readFile(workspace, { path: 'img.png' }).content).toContain('图片');
  });

  it('truncates lines longer than 2000 characters with a note', () => {
    const { root, workspace } = makeWorkspace('read-longline');
    const long = 'x'.repeat(2500);
    writeText(root, 'long.txt', `${long}\nshort\n`);
    const result = readFile(workspace, { path: 'long.txt' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('该行过长，已截断，原长度 2500 字符');
    expect(result.content).toContain('short');
    expect(result.truncated).toBe(true);
  });

  it('enforces the 64 KiB output cap and reports next_offset', () => {
    const { root, workspace } = makeWorkspace('read-bytes');
    const lines = Array.from({ length: 1000 }, (_, index) => `${index}:${'y'.repeat(100)}`);
    writeText(root, 'big.txt', lines.join('\n'));
    const result = readFile(workspace, { path: 'big.txt' });
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(64 * 1024 + 512);
    expect(result.truncated).toBe(true);
    const info = result.metadata?.readInfo as { nextOffset?: number; endLine: number };
    expect(info.nextOffset).toBe(info.endLine + 1);
    expect(result.content).toContain(`offset=${info.nextOffset}`);
  });

  it('labels lossy UTF-8 and non-UTF-8 encodings in the header', () => {
    const { root, workspace } = makeWorkspace('read-enc');
    writeText(root, 'bad.txt', Buffer.from([0x61, 0xc3, 0x28, 0x62]));
    const lossy = readFile(workspace, { path: 'bad.txt' });
    expect(lossy.ok).toBe(true);
    expect(lossy.content).toContain('encoding: utf-8 (lossy)');

    writeText(root, 'utf16.txt', encodeText('hello\nworld\n', 'utf-16le', true));
    const utf16 = readFile(workspace, { path: 'utf16.txt' });
    expect(utf16.ok).toBe(true);
    expect(utf16.content).toContain('encoding: utf-16le (BOM)');
    expect(utf16.content).toContain('hello');
  });

  it('reports mixed EOL styles with the dominant style', () => {
    const { root, workspace } = makeWorkspace('read-mixed');
    writeText(root, 'mixed.txt', 'a\r\nb\nc\r\n');
    const result = readFile(workspace, { path: 'mixed.txt' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('[EOL: mixed, dominant crlf]');
  });

  it('records reads in the read tracker', () => {
    const { root, workspace } = makeWorkspace('read-track');
    const filePath = writeText(root, 'a.txt', 'content');
    const tracker = new ReadTracker();
    readFile(workspace, { path: 'a.txt' }, { sessionId: 's1', tracker });
    const record = tracker.get('s1', filePath);
    expect(record).toBeDefined();
    expect(record?.size).toBe(7);
    expect(record?.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
