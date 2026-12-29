import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createWorkspace,
  isCredentialPath,
  isDriveRelative,
  isPathInside,
  isUncPath,
  normalizeForCompare,
  toPosixPath,
} from '../src/workspace/index.js';
import { makeTempDir, makeWorkspace, writeText } from './helpers.js';

describe('path utilities', () => {
  it('compares paths case-insensitively on win32 and case-sensitively on posix', () => {
    expect(isPathInside('C:\\Repo\\Src\\a.ts', 'c:\\repo', 'win32')).toBe(true);
    expect(isPathInside('C:\\Repo2\\a.ts', 'C:\\Repo', 'win32')).toBe(false);
    expect(isPathInside('/repo/src/a.ts', '/repo', 'linux')).toBe(true);
    expect(isPathInside('/Repo/a.ts', '/repo', 'linux')).toBe(false);
    expect(normalizeForCompare('C:\\Repo\\', 'win32')).toBe('c:\\repo');
    expect(toPosixPath('a\\b\\c.ts')).toBe('a/b/c.ts');
  });

  it('detects drive-relative and UNC paths', () => {
    expect(isDriveRelative('C:foo')).toBe(true);
    expect(isDriveRelative('C:\\foo')).toBe(false);
    expect(isUncPath('\\\\server\\share\\file')).toBe(true);
    expect(isUncPath('//server/share/file')).toBe(true);
    expect(isUncPath('C:\\file')).toBe(false);
  });
});

describe('credential path classification', () => {
  it('flags credential-class paths and allows ordinary hidden files', () => {
    for (const candidate of [
      '.env',
      '.env.local',
      'config/.env.production',
      'certs/server.pem',
      'certs/server.key',
      'keys/id_rsa',
      'keys/id_rsa.pub',
      '.npmrc',
      '.netrc',
      'credentials.json',
      '.ssh/config',
      '.aws/credentials',
      '.git-credentials',
      'store.p12',
      'bundle.pfx',
    ]) {
      expect(isCredentialPath(candidate), candidate).toBe(true);
    }
    for (const candidate of [
      '.github/workflows/ci.yml',
      'src/keyboard.ts',
      'src/environment.ts',
      'docs/env.md',
      'src/keys.ts',
      'package.json',
    ]) {
      expect(isCredentialPath(candidate), candidate).toBe(false);
    }
  });

  it('supports extra credential glob patterns from settings', () => {
    expect(isCredentialPath('secrets/prod.yaml', { extraPatterns: ['secrets/**'] })).toBe(true);
    expect(isCredentialPath('src/app.ts', { extraPatterns: ['secrets/**'] })).toBe(false);
  });

  it('normalizes Windows ADS and trailing dots/spaces before matching', () => {
    expect(isCredentialPath('.env:$DATA')).toBe(true);
    expect(isCredentialPath('.env ')).toBe(true);
    expect(isCredentialPath('.env.')).toBe(true);
    expect(isCredentialPath('config/.npmrc::$DATA')).toBe(true);
  });
});

describe('workspace path safety', () => {
  it('resolves relative paths inside the workspace and rejects traversal', () => {
    const { root, workspace } = makeWorkspace('ws-basic');
    writeText(root, 'src/a.ts', 'export {};');
    const inside = workspace.resolve('src/a.ts');
    expect(inside.insideWorkspace).toBe(true);
    expect(inside.relativePath).toBe('src/a.ts');
    expect(inside.exists).toBe(true);
    expect(inside.credential).toBe(false);
    expect(inside.denied).toBe(false);

    const traversal = workspace.resolve('../outside.txt');
    expect(traversal.insideWorkspace).toBe(false);
    expect(traversal.outsideReason).toBe('outside');

    const absoluteInside = workspace.resolve(path.join(root, 'src', 'a.ts'));
    expect(absoluteInside.insideWorkspace).toBe(true);
    expect(absoluteInside.relativePath).toBe('src/a.ts');

    const absoluteOutside = workspace.resolve(path.join(path.dirname(root), 'other.txt'));
    expect(absoluteOutside.insideWorkspace).toBe(false);
    expect(absoluteOutside.outsideReason).toBe('outside');
  });

  it('treats tilde and drive-relative paths as outside the workspace', () => {
    const { workspace } = makeWorkspace('ws-tilde');
    const tilde = workspace.resolve('~/secret.txt');
    expect(tilde.insideWorkspace).toBe(false);
    expect(tilde.outsideReason).toBe('tilde');

    const winWorkspace = createWorkspace({
      root: 'C:\\Repo',
      platform: 'win32',
      exists: () => true,
      realpath: (target) => target,
    });
    const driveRelative = winWorkspace.resolve('D:file.txt');
    expect(driveRelative.insideWorkspace).toBe(false);
    expect(driveRelative.outsideReason).toBe('drive_relative');
  });

  it('handles Windows case-insensitive containment and UNC paths', () => {
    const winWorkspace = createWorkspace({
      root: 'C:\\Repo',
      platform: 'win32',
      exists: () => true,
      realpath: (target) => target,
    });
    expect(winWorkspace.resolve('c:\\repo\\SRC\\A.ts').insideWorkspace).toBe(true);
    expect(winWorkspace.resolve('\\\\server\\share\\file.txt').insideWorkspace).toBe(false);
    expect(winWorkspace.resolve('C:\\Repo2\\a.ts').insideWorkspace).toBe(false);
  });

  it('rejects symlink/junction escapes via realpath containment', () => {
    const { root, workspace } = makeWorkspace('ws-link');
    const outsideDir = makeTempDir('ws-link-outside');
    writeText(outsideDir, 'secret.txt', 'outside');
    const linkPath = path.join(root, 'link');
    let linked = false;
    try {
      symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) {
      return;
    }
    const resolved = workspace.resolve('link/secret.txt');
    expect(resolved.insideWorkspace).toBe(false);
    expect(resolved.outsideReason).toBe('symlink_escape');
    expect(workspace.isInside(path.join(linkPath, 'secret.txt'))).toBe(false);
  });

  it('hard-denies the data directory and protected .cra2/.crw2/.cra segments', () => {
    const { root, dataDir, workspace } = makeWorkspace('ws-data');
    writeText(dataDir, 'models.json', '{}');
    const dataResolved = workspace.resolve(path.join(dataDir, 'models.json'));
    expect(dataResolved.denied).toBe(true);
    expect(dataResolved.denyReason).toContain('数据目录');

    const protectedResolved = workspace.resolve(path.join(root, '.cra2', 'models.json'));
    expect(protectedResolved.denied).toBe(true);
    expect(workspace.isDenied(path.join(root, '.cra', 'x'))).toBe(true);

    const tildeProtected = workspace.resolve('~/.cra2/models.json');
    expect(tildeProtected.denied).toBe(true);
    expect(tildeProtected.insideWorkspace).toBe(false);
  });

  it('fails closed when realpath cannot resolve an existing path', () => {
    const guarded = createWorkspace({
      root: '/ws',
      platform: 'linux',
      exists: (target) => target === '/ws' || target === '/ws/secret',
      realpath: (target) => {
        if (target === '/ws') {
          return '/ws';
        }
        throw new Error('EACCES');
      },
    });
    const resolved = guarded.resolve('secret');
    expect(resolved.insideWorkspace).toBe(false);
    expect(resolved.denied).toBe(true);
    expect(guarded.isInside('/ws/secret')).toBe(false);
  });

  it('marks credential paths inside the workspace', () => {
    const { root, workspace } = makeWorkspace('ws-cred');
    writeText(root, '.env', 'KEY=value');
    writeText(root, '.github/workflows/ci.yml', 'name: ci');
    const env = workspace.resolve('.env');
    expect(env.insideWorkspace).toBe(true);
    expect(env.credential).toBe(true);
    const ci = workspace.resolve('.github/workflows/ci.yml');
    expect(ci.credential).toBe(false);
  });

  it('rejects relative or missing workspace roots', () => {
    expect(() => createWorkspace({ root: 'relative/path' })).toThrow(/绝对路径/);
    const missing = path.join(makeTempDir('ws-missing'), 'nope');
    expect(() => createWorkspace({ root: missing })).toThrow(/不存在/);
  });

  it('creates missing parent directories only via resolution (no side effects)', () => {
    const { root, workspace } = makeWorkspace('ws-new');
    const resolved = workspace.resolve('new/dir/file.txt');
    expect(resolved.insideWorkspace).toBe(true);
    expect(resolved.exists).toBe(false);
    expect(resolved.relativePath).toBe('new/dir/file.txt');
    mkdirSync(path.join(root, 'new'), { recursive: true });
    expect(workspace.resolve('new/dir/file.txt').insideWorkspace).toBe(true);
  });
});
