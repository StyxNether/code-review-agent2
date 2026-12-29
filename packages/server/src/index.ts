import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { CoreEventEnvelope } from '@cra2/core';
import { createServerApp } from './app.js';
import type { RunningServer, ServerApp, ServerOptions } from './types.js';

export const SERVER_PACKAGE_NAME = '@cra2/server' as const;

export type ServerEventEnvelope = CoreEventEnvelope;
export { createServerApp } from './app.js';
export { ApiError, mapError } from './errors.js';
export { EventHub, formatDurableSse, formatEphemeralSse } from './sse.js';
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
  const handle = await createServerApp(options);
  const requestedPort = options.port ?? handle.ctx.core.config.getPort() ?? 0;
  const rawServer = serve({
    fetch: (request) => handle.app.fetch(request),
    hostname: '127.0.0.1',
    port: requestedPort,
  });
  const server = rawServer as unknown as Server;
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', (error) => reject(error));
  });
  const address = server.address();
  const port =
    typeof address === 'object' && address !== null ? address.port : requestedPort;
  const host = '127.0.0.1';
  const url = `http://${host}:${String(port)}/?token=${handle.token}`;
  let closed = false;
  return {
    token: handle.token,
    port,
    host,
    url,
    fetch: (request: Request) => handle.app.fetch(request),
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await handle.close();
    },
  };
}
