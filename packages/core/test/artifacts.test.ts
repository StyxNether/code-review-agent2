import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_ARTIFACT_MAX_BYTES } from '@cra2/protocol';
import {
  readToolArtifact,
  safeFileSegment,
  TOOL_ARTIFACT_READ_MAX_BYTES,
  writeToolArtifact,
} from '../src/index.js';
import { makeTempDir } from './helpers.js';

function makeDataDir(prefix: string): string {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function writeArtifactFile(
  dataDir: string,
  sessionId: string,
  toolCallId: string,
  content: string | Buffer,
): string {
  const dir = path.join(dataDir, 'artifacts', sessionId);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${toolCallId}.txt`);
  writeFileSync(target, content);
  return target;
}

describe('readToolArtifact', () => {
  it('reads UTF-8 text artifacts and reports byte length', () => {
    const dataDir = makeDataDir('artifact-read');
    writeArtifactFile(dataDir, 'sess_1', 'call_1', '完整输出\n第二行\n');
    const result = readToolArtifact(dataDir, 'sess_1', 'call_1');
    expect(result).toEqual({
      kind: 'ok',
      content: '完整输出\n第二行\n',
      byteLength: Buffer.byteLength('完整输出\n第二行\n', 'utf8'),
    });
    expect(TOOL_ARTIFACT_READ_MAX_BYTES).toBe(TOOL_ARTIFACT_MAX_BYTES);
  });

  it('rejects unsafe sessionId/toolCallId values before touching disk', () => {
    const dataDir = makeDataDir('artifact-ids');
    writeArtifactFile(dataDir, 'sess_1', 'call_1', 'hello');
    const invalid = [
      '',
      '.',
      '..',
      '../sess_1',
      'sess_1/call_1',
      'sess_1\\call_1',
      'sess.1',
      'sess 1',
      'sess:1',
      '_sess_1',
      'sess_1_',
      '_',
      'a'.repeat(121),
    ];
    for (const value of invalid) {
      expect(readToolArtifact(dataDir, value, 'call_1'), value).toEqual({
        kind: 'invalid_id',
        field: 'sessionId',
      });
      expect(readToolArtifact(dataDir, 'sess_1', value), value).toEqual({
        kind: 'invalid_id',
        field: 'toolCallId',
      });
    }
    // The 120-character boundary is accepted by the whitelist.
    expect(readToolArtifact(dataDir, 'sess_1', 'a'.repeat(120))).toEqual({ kind: 'not_found' });
  });

  it('sanitizes dot segments and keeps written artifacts strictly inside artifacts/', () => {
    expect(safeFileSegment('..')).toBe('unknown');
    expect(safeFileSegment('.')).toBe('unknown');
    expect(safeFileSegment('.._')).toBe('unknown');
    expect(safeFileSegment('_.._')).toBe('unknown');
    expect(safeFileSegment('..', 'fallback')).toBe('fallback');
    expect(safeFileSegment('../..')).toBe('.._..');

    const dataDir = makeDataDir('artifact-traversal');
    const artifactsRoot = path.join(path.resolve(dataDir), 'artifacts');
    for (const sessionId of ['..', '.', '.._', '_.._']) {
      const written = writeToolArtifact(dataDir, sessionId, 'call_1', 'safe');
      const resolved = path.resolve(written);
      expect(resolved.startsWith(`${artifactsRoot}${path.sep}`), sessionId).toBe(true);
      expect(path.relative(artifactsRoot, resolved).startsWith('..'), sessionId).toBe(false);
      expect(existsSync(path.join(dataDir, 'call_1.txt')), sessionId).toBe(false);
      expect(existsSync(resolved), sessionId).toBe(true);
      expect(readToolArtifact(dataDir, sessionId, 'call_1')).toEqual({
        kind: 'invalid_id',
        field: 'sessionId',
      });
    }
  });

  it('stores invalid ids under non-addressable segments that cannot collide with valid ids', () => {
    const dataDir = makeDataDir('artifact-collision');
    const validPath = writeToolArtifact(dataDir, 'sess_1', 'x', 'valid-content');
    const underscorePath = writeToolArtifact(dataDir, 'sess_1', '_x', 'underscore-content');
    const paddedPath = writeToolArtifact(dataDir, 'sess_1', 'x__', 'padded-content');
    const spacedPath = writeToolArtifact(dataDir, 'sess_1', 'x y', 'spaced-content');

    expect(path.basename(validPath)).toBe('x.txt');
    expect(new Set([validPath, underscorePath, paddedPath, spacedPath]).size).toBe(4);
    expect(path.basename(underscorePath).startsWith('_')).toBe(true);
    expect(readToolArtifact(dataDir, 'sess_1', 'x')).toEqual({
      kind: 'ok',
      content: 'valid-content',
      byteLength: 'valid-content'.length,
    });
    // Invalid ids are not addressable through the read endpoint and never
    // overwrite the valid `x` artifact.
    expect(readToolArtifact(dataDir, 'sess_1', '_x')).toEqual({
      kind: 'invalid_id',
      field: 'toolCallId',
    });
    expect(readToolArtifact(dataDir, 'sess_1', 'x__')).toEqual({
      kind: 'invalid_id',
      field: 'toolCallId',
    });
  });

  it('returns not_found for missing roots, missing files, directories and sibling prefixes', () => {
    const dataDir = makeDataDir('artifact-missing');
    expect(readToolArtifact(dataDir, 'sess_1', 'call_1')).toEqual({ kind: 'not_found' });

    writeArtifactFile(dataDir, 'sess_1', 'call_1', 'ok');
    expect(readToolArtifact(dataDir, 'sess_1', 'call_2')).toEqual({ kind: 'not_found' });
    expect(readToolArtifact(dataDir, 'sess_2', 'call_1')).toEqual({ kind: 'not_found' });

    mkdirSync(path.join(dataDir, 'artifacts', 'sess_1', 'call_dir.txt'), { recursive: true });
    expect(readToolArtifact(dataDir, 'sess_1', 'call_dir')).toEqual({ kind: 'not_found' });

    // A sibling session directory sharing the prefix must never match.
    writeArtifactFile(dataDir, 'sess_11', 'call_9', 'sibling');
    expect(readToolArtifact(dataDir, 'sess_1', 'call_9')).toEqual({ kind: 'not_found' });

    // A file directly under artifacts/ (outside any session directory) is not readable.
    writeFileSync(path.join(dataDir, 'artifacts', 'sess_root.txt'), 'root');
    expect(readToolArtifact(dataDir, 'sess_root', 'sess_root')).toEqual({ kind: 'not_found' });
  });

  it('does not alias case-variant session/tool ids', () => {
    const dataDir = makeDataDir('artifact-case');
    writeArtifactFile(dataDir, 'sess_case', 'call_case', 'case-content');
    expect(readToolArtifact(dataDir, 'SESS_CASE', 'call_case')).toEqual({ kind: 'not_found' });
    expect(readToolArtifact(dataDir, 'sess_case', 'CALL_CASE')).toEqual({ kind: 'not_found' });
    expect(readToolArtifact(dataDir, 'sess_case', 'call_case')).toEqual({
      kind: 'ok',
      content: 'case-content',
      byteLength: 12,
    });
  });

  it('enforces the size limit (inclusive boundary)', () => {
    const dataDir = makeDataDir('artifact-size');
    writeArtifactFile(dataDir, 'sess_1', 'call_ok', '12345678');
    writeArtifactFile(dataDir, 'sess_1', 'call_big', '123456789');
    expect(readToolArtifact(dataDir, 'sess_1', 'call_ok', { maxBytes: 8 })).toEqual({
      kind: 'ok',
      content: '12345678',
      byteLength: 8,
    });
    expect(readToolArtifact(dataDir, 'sess_1', 'call_big', { maxBytes: 8 })).toEqual({
      kind: 'too_large',
      maxBytes: 8,
    });
  });

  it('rejects binary payloads, invalid UTF-8 and PDF magic as non-text', () => {
    const dataDir = makeDataDir('artifact-binary');
    writeArtifactFile(dataDir, 'sess_1', 'call_nul', Buffer.from('hello\0world', 'utf8'));
    writeArtifactFile(dataDir, 'sess_1', 'call_invalid', Buffer.from([0xff, 0xfe, 0xfd, 0x80]));
    writeArtifactFile(dataDir, 'sess_1', 'call_pdf', Buffer.from('%PDF-1.7\n1 0 obj\n', 'utf8'));
    writeArtifactFile(dataDir, 'sess_1', 'call_png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    for (const callId of ['call_nul', 'call_invalid', 'call_pdf', 'call_png']) {
      expect(readToolArtifact(dataDir, 'sess_1', callId), callId).toEqual({ kind: 'not_text' });
    }
    writeArtifactFile(dataDir, 'sess_1', 'call_utf8', 'emoji 😀 文本');
    expect(readToolArtifact(dataDir, 'sess_1', 'call_utf8')).toEqual({
      kind: 'ok',
      content: 'emoji 😀 文本',
      byteLength: Buffer.byteLength('emoji 😀 文本', 'utf8'),
    });
  });

  it('refuses symlinked/junctioned session directories', () => {
    const dataDir = makeDataDir('artifact-dirlink');
    const outside = path.join(path.dirname(dataDir), 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'call_1.txt'), 'secret-outside');
    mkdirSync(path.join(dataDir, 'artifacts'), { recursive: true });
    // Directory junctions work on Windows without elevation; POSIX dir symlinks always work.
    symlinkSync(
      outside,
      path.join(dataDir, 'artifacts', 'sess_link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(readToolArtifact(dataDir, 'sess_link', 'call_1')).toEqual({ kind: 'not_found' });
  });

  it('refuses symlinked/junctioned target paths', (ctx) => {
    const dataDir = makeDataDir('artifact-filelink');
    const outside = path.join(path.dirname(dataDir), 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'call_1.txt'), 'secret-outside');
    writeArtifactFile(dataDir, 'sess_real', 'call_ok', 'ok');
    const linkPath = path.join(dataDir, 'artifacts', 'sess_real', 'call_link.txt');
    try {
      symlinkSync(path.join(outside, 'call_1.txt'), linkPath, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
        throw error;
      }
      // Creating file symlinks needs Developer Mode/admin on Windows; fall
      // back to a directory junction (works without elevation) at the same
      // target path so Windows still exercises the link rejection branch.
      try {
        symlinkSync(outside, linkPath, 'junction');
      } catch (junctionError) {
        const junctionCode = (junctionError as NodeJS.ErrnoException).code;
        if (junctionCode === 'EPERM' || junctionCode === 'EACCES') {
          ctx.skip();
          return;
        }
        throw junctionError;
      }
    }
    expect(readToolArtifact(dataDir, 'sess_real', 'call_link')).toEqual({ kind: 'not_found' });
    expect(readToolArtifact(dataDir, 'sess_real', 'call_ok')).toEqual({
      kind: 'ok',
      content: 'ok',
      byteLength: 2,
    });
  });
});
