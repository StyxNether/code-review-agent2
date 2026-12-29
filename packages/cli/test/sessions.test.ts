import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStorage } from '@cra2/core';
import { acquireServerLock } from '@cra2/server';
import { runCli } from '../src/index.js';
import { createCliTestContext, FakeCliIo } from './helpers.js';

async function seedSessions(home: string): Promise<{ activeId: string; archivedId: string }> {
  const storage = createStorage({ dataDir: home });
  try {
    const active = await storage.sessions.createSession({
      title: '测试会话',
      modelRef: 'Mock/test-model',
      permissionMode: 'auto',
    });
    await storage.sessions.appendMessage({
      sessionId: active.id,
      role: 'user',
      kind: 'user',
      content: '请检查 main.py',
      internal: false,
    });
    await storage.sessions.appendMessage({
      sessionId: active.id,
      role: 'assistant',
      kind: 'assistant',
      content: '好的，已检查完成。',
      internal: false,
    });
    const archived = await storage.sessions.createSession({
      title: '已归档会话',
      modelRef: 'Mock/test-model',
      permissionMode: 'ask',
    });
    await storage.sessions.updateSession(archived.id, { archived: true });
    return { activeId: active.id, archivedId: archived.id };
  } finally {
    storage.close();
  }
}

describe('cra2 sessions commands', () => {
  it('lists sessions (excluding archived by default) and supports --all/--json', async () => {
    const ctx = createCliTestContext();
    const { activeId, archivedId } = await seedSessions(ctx.home);

    const listIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'list', '--json'], listIo)).toBe(0);
    const listed = JSON.parse(listIo.stdoutText) as Array<{ id: string; title: string }>;
    expect(listed.map((item) => item.id)).toEqual([activeId]);
    expect(listed[0]?.title).toBe('测试会话');

    const allIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace, isTTY: false });
    expect(await runCli(['sessions', 'list', '--all', '--json'], allIo)).toBe(0);
    const all = JSON.parse(allIo.stdoutText) as Array<{ id: string }>;
    expect(all.map((item) => item.id).sort()).toEqual([activeId, archivedId].sort());

    const textIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions'], textIo)).toBe(0);
    expect(textIo.stdoutText).toContain(activeId);
    expect(textIo.stdoutText).toContain('测试会话');
    expect(textIo.stdoutText).not.toContain('已归档会话');
  });

  it('shows session summary/JSON and reports missing sessions with exit 1', async () => {
    const ctx = createCliTestContext();
    const { activeId } = await seedSessions(ctx.home);
    const textIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'show', activeId], textIo)).toBe(0);
    expect(textIo.stdoutText).toContain(`会话：${activeId}`);
    expect(textIo.stdoutText).toContain('请检查 main.py');
    expect(textIo.stdoutText).toContain('用量：调用 0 次');

    const jsonIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'show', activeId, '--json'], jsonIo)).toBe(0);
    const data = JSON.parse(jsonIo.stdoutText) as { version: number; session: { id: string }; messages: unknown[] };
    expect(data.version).toBe(1);
    expect(data.session.id).toBe(activeId);
    expect(data.messages).toHaveLength(2);

    const missing = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'show', 'sess_missing'], missing)).toBe(1);
    expect(missing.stderrText).toContain('会话不存在');
  });

  it('exports Markdown/JSON to stdout or file', async () => {
    const ctx = createCliTestContext();
    const { activeId } = await seedSessions(ctx.home);
    const mdIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'export', activeId], mdIo)).toBe(0);
    expect(mdIo.stdoutText).toContain('测试会话');

    const jsonIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'export', activeId, '--json'], jsonIo)).toBe(0);
    const data = JSON.parse(jsonIo.stdoutText) as { version: number; session: { id: string } };
    expect(data.session.id).toBe(activeId);

    const outFile = path.join(ctx.workspace, 'exports', 'session.json');
    const fileIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'export', activeId, '--format', 'json', '-o', outFile], fileIo)).toBe(0);
    expect(fileIo.stdoutText).toBe('');
    expect(JSON.parse(readFileSync(outFile, 'utf8'))).toMatchObject({ session: { id: activeId } });

    const conflict = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'export', activeId, '--json', '--format', 'md'], conflict)).toBe(2);
  });

  it('requires --yes or interactive confirmation to delete', async () => {
    const ctx = createCliTestContext();
    const { activeId } = await seedSessions(ctx.home);
    const nonTty = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace, isTTY: false });
    expect(await runCli(['sessions', 'delete', activeId], nonTty)).toBe(2);
    expect(nonTty.stderrText).toContain('--yes');

    const ttyDecline = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace, isTTY: true });
    ttyDecline.answers.push(undefined);
    expect(await runCli(['sessions', 'delete', activeId], ttyDecline)).toBe(0);
    expect(ttyDecline.prompts[0]?.defaultYes).toBe(false);
    expect(ttyDecline.stdoutText).toContain('已取消删除');

    const forceIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'delete', activeId, '--yes'], forceIo)).toBe(0);
    expect(forceIo.stdoutText).toContain('已删除会话');

    const checkIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'show', activeId], checkIo)).toBe(1);
    expect(existsSync(path.join(ctx.home, 'db.sqlite'))).toBe(true);
  });

  it('refuses to delete a session while a cra2 server holds the data directory', async () => {
    const ctx = createCliTestContext();
    const { activeId } = await seedSessions(ctx.home);
    const lock = acquireServerLock({ appHome: ctx.home, host: '127.0.0.1', port: 43211 });
    try {
      const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
      expect(await runCli(['sessions', 'delete', activeId, '--yes'], io)).toBe(2);
      expect(io.stderrText).toContain('服务正在运行');
    } finally {
      lock.release();
    }
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['sessions', 'show', activeId], io)).toBe(0);
  });
});
