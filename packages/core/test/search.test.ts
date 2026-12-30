import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globFiles, grepFiles, listDir } from '../src/search/index.js';
import { createWorkspace } from '../src/workspace/index.js';
import { makeWorkspace, writeText } from './helpers.js';

function seedSearchWorkspace(prefix: string) {
  const ws = makeWorkspace(prefix);
  writeText(ws.root, 'src/a.ts', 'const alpha = 1;\nconst beta = 2;\n');
  writeText(ws.root, 'src/b.ts', 'alpha here\n');
  writeText(ws.root, 'src/ignored.ts', 'alpha ignored by gitignore\n');
  writeText(ws.root, 'ignored.txt', 'alpha ignored\n');
  writeText(ws.root, 'ignored-dir/file.txt', 'alpha ignored dir\n');
  writeText(ws.root, 'node_modules/pkg/index.js', 'alpha dependency\n');
  writeText(ws.root, '.git/config', 'alpha git\n');
  writeText(ws.root, 'dist/out.js', 'alpha dist\n');
  writeText(ws.root, '.github/workflows/ci.yml', 'name: ci\n');
  writeText(ws.root, '.env', 'SECRET=alpha\n');
  writeText(ws.root, '.gitignore', 'ignored.txt\nignored-dir/\nsrc/ignored.ts\n');
  return ws;
}

describe('list_dir', () => {
  it('lists a tree with default ignores and .gitignore filtering', () => {
    const { workspace } = seedSearchWorkspace('list-basic');
    const result = listDir(workspace, {});
    expect(result.ok).toBe(true);
    expect(result.content).toContain('src/');
    expect(result.content).toContain('a.ts');
    expect(result.content).toContain('.github/');
    expect(result.content).toContain('workflows/');
    expect(result.content).not.toContain('ci.yml');
    expect(result.content).not.toContain('node_modules');
    expect(result.content).not.toContain('.git/');
    expect(result.content).not.toContain('dist');
    expect(result.content).not.toContain('ignored.txt');
    expect(result.content).not.toContain('ignored-dir');
    expect(result.content).not.toContain('ignored.ts');
  });

  it('respects depth and allows respect_gitignore:false only with an explicit path', () => {
    const { workspace } = seedSearchWorkspace('list-depth');
    const shallow = listDir(workspace, { depth: 1 });
    expect(shallow.content).toContain('src/');
    expect(shallow.content).not.toContain('a.ts');

    const deepHidden = listDir(workspace, { depth: 3 });
    expect(deepHidden.content).toContain('ci.yml');

    const deep = listDir(workspace, { path: 'src', depth: 2 });
    expect(deep.ok).toBe(true);
    expect(deep.content).toContain('a.ts');
    expect(deep.content).not.toContain('ignored.ts');

    const noIgnore = listDir(workspace, { path: '.', respect_gitignore: false });
    expect(noIgnore.ok).toBe(true);
    expect(noIgnore.content).toContain('ignored.txt');
    expect(noIgnore.content).toContain('ignored-dir/');

    const invalid = listDir(workspace, { respect_gitignore: false });
    expect(invalid.ok).toBe(false);
    expect(invalid.content).toContain('显式指定 path');
  });

  it('truncates at 400 lines', () => {
    const { root, workspace } = makeWorkspace('list-cap');
    for (let index = 0; index < 410; index += 1) {
      writeText(root, `files/f${String(index).padStart(3, '0')}.txt`, 'x');
    }
    const result = listDir(workspace, { path: 'files', depth: 1 });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.content).toContain('已截断');
    expect(result.content.split('\n').length).toBeLessThan(410);
  });

  it('returns structured errors for outside, denied, missing and file paths', () => {
    const { root, dataDir, workspace } = makeWorkspace('list-errors');
    writeText(root, 'a.txt', 'x');
    expect(listDir(workspace, { path: '../x' }).content).toContain('超出工作区范围');
    expect(listDir(workspace, { path: dataDir }).content).toContain('数据目录');
    expect(listDir(workspace, { path: 'missing' }).content).toContain('目录不存在');
    expect(listDir(workspace, { path: 'a.txt' }).content).toContain('不是目录');
  });
});

describe('glob', () => {
  it('finds files by pattern while respecting default ignores and .gitignore', () => {
    const { workspace } = seedSearchWorkspace('glob-basic');
    const result = globFiles(workspace, { pattern: '**/*.ts' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('src/a.ts');
    expect(result.content).toContain('src/b.ts');
    expect(result.content).not.toContain('ignored.ts');
    expect(result.content).not.toContain('node_modules');
  });

  it('supports subdirectory paths, limits and truncation notes', () => {
    const { workspace } = seedSearchWorkspace('glob-limit');
    const sub = globFiles(workspace, { pattern: '*.ts', path: 'src' });
    expect(sub.ok).toBe(true);
    expect(sub.content).toContain('src/a.ts');
    expect(sub.content).toContain('src/b.ts');

    const limited = globFiles(workspace, { pattern: '**/*.ts', limit: 1 });
    expect(limited.ok).toBe(true);
    expect(limited.truncated).toBe(true);
    expect(limited.content).toContain('结果已截断');
  });

  it('rejects outside, denied and missing paths', () => {
    const { dataDir, workspace } = makeWorkspace('glob-errors');
    expect(globFiles(workspace, { pattern: '*', path: '../x' }).content).toContain('超出工作区范围');
    expect(globFiles(workspace, { pattern: '*', path: dataDir }).content).toContain('数据目录');
    expect(globFiles(workspace, { pattern: '*', path: 'missing' }).content).toContain('路径不存在');
  });
});

describe('grep', () => {
  it('searches with ripgrep, groups by file and respects ignores', () => {
    const { workspace } = seedSearchWorkspace('grep-basic');
    const result = grepFiles(workspace, { pattern: 'alpha' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('src/a.ts:1:const alpha = 1;');
    expect(result.content).toContain('src/b.ts:1:alpha here');
    expect(result.content).not.toContain('ignored.txt');
    expect(result.content).not.toContain('ignored.ts');
    expect(result.content).not.toContain('node_modules');
    expect(result.content).not.toContain('.git/config');
  });

  it('supports literal, ignore_case, context, glob and limit options', () => {
    const { root, workspace } = seedSearchWorkspace('grep-options');
    writeText(root, 'src/regex.txt', 'a.b\naXb\n');
    const literal = grepFiles(workspace, { pattern: 'a.b', literal: true });
    expect(literal.ok).toBe(true);
    expect(literal.content).toContain('src/regex.txt:1:a.b');
    expect(literal.content).not.toContain('aXb');

    const insensitive = grepFiles(workspace, { pattern: 'ALPHA', ignore_case: true, path: 'src/b.ts' });
    expect(insensitive.ok).toBe(true);
    expect(insensitive.content).toContain('alpha here');

    const context = grepFiles(workspace, { pattern: 'alpha', context: 1, path: 'src/a.ts' });
    expect(context.ok).toBe(true);
    expect(context.content).toContain('const beta = 2;');

    const glob = grepFiles(workspace, { pattern: 'alpha', glob: '*.ts' });
    expect(glob.ok).toBe(true);
    expect(glob.content).toContain('src/a.ts');
    expect(glob.content).not.toContain('src/regex.txt');

    const limited = grepFiles(workspace, { pattern: 'alpha', limit: 1 });
    expect(limited.ok).toBe(true);
    expect(limited.truncated).toBe(true);
    expect(limited.content).toContain('结果已截断');
  });

  it('returns structured errors for invalid regex and bad paths, and handles no matches', () => {
    const { workspace } = makeWorkspace('grep-errors');
    writeText(workspace.root, 'a.txt', 'hello\n');
    const invalid = grepFiles(workspace, { pattern: '[' });
    expect(invalid.ok).toBe(false);
    expect(invalid.content.startsWith('错误：')).toBe(true);
    expect(grepFiles(workspace, { pattern: 'hello', path: '../x' }).content).toContain('超出工作区范围');
    const none = grepFiles(workspace, { pattern: 'not-present' });
    expect(none.ok).toBe(true);
    expect(none.content).toContain('未找到匹配');
  });

  it('never returns credential-file content implicitly and rejects explicit credential paths', () => {
    const { workspace } = seedSearchWorkspace('grep-credential');
    const result = grepFiles(workspace, { pattern: 'SECRET' });
    expect(result.ok).toBe(true);
    expect(result.content).not.toContain('.env');
    expect(result.content).not.toContain('SECRET=alpha');
    const explicit = grepFiles(workspace, { pattern: 'SECRET', path: '.env' });
    expect(explicit.ok).toBe(false);
    expect(explicit.content).toContain('凭证类路径');
  });

  it('clips oversized grep blocks on UTF-8 boundaries without replacement chars', () => {
    const { workspace } = makeWorkspace('grep-utf8-block');
    const longLine = `const 消息 = "你好世界🙂"; ${'消息🙂'.repeat(8000)}`;
    writeText(workspace.root, 'src/long.ts', `${longLine}\n`);
    const result = grepFiles(workspace, { pattern: 'const', path: 'src/long.ts' });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.content).toContain('输出超过');
    expect(result.content).not.toContain('\uFFFD');
  });

  it('honors root and nested .gitignore in workspaces without a .git directory', () => {
    const { root, workspace } = makeWorkspace('grep-no-git');
    writeText(root, '.gitignore', 'ignored.txt\nignored-dir/\nsrc/ignored.ts\n');
    writeText(root, 'keep.txt', 'alpha keep\n');
    writeText(root, 'ignored.txt', 'alpha ignored root\n');
    writeText(root, 'ignored-dir/file.txt', 'alpha ignored dir\n');
    writeText(root, 'src/keep.ts', 'alpha keep ts\n');
    writeText(root, 'src/ignored.ts', 'alpha ignored ts\n');
    writeText(root, 'pkg/.gitignore', '*.log\n');
    writeText(root, 'pkg/keep.txt', 'alpha pkg keep\n');
    writeText(root, 'pkg/debug.log', 'alpha pkg log\n');
    const result = grepFiles(workspace, { pattern: 'alpha' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('keep.txt');
    expect(result.content).toContain('src/keep.ts');
    expect(result.content).toContain('pkg/keep.txt');
    expect(result.content).not.toContain('ignored.txt');
    expect(result.content).not.toContain('ignored-dir');
    expect(result.content).not.toContain('src/ignored.ts');
    expect(result.content).not.toContain('debug.log');
  });

  it('rejects traversal patterns in glob', () => {
    const { workspace } = seedSearchWorkspace('glob-traversal');
    expect(globFiles(workspace, { pattern: '../**/*' }).ok).toBe(false);
    expect(globFiles(workspace, { pattern: '**/../**' }).ok).toBe(false);
  });

  it('filters data directories and credential paths from grep, glob and list_dir', () => {
    const { root } = makeWorkspace('search-denied-root');
    const nestedData = path.join(root, '.cra2');
    writeText(root, '.cra2/models.json', '{"api_key":"sk-AUDITSECRET123456"}\n');
    const workspace = createWorkspace({ root, dataDir: nestedData, appHome: nestedData });
    writeText(root, 'src/a.ts', 'const ok = 1;\n');
    writeText(root, '.env', 'SECRET=PRIVATE\n');
    writeText(root, '.ssh/id_rsa', 'PRIVATE KEY DATA\n');
    writeText(root, 'cert.pem', 'PEMDATA\n');

    const listed = listDir(workspace, { depth: 3 });
    expect(listed.ok).toBe(true);
    expect(listed.content).toContain('src/');
    expect(listed.content).not.toContain('.cra2');
    expect(listed.content).not.toContain('models.json');
    expect(listed.content).not.toContain('.env');
    expect(listed.content).not.toContain('.ssh');
    expect(listed.content).not.toContain('id_rsa');
    expect(listed.content).not.toContain('cert.pem');
    const explicitSsh = listDir(workspace, { path: '.ssh' });
    expect(explicitSsh.ok).toBe(false);
    expect(explicitSsh.content).toContain('凭证类路径');

    const globbed = globFiles(workspace, { pattern: '**/*' });
    expect(globbed.ok).toBe(true);
    expect(globbed.content).toContain('src/a.ts');
    expect(globbed.content).not.toContain('.cra2');
    expect(globbed.content).not.toContain('models.json');
    expect(globbed.content).not.toContain('.env');
    expect(globbed.content).not.toContain('.ssh');
    expect(globbed.content).not.toContain('id_rsa');
    expect(globbed.content).not.toContain('cert.pem');
    const explicitGlob = globFiles(workspace, { pattern: '**/*', path: '.ssh' });
    expect(explicitGlob.ok).toBe(false);
    expect(explicitGlob.content).toContain('凭证类路径');

    const grepSecret = grepFiles(workspace, { pattern: 'sk-AUDITSECRET' });
    expect(grepSecret.ok).toBe(true);
    expect(grepSecret.content).toBe('未找到匹配：sk-AUDITSECRET');
    expect(grepSecret.content).not.toContain('models.json');
    expect(grepSecret.content).not.toContain('api_key');
    const grepPem = grepFiles(workspace, { pattern: 'PEMDATA|PRIVATE KEY DATA|SECRET=PRIVATE' });
    expect(grepPem.ok).toBe(true);
    expect(grepPem.content).toContain('未找到匹配');

    // Custom credentialPatterns apply to all three search tools.
    writeText(root, 'src/custom.secret', 'CUSTOMTOKEN=value\n');
    const customWorkspace = createWorkspace({
      root,
      dataDir: nestedData,
      appHome: nestedData,
      credentialPatterns: ['*.secret'],
    });
    expect(grepFiles(customWorkspace, { pattern: 'CUSTOMTOKEN' }).content).not.toContain('custom.secret');
    expect(globFiles(customWorkspace, { pattern: '**/*' }).content).not.toContain('custom.secret');
    expect(listDir(customWorkspace, { depth: 3 }).content).not.toContain('custom.secret');
  });

  it('honors nested .gitignore files in list_dir and glob', () => {
    const { root, workspace } = makeWorkspace('nested-gitignore');
    writeText(root, 'pkg/.gitignore', '*.log\n');
    writeText(root, 'pkg/keep.txt', 'keep\n');
    writeText(root, 'pkg/debug.log', 'noise\n');
    const listed = listDir(workspace, { depth: 3 });
    expect(listed.ok).toBe(true);
    expect(listed.content).toContain('keep.txt');
    expect(listed.content).not.toContain('debug.log');
    const globbed = globFiles(workspace, { pattern: '**/*.log' });
    expect(globbed.ok).toBe(true);
    expect(globbed.content).not.toContain('debug.log');
  });
});
