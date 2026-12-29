import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunningServer, ServerOptions } from '@cra2/server';
import { runCli } from '../src/index.js';
import { createCliTestContext, FakeCliIo } from './helpers.js';

function makeFakeServer(url = 'http://127.0.0.1:45678/?token=fake-token'): {
  server: RunningServer;
  closed: () => boolean;
} {
  let isClosed = false;
  const server: RunningServer = {
    token: 'fake-token',
    port: 45678,
    host: '127.0.0.1',
    url,
    fetch: async () => new Response('ok'),
    async close() {
      isClosed = true;
    },
  };
  return { server, closed: () => isClosed };
}

describe('cra2 serve', () => {
  it('starts the server with resolved appHome/envWriter/webDistDir and prints the one-time URL', async () => {
    const ctx = createCliTestContext();
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const controller = new AbortController();
    controller.abort();
    let captured: ServerOptions | undefined;
    const { server, closed } = makeFakeServer();
    const code = await runCli(['serve', '--no-open', '--port', '45678'], io, {
      startServer: async (options) => {
        captured = options;
        return server;
      },
      signal: controller.signal,
    });
    expect(code).toBe(0);
    expect(captured?.appHome).toBe(ctx.home);
    expect(captured?.port).toBe(45678);
    expect(captured?.defaultCwd).toBe(ctx.workspace);
    expect(captured?.webDistDir?.endsWith(`${path.sep}web${path.sep}dist`)).toBe(true);
    expect(typeof captured?.envWriter?.set).toBe('function');
    expect(typeof captured?.logger?.error).toBe('function');
    captured?.logger?.error('诊断信息 sk-secret-123456');
    expect(io.stderrText).toContain('[cra2] 诊断信息');
    expect(io.stderrText).not.toContain('sk-secret-123456');
    expect(io.browserUrls).toEqual([]);
    expect(io.stdoutText).toContain('http://127.0.0.1:45678/?token=fake-token');
    expect(io.stdoutText).toContain('首次引导');
    expect(io.stdoutText).toContain('服务已停止');
    expect(closed()).toBe(true);
  });

  it('opens the browser for bare `cra2` and waits for the abort signal to stop', async () => {
    const ctx = createCliTestContext();
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const controller = new AbortController();
    io.onOpenBrowser = () => {
      controller.abort();
    };
    const { server, closed } = makeFakeServer('http://127.0.0.1:54321/?token=t2');
    let captured: ServerOptions | undefined;
    const code = await runCli([], io, {
      startServer: async (options) => {
        captured = options;
        return server;
      },
      signal: controller.signal,
    });
    expect(code).toBe(0);
    expect(captured?.port).toBeUndefined();
    expect(io.browserUrls).toEqual(['http://127.0.0.1:54321/?token=t2']);
    expect(closed()).toBe(true);
  });

  it('validates ports and reports server start failures', async () => {
    const ctx = createCliTestContext();
    let called = false;
    const deps = {
      startServer: async () => {
        called = true;
        throw new Error('boom');
      },
    };
    for (const bad of ['0', '65536', 'abc']) {
      const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
      expect(await runCli(['serve', '--port', bad], io, deps)).toBe(2);
      expect(io.stderrText).toContain('端口');
    }
    expect(called).toBe(false);
    const failingIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['serve', '--no-open'], failingIo, deps)).toBe(2);
    expect(called).toBe(true);
    expect(failingIo.stderrText).toContain('启动本地服务失败');
    const helpIo = new FakeCliIo();
    expect(await runCli(['serve', '--help'], helpIo)).toBe(0);
    expect(helpIo.stdoutText).toContain('用法：cra2 [serve]');
  });
});
