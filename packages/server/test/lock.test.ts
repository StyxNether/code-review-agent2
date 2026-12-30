import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireServerLock,
  getRunningServer,
  readServerLock,
  ServerLockError,
  serverLockPath,
  startServer,
} from '../src/index.js';

const createdRoots: string[] = [];

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  createdRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of createdRoots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(
        `[test-cleanup] 未能清理临时目录 ${root}：${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
});

describe('server lock marker', () => {
  it('writes/reads lock, refuses live owners, replaces stale locks and releases only its own marker', () => {
    const appHome = tempRoot('cra2-m6-lock-');
    const alivePids = new Set([111]);
    const first = acquireServerLock({
      appHome,
      host: '127.0.0.1',
      port: 4001,
      pid: 111,
      isAlive: (pid) => alivePids.has(pid),
    });
    expect(existsSync(serverLockPath(appHome))).toBe(true);
    expect(readServerLock(appHome)).toMatchObject({ pid: 111, port: 4001 });
    expect(getRunningServer(appHome)).toBeUndefined();
    expect(() =>
      acquireServerLock({
        appHome,
        host: '127.0.0.1',
        port: 4002,
        pid: 222,
        isAlive: (pid) => alivePids.has(pid),
      }),
    ).toThrow(ServerLockError);

    alivePids.delete(111);
    const second = acquireServerLock({
      appHome,
      host: '127.0.0.1',
      port: 4003,
      pid: 222,
      isAlive: (pid) => alivePids.has(pid),
    });
    expect(readServerLock(appHome)).toMatchObject({ pid: 222, port: 4003 });
    // Releasing the superseded handle must not remove the new owner's marker.
    first.release();
    expect(readServerLock(appHome)).toMatchObject({ pid: 222, port: 4003 });
    second.release();
    expect(readServerLock(appHome)).toBeUndefined();
  });

  it('startServer creates the marker, rejects a concurrent starter, and removes it on close', async () => {
    const root = tempRoot('cra2-m6-lock-server-');
    const appHome = path.join(root, 'home');
    const server = await startServer({
      appHome,
      env: { HOME: root, USERPROFILE: root },
      token: 'lock-test-token',
      port: 0,
    });
    try {
      const lock = readServerLock(appHome);
      expect(lock).toMatchObject({
        host: '127.0.0.1',
        port: server.port,
        pid: process.pid,
      });
      expect(getRunningServer(appHome)?.pid).toBe(process.pid);
      await expect(
        startServer({
          appHome,
          env: { HOME: root, USERPROFILE: root },
          token: 'second-token',
          port: 0,
        }),
      ).rejects.toBeInstanceOf(ServerLockError);
    } finally {
      await server.close();
    }
    expect(readServerLock(appHome)).toBeUndefined();
  });

  it('rejects a live owner with the same pid and replaces corrupt markers', () => {
    const appHome = tempRoot('cra2-m6-lock-corrupt-');
    writeFileSync(serverLockPath(appHome), '{not json', 'utf8');
    expect(readServerLock(appHome)).toBeUndefined();
    const lock = acquireServerLock({
      appHome,
      host: '127.0.0.1',
      port: 0,
      pid: 333,
      isAlive: (pid) => pid === 333,
    });
    expect(() =>
      acquireServerLock({
        appHome,
        host: '127.0.0.1',
        port: 0,
        pid: 333,
        isAlive: (pid) => pid === 333,
      }),
    ).toThrow(ServerLockError);
    lock.release();
    expect(readServerLock(appHome)).toBeUndefined();
  });
});
