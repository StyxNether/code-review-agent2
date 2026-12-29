import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireServerLock } from '@cra2/server';
import { runCli } from '../src/index.js';
import { createCliTestContext, FakeCliIo, FakeEnvWriter, writeWorkspaceFile } from './helpers.js';

function setupUninstall(): {
  ctx: ReturnType<typeof createCliTestContext>;
  envWriter: FakeEnvWriter;
  io: FakeCliIo;
} {
  const ctx = createCliTestContext('cra2-m6-uninstall-');
  mkdirSync(path.join(ctx.home, 'artifacts'), { recursive: true });
  mkdirSync(path.join(ctx.home, 'memory', 'user'), { recursive: true });
  writeFileSync(path.join(ctx.home, 'db.sqlite'), 'db', 'utf8');
  writeFileSync(path.join(ctx.home, 'artifacts', 'tool.txt'), 'artifact', 'utf8');
  writeFileSync(path.join(ctx.home, 'memory', 'user', 'MEMORY.md'), '# memory\n', 'utf8');
  writeFileSync(path.join(ctx.home, 'models.json'), '{}', 'utf8');
  writeFileSync(
    path.join(ctx.home, 'env-vars.json'),
    JSON.stringify({
      env_vars: [{ name: 'CRA2_TEST_VAR', set_at: '2026-01-01T00:00:00.000Z' }],
    }),
    'utf8',
  );
  writeWorkspaceFile(ctx.workspace, 'keep.txt', 'important workspace file\n');
  const envWriter = new FakeEnvWriter();
  const io = new FakeCliIo({
    env: { ...ctx.env, CRA2_OTHER_UNREGISTERED: 'keep-me' },
    cwd: ctx.workspace,
    isTTY: true,
  });
  return { ctx, envWriter, io };
}

describe('cra2 uninstall', () => {
  it('refuses in non-TTY environments with exit 2 and deletes nothing', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    io.isTTY = false;
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(2);
    expect(io.stderrText).toContain('非 TTY');
    expect(io.prompts).toHaveLength(0);
    expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
    expect(envWriter.removed).toEqual([]);
  });

  it('refuses while a cra2 server lock is active', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    const lock = acquireServerLock({ appHome: ctx.home, host: '127.0.0.1', port: 43210 });
    try {
      const code = await runCli(['uninstall'], io, { envWriter });
      expect(code).toBe(2);
      expect(io.stderrText).toContain('服务正在运行');
      expect(io.stderrText).toContain('先停止服务');
      expect(io.prompts).toHaveLength(0);
      expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
    } finally {
      lock.release();
    }
  });

  it('defaults the first question to N and keeps everything when declined', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    io.answers.push(undefined);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(0);
    expect(io.prompts).toHaveLength(1);
    expect(io.prompts[0]).toMatchObject({ defaultYes: false, answer: false });
    expect(io.prompts[0]?.question).toContain('继续卸载');
    expect(io.stdoutText).toContain('已取消卸载');
    expect(io.stdoutText).not.toContain('未触及');
    expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
    expect(envWriter.removed).toEqual([]);
  });

  it('aborts without deleting anything when data directory deletion is declined', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    io.answers.push(true, false);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(0);
    expect(io.prompts).toHaveLength(2);
    expect(io.prompts[1]).toMatchObject({ defaultYes: true, answer: false });
    expect(io.stdoutText).toContain('已中止卸载');
    expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
    expect(existsSync(path.join(ctx.workspace, 'keep.txt'))).toBe(true);
    expect(envWriter.removed).toEqual([]);
  });

  it('deletes data by default Y but keeps registered env vars by default N', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    io.answers.push(true);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(0);
    expect(io.prompts).toHaveLength(3);
    expect(io.prompts[1]).toMatchObject({ defaultYes: true, answer: true });
    expect(io.prompts[2]).toMatchObject({ defaultYes: false, answer: false });
    expect(existsSync(ctx.home)).toBe(false);
    expect(existsSync(path.join(ctx.workspace, 'keep.txt'))).toBe(true);
    expect(envWriter.removed).toEqual([]);
    expect(io.stdoutText).toContain('保留环境变量：CRA2_TEST_VAR');
    expect(io.stdoutText).toContain('未触碰：工作区/仓库目录、源码文件、未登记的环境变量');
  });

  it('clears only registered env vars when confirmed and never touches workspaces', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    io.answers.push(true, true, true);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(0);
    expect(envWriter.removed).toEqual(['CRA2_TEST_VAR']);
    expect(envWriter.removed).not.toContain('CRA2_OTHER_UNREGISTERED');
    expect(existsSync(ctx.home)).toBe(false);
    expect(existsSync(path.join(ctx.workspace, 'keep.txt'))).toBe(true);
    expect(io.stdoutText).toContain('已清除环境变量：CRA2_TEST_VAR');
    expect(io.stdoutText).toContain('未触碰：工作区/仓库目录、源码文件、未登记的环境变量');
  });

  it('keeps the data directory and registry when env removal fails', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    envWriter.failOnRemove = true;
    io.answers.push(true, true, true);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(1);
    expect(io.stderrText).toContain('部分环境变量清除失败');
    expect(io.stdoutText).toContain('数据目录：未删除');
    expect(io.stdoutText).toContain('保留环境变量：CRA2_TEST_VAR');
    expect(existsSync(path.join(ctx.home, 'env-vars.json'))).toBe(true);
    expect(existsSync(path.join(ctx.workspace, 'keep.txt'))).toBe(true);
  });

  it('never clears registered env vars outside the CRA2_ prefix', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    writeFileSync(
      path.join(ctx.home, 'env-vars.json'),
      JSON.stringify({
        env_vars: [
          { name: 'CRA2_TEST_VAR', set_at: '2026-01-01T00:00:00.000Z' },
          { name: 'OTHER_USER_VAR', set_at: '2026-01-01T00:00:00.000Z' },
        ],
      }),
      'utf8',
    );
    io.answers.push(true, true, true);
    const code = await runCli(['uninstall'], io, { envWriter });
    expect(code).toBe(0);
    expect(envWriter.removed).toEqual(['CRA2_TEST_VAR']);
    expect(envWriter.removed).not.toContain('OTHER_USER_VAR');
    expect(io.stdoutText).toContain('OTHER_USER_VAR');
    expect(io.stdoutText).toContain('不会清除');
    expect(existsSync(ctx.home)).toBe(false);
  });

  it('refuses dangerous data directories (cwd, home, git repo) without deleting anything', async () => {
    const { ctx, envWriter } = setupUninstall();
    const cwdIo = new FakeCliIo({ env: { ...ctx.env, CRA2_HOME: ctx.workspace }, cwd: ctx.workspace, isTTY: true });
    expect(await runCli(['uninstall'], cwdIo, { envWriter })).toBe(2);
    expect(cwdIo.stderrText).toContain('拒绝操作');
    expect(existsSync(path.join(ctx.workspace, 'keep.txt'))).toBe(true);

    const homeIo = new FakeCliIo({
      env: { ...ctx.env, CRA2_HOME: ctx.root },
      cwd: path.dirname(ctx.root),
      isTTY: true,
    });
    expect(await runCli(['uninstall'], homeIo, { envWriter })).toBe(2);
    expect(homeIo.stderrText).toContain('主目录');
    expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);

    const repo = path.join(ctx.root, 'fake-repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFileSync(path.join(repo, 'source.ts'), 'keep', 'utf8');
    const repoIo = new FakeCliIo({ env: { ...ctx.env, CRA2_HOME: repo }, cwd: ctx.workspace, isTTY: true });
    expect(await runCli(['uninstall'], repoIo, { envWriter })).toBe(2);
    expect(repoIo.stderrText).toContain('Git 仓库');
    expect(existsSync(path.join(repo, 'source.ts'))).toBe(true);
  });

  it('refuses symlink/junction data directories', async () => {
    const { ctx, envWriter } = setupUninstall();
    const realTarget = path.join(ctx.root, 'real-data');
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(path.join(realTarget, 'keep.db'), 'keep', 'utf8');
    const linkPath = path.join(ctx.root, 'linked-data');
    try {
      symlinkSync(realTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Environment cannot create symlinks/junctions; safety rule still covered by code.
    }
    const io = new FakeCliIo({ env: { ...ctx.env, CRA2_HOME: linkPath }, cwd: ctx.workspace, isTTY: true });
    expect(await runCli(['uninstall'], io, { envWriter })).toBe(2);
    expect(io.stderrText).toContain('符号链接');
    expect(existsSync(path.join(realTarget, 'keep.db'))).toBe(true);
  });

  it('refuses if a server lock appears after the initial check (TOCTOU guard)', async () => {
    const { ctx, envWriter, io } = setupUninstall();
    let lateLock: ReturnType<typeof acquireServerLock> | undefined;
    io.confirm = async (question: string, defaultYes: boolean) => {
      const answer = question.includes('继续卸载') ? true : question.includes('清除以上') ? true : defaultYes;
      if (question.includes('清除以上')) {
        lateLock = acquireServerLock({ appHome: ctx.home, host: '127.0.0.1', port: 45555 });
      }
      return answer;
    };
    const code = await runCli(['uninstall'], io, { envWriter });
    try {
      expect(code).toBe(2);
      expect(io.stderrText).toContain('服务正在运行');
      expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
      expect(envWriter.removed).toEqual([]);
    } finally {
      lateLock?.release();
    }
  });

  it('rejects positional arguments and supports --help', async () => {
    const { envWriter, io } = setupUninstall();
    expect(await runCli(['uninstall', '--help'], io, { envWriter })).toBe(0);
    expect(io.stdoutText).toContain('分级确认卸载');
    const bad = new FakeCliIo({ isTTY: true });
    expect(await runCli(['uninstall', 'now'], bad, { envWriter })).toBe(2);
    expect(bad.stderrText).toContain('不接受位置参数');
  });
});
