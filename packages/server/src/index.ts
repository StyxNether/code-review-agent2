import type { Server } from 'node:http';
import path from 'node:path';
import { serve } from '@hono/node-server';
import type { CoreEventEnvelope } from '@cra2/core';
import { createServerApp, type ServerAppHandle } from './app.js';
import { acquireServerLock } from './lock.js';
import type { RunningServer, ServerApp, ServerOptions } from './types.js';

export const SERVER_PACKAGE_NAME = '@cra2/server' as const;

export type ServerEventEnvelope = CoreEventEnvelope;
export { createServerApp } from './app.js';
export { ApiError, mapError } from './errors.js';
export { EventHub, formatDurableSse, formatEphemeralSse } from './sse.js';
export {
  SERVER_LOCK_FILENAME,
  ServerLockError,
  acquireServerLock,
  getRunningServer,
  isProcessAlive,
  readServerLock,
  serverLockPath,
} from './lock.js';
export type { ServerLock, ServerLockHandle } from './lock.js';
export type { ServerAppHandle } from './app.js';
export type { ServerContext, SessionRuntime } from './context.js';
export type { ServerApp, ServerLogger, ServerOptions, RunningServer } from './types.js';

/**
 * Creates the local Hono server application without opening a socket. Useful
 * for tests via `fetch(request)` and for embedding.
 */
export async function createServer(options: ServerOptions): Promise<ServerApp> {
  const handle = await createServerApp(options);
  const portPart = options.port !== undefined ? `:${String(options.port)}` : '';
  return {
    token: handle.token,
    url: `http://127.0.0.1${portPart}/?token=${handle.token}`,
    ...(options.port !== undefined ? { port: options.port } : {}),
    fetch: (request: Request) => handle.app.fetch(request),
    close: () => handle.close(),
  };
}

/**
 * Starts the Hono server bound strictly to 127.0.0.1 (design §12.1: loopback
 * only, random port by default, token in the one-time URL).
 */
export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const rawAppHome = options.appHome?.trim() ?? '';
  if (rawAppHome === '' || !path.isAbsolute(rawAppHome)) {
    throw new Error(`appHome 必须是非空绝对路径，得到：${rawAppHome}`);
  }
  const appHome = path.resolve(rawAppHome);
  // Acquire the marker before opening/migrating the database or binding a
  // port so a concurrent starter cannot open the same data directory.
  const lock = acquireServerLock({ appHome, host: '127.0.0.1', port: 0 });
  let handle: ServerAppHandle | undefined;
  let server: Server | undefined;
  try {
    const activeHandle = await createServerApp(options);
    handle = activeHandle;
    const requestedPort = options.port ?? activeHandle.ctx.core.config.getPort() ?? 0;
    const rawServer = serve({
      fetch: (request) => activeHandle.app.fetch(request),
      hostname: '127.0.0.1',
      port: requestedPort,
    });
    const activeServer = rawServer as unknown as Server;
    server = activeServer;
    await new Promise<void>((resolve, reject) => {
      activeServer.once('listening', () => resolve());
      activeServer.once('error', (error) => reject(error));
    });
    const address = activeServer.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : requestedPort;
    const host = '127.0.0.1';
    const url = `http://${host}:${String(port)}/?token=${activeHandle.token}`;
    lock.update({ port });
    let closed = false;
    return {
      token: activeHandle.token,
      port,
      host,
      url,
      fetch: (request: Request) => activeHandle.app.fetch(request),
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await new Promise<void>((resolve) => {
            activeServer.close(() => resolve());
            activeServer.closeAllConnections?.();
          });
          await activeHandle.close();
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    if (server !== undefined) {
      try {
        if (server.listening) {
          await new Promise<void>((resolve) => {
            server?.close(() => resolve());
            server?.closeAllConnections?.();
          });
        }
      } catch {
        // Best-effort cleanup before rethrowing the startup failure.
      }
    }
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort cleanup before rethrowing the startup failure.
      }
    }
    lock.release();
    throw error;
  }
}
